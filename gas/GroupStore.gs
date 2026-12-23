/**
 * 團務資料的讀寫核心。
 *
 * 一個團的資料放在兩個分頁：
 *   「訂單明細」：一個商品一列。同一團的每一列都帶著團的共用欄
 *                （出貨日、團名、團 ID、狀態、結單日…採購連結）。
 *   「系統設定」：gb_<欄位>_<團ID>，放說明、圖片、備註、信用卡、成本、
 *                是否進團務管理（opsActive）、是否公開（portalListed）等。
 *
 * 寫入規則（所有寫入路徑共用）：
 *   1. 一次請求只讀一次「訂單明細」，在記憶體裡改完，只把有變動的那一段一次寫回。
 *   2. 沒被點名的團不會被動到。要刪團必須明確指定，不會因為「這次沒送來」就被刪掉。
 *   3. 沒有客訂的團留一列只有團資料的列，團不會跟著最後一筆客訂一起消失。
 *   4. 每一次寫入都記進變更紀錄，其他開著的畫面才知道要更新哪些團。
 */

/** 前端用這個數字判斷後端支援哪些操作。2＝局部更新涵蓋建團、刪團與所有團欄位。 */
var GB_API_LEVEL = 2;
var GB_STATUS_ENDED = '已結束';
var GB_CHANGE_LOG_LIMIT = 60;
var GB_CHANGE_LOG_ID_LIMIT = 300;
/** 試算表單一儲存格上限 5 萬字元，超過就分段存。 */
var GB_SETTING_CHUNK = 40000;
/** 每天第一次寫入前自動備份，保留最近幾天。 */
var GB_BACKUP_PREFIX = '備份_';
var GB_BACKUP_KEEP = 10;
/** 跟著訂單明細一起備份的清單（連同分段）。團的圖片與說明不會被任何寫入刪除，不重複備份。 */
var GB_BACKUP_SETTING_KEYS = [
  'paymentReportsJson', 'consolidationShipmentsJson', 'portalLookupCustomersJson', 'customerBalanceMemosJson',
  'gb_orderRevMap', 'gb_groupRevMap', 'gb_dataRevision'
];

/** 存在「訂單明細」每一列的團欄位。 */
var GB_SHARED_GROUP_FIELDS = [
  'officialShipDate', 'name', 'status', 'closingDate', 'saleEndDate',
  'purchaseDate', 'jpyAmount', 'orderId', 'logisticsId', 'purchaseLink'
];
/** 存在「系統設定」的團欄位。 */
var GB_SETTING_GROUP_FIELDS = [
  'creditCard', 'purchaseCosts', 'description', 'imageUrls', 'coverImageUrl', 'remarks',
  'privateNote', 'channel', 'opsActive', 'portalListed', 'stockAlert', 'stockAlertNote'
];

function gb_hasOwn_(obj, key) {
  return !!obj && Object.prototype.hasOwnProperty.call(obj, key);
}

function gb_isEndedStatus_(status) {
  return String(status == null ? '' : status).trim() === GB_STATUS_ENDED;
}

function gb_todayText_() {
  return new Date().toISOString().slice(0, 10);
}

/* ---------- 系統設定裡的大型 JSON（超過單格上限時分段） ---------- */

function gb_readBigSetting_(settings, key) {
  var text = settings[key] == null ? '' : String(settings[key]);
  var parts = parseInt(String(settings[key + '__parts'] == null ? '' : settings[key + '__parts']), 10) || 0;
  for (var i = 1; i < parts; i++) {
    var chunk = settings[key + '__' + i] == null ? '' : String(settings[key + '__' + i]);
    // 續段開頭有一個 ~，避免試算表把 = 或數字開頭的片段當成公式或數值。
    text += chunk.charAt(0) === '~' ? chunk.substring(1) : chunk;
  }
  return text;
}

function gb_writeBigSetting_(sheet, key, text) {
  text = text == null ? '' : String(text);
  var cache = gb_loadSettingsMap_(sheet);
  var oldParts = parseInt(String(cache.map[key + '__parts'] == null ? '' : cache.map[key + '__parts']), 10) || 0;
  var chunks = [];
  for (var at = 0; at < text.length; at += GB_SETTING_CHUNK) chunks.push(text.substring(at, at + GB_SETTING_CHUNK));
  if (!chunks.length) chunks.push('');
  gb_upsertSetting_(sheet, key, chunks[0]);
  var i;
  for (i = 1; i < chunks.length; i++) gb_upsertSetting_(sheet, key + '__' + i, '~' + chunks[i]);
  for (i = chunks.length; i < oldParts; i++) gb_upsertSetting_(sheet, key + '__' + i, '');
  if (chunks.length > 1 || oldParts) {
    gb_upsertSetting_(sheet, key + '__parts', chunks.length > 1 ? String(chunks.length) : '');
  }
}

function gb_readJsonList_(settings, key) {
  try {
    var raw = gb_readBigSetting_(settings, key);
    if (!raw) return [];
    var parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch (e) {
    return [];
  }
}

function gb_readPaymentReports_(settings) {
  return gb_readJsonList_(settings, 'paymentReportsJson');
}

function gb_writePaymentReports_(sheet, reports) {
  gb_writeBigSetting_(sheet, 'paymentReportsJson', JSON.stringify(reports || []));
}

function gb_readPortalLookupCustomers_(settings) {
  return gb_readJsonList_(settings, 'portalLookupCustomersJson');
}

function gb_writePortalLookupCustomers_(sheet, list) {
  gb_writeBigSetting_(sheet, 'portalLookupCustomersJson', JSON.stringify(list || []));
}

function gb_readCustomerBalanceMemos_(settings) {
  return gb_readJsonList_(settings, 'customerBalanceMemosJson');
}

function gb_writeCustomerBalanceMemos_(sheet, list) {
  gb_writeBigSetting_(sheet, 'customerBalanceMemosJson', JSON.stringify(list || []));
}

function gb_readConsolidationShipments_(settings) {
  return gb_readJsonList_(settings, 'consolidationShipmentsJson');
}

function gb_writeConsolidationShipments_(sheet, list) {
  gb_writeBigSetting_(sheet, 'consolidationShipmentsJson', JSON.stringify(list || []));
}

/** 依 id 增刪清單裡的項目；沒被點名的項目原樣保留。 */
function gb_applyListOps_(list, ops) {
  var out = (list || []).slice();
  var i, j, id;
  var remove = (ops && ops.remove) || [];
  var upsert = (ops && ops.upsert) || [];
  if (remove.length) {
    var gone = {};
    for (i = 0; i < remove.length; i++) gone[String(remove[i])] = true;
    out = out.filter(function (item) { return !gone[String(item && item.id)]; });
  }
  for (i = 0; i < upsert.length; i++) {
    if (!upsert[i] || upsert[i].id == null) continue;
    id = String(upsert[i].id);
    var at = -1;
    for (j = 0; j < out.length; j++) if (String(out[j] && out[j].id) === id) at = j;
    if (at >= 0) out[at] = upsert[i];
    else out.unshift(upsert[i]);
  }
  return out;
}

/**
 * 舊格式把整份清單（付款回報、集運單）送回來時用。
 * 送來的清單可能是空的或過期的（畫面沒讀到資料、開了很久沒重新整理），
 * 所以只拿它來新增與更新；試算表上有、清單裡沒有的項目一律保留。
 * 要刪除項目只能用 paymentReportOps / consolidationShipmentOps 明確指定。
 */
function gb_mergeLegacyList_(current, incoming) {
  var out = (incoming || []).slice();
  var known = {};
  var i;
  for (i = 0; i < out.length; i++) known[String(out[i] && out[i].id)] = true;
  for (i = 0; i < (current || []).length; i++) {
    var item = current[i];
    if (!item || known[String(item.id)]) continue;
    out.push(item);
  }
  return out;
}

/* ---------- 列與團的對應 ---------- */

function gb_rowGroupId_(row) {
  var gid = String(row[GB_COL.GROUP_ID] || '');
  if (!gid && row[21]) gid = String(row[21] || '');
  return gid;
}

function gb_rowOrderId_(row) {
  if (gb_isLegacyRow_(row)) return String(row[22] || '');
  return String(row[GB_COL.ORDER_ID] || '');
}

function gb_emptyGroupRow_(g, exportDate) {
  return [
    '', '', '', '', '', '', '', '', '', '', '', '',
    gb_shipDateText_(g.officialShipDate), g.name, g.id, g.status || '已登記',
    g.closingDate, g.saleEndDate, g.purchaseDate || '', g.jpyAmount,
    g.orderId, g.logisticsId, g.purchaseLink || '', '', '', exportDate
  ];
}

function gb_orderRows_(g, o, exportDate) {
  var items = o.items || [];
  var shared = [
    gb_shipDateText_(g.officialShipDate), g.name, g.id, g.status || '已登記',
    g.closingDate, g.saleEndDate, g.purchaseDate || '', g.jpyAmount,
    g.orderId, g.logisticsId, g.purchaseLink || '', o.id, o.paymentInfo || '', exportDate
  ];
  if (!items.length) {
    return [[
      o.customerName, '', '', '', '', '', o.totalTwd, o.deposit, o.domesticShip, o.intlShip,
      o.balance, o.paymentStatus
    ].concat(shared)];
  }
  var rows = [];
  for (var ii = 0; ii < items.length; ii++) {
    var it = items[ii];
    var qty = Number(it.qty) || 0;
    var jpy = Number(it.jpy) || 0;
    rows.push([
      o.customerName, it.name, qty, jpy, qty * jpy, Number(it.twd) || 0,
      o.totalTwd, o.deposit, o.domesticShip, o.intlShip, o.balance, o.paymentStatus
    ].concat(shared));
  }
  return rows;
}

/** 一個團的所有列。沒有客訂時回傳一列只有團資料的列。 */
function gb_groupRows_(g, exportDate) {
  var orders = g.orders || [];
  if (!orders.length) return [gb_emptyGroupRow_(g, exportDate)];
  var rows = [];
  for (var oi = 0; oi < orders.length; oi++) {
    rows = rows.concat(gb_orderRows_(g, orders[oi], exportDate));
  }
  return rows;
}

/** 只組出列，不寫設定。保留給資料包合併與測試工具使用。 */
function gb_buildFlatRows_(groups) {
  var rows = [];
  var exportDate = gb_todayText_();
  for (var gi = 0; gi < (groups || []).length; gi++) rows = rows.concat(gb_groupRows_(groups[gi], exportDate));
  return rows;
}

function gb_rowsForOneOrder_(group, orderId) {
  var exportDate = gb_todayText_();
  var orders = group.orders || [];
  for (var i = 0; i < orders.length; i++) {
    if (String(orders[i].id) === String(orderId)) return gb_orderRows_(group, orders[i], exportDate);
  }
  return [];
}

/** 把列還原成團。回傳 { map, list }，list 依試算表裡第一次出現的順序。 */
function gb_groupsFromRows_(rows) {
  var map = {};
  for (var i = 0; i < rows.length; i++) {
    if (gb_isLegacyRow_(rows[i])) gb_legacyUnflattenRow_(rows[i], map);
    else gb_v50UnflattenRow_(rows[i], map);
  }
  var list = [];
  for (var key in map) {
    if (gb_hasOwn_(map, key)) list.push(map[key]);
  }
  return { map: map, list: list };
}

/* ---------- 訂單明細：整張讀、改記憶體、只寫回有變的那一段 ---------- */

function gb_cellText_(v) {
  if (v instanceof Date) return 'd:' + v.getTime();
  return v == null ? '' : String(v);
}

function gb_sameRow_(a, b) {
  if (a === b) return true;
  for (var c = 0; c < GB_COLS; c++) {
    if (gb_cellText_(a[c]) !== gb_cellText_(b[c])) return false;
  }
  return true;
}

function gb_blankRow_() {
  var row = [];
  for (var c = 0; c < GB_COLS; c++) row.push('');
  return row;
}

function gb_readOrderRows_(sheet) {
  var last = sheet.getLastRow();
  if (last < 2) return [];
  return sheet.getRange(2, 1, last - 1, GB_COLS).getValues();
}

/**
 * 只寫回 before 與 after 不同的那一段，一次寫完。
 * 列數變少時，多出來的舊列用空白列蓋掉，和新內容同一次寫入，不會留下重複的尾列。
 */
function gb_flushOrderRows_(sheet, before, after) {
  var first = 0;
  var shared = Math.min(before.length, after.length);
  while (first < shared && gb_sameRow_(before[first], after[first])) first++;
  if (first === before.length && first === after.length) return { start: 0, rows: 0 };
  var end = after.length;
  if (before.length === after.length) {
    while (end > first && gb_sameRow_(before[end - 1], after[end - 1])) end--;
  }
  var block = after.slice(first, end);
  var i;
  for (i = 0; i < block.length; i++) {
    // 出貨日欄是文字格式，沒被改到的舊列如果還是日期物件，一起轉成文字。
    if (block[i][GB_COL.SHIP_DATE] instanceof Date) {
      block[i] = block[i].slice();
      block[i][GB_COL.SHIP_DATE] = gb_shipDateText_(block[i][GB_COL.SHIP_DATE]);
    }
  }
  for (i = after.length; i < before.length; i++) block.push(gb_blankRow_());
  gb_ensureShipDateTextFormat_(sheet, first + 2, block.length);
  sheet.getRange(first + 2, 1, block.length, GB_COLS).setValues(block);
  return { start: first + 2, rows: block.length };
}

function gb_removeGroupRows_(rows, groupId) {
  var gid = String(groupId);
  var first = -1;
  for (var i = rows.length - 1; i >= 0; i--) {
    if (gb_rowGroupId_(rows[i]) === gid) {
      rows.splice(i, 1);
      first = i;
    }
  }
  return first;
}

/**
 * 把整個團的列換成 newRows。原本就有的團留在原位置，新的團接在最後。
 * orderIds 裡的客訂如果原本掛在別團（被移過來），它在別團的列一併拿掉。
 */
function gb_putGroupRows_(rows, groupId, newRows, orderIds) {
  var gid = String(groupId);
  var moved = {};
  var i;
  for (i = 0; i < (orderIds || []).length; i++) {
    if (orderIds[i] != null && String(orderIds[i]) !== '') moved[String(orderIds[i])] = true;
  }
  // 先在團的第一列前放一個記號，刪列的過程中位置才不會跑掉。
  var marker = [];
  var first = rows.length;
  for (i = 0; i < rows.length; i++) {
    if (gb_rowGroupId_(rows[i]) === gid) {
      first = i;
      break;
    }
  }
  rows.splice(first, 0, marker);
  for (i = rows.length - 1; i >= 0; i--) {
    if (rows[i] === marker) continue;
    if (gb_rowGroupId_(rows[i]) === gid || moved[gb_rowOrderId_(rows[i])]) rows.splice(i, 1);
  }
  Array.prototype.splice.apply(rows, [rows.indexOf(marker), 1].concat(newRows || []));
}

/** 把一筆客訂的列換成 newRows。新客訂或移到別團的客訂，接在目的團最後一列之後。 */
function gb_putOrderRows_(rows, orderId, newRows, groupId) {
  var oid = String(orderId);
  var gid = String(groupId == null ? '' : groupId);
  var first = -1;
  var sameGroup = true;
  var i;
  for (i = rows.length - 1; i >= 0; i--) {
    if (gb_rowOrderId_(rows[i]) !== oid) continue;
    if (gb_rowGroupId_(rows[i]) !== gid) sameGroup = false;
    rows.splice(i, 1);
    first = i;
  }
  if (!newRows || !newRows.length) return;
  var at = sameGroup ? first : -1;
  if (at < 0) {
    at = rows.length;
    for (i = rows.length - 1; i >= 0; i--) {
      if (gb_rowGroupId_(rows[i]) === gid) {
        at = i + 1;
        break;
      }
    }
  }
  Array.prototype.splice.apply(rows, [at, 0].concat(newRows));
}

/** 沒有客訂的團留一列只有團資料的列；有客訂時把多餘的空列拿掉。 */
function gb_settleGroupRows_(rows, group, exportDate) {
  var gid = String(group.id);
  var hasOrder = false;
  var empty = [];
  var i;
  for (i = 0; i < rows.length; i++) {
    if (gb_rowGroupId_(rows[i]) !== gid) continue;
    if (gb_rowOrderId_(rows[i])) hasOrder = true;
    else empty.push(i);
  }
  if (hasOrder) {
    for (i = empty.length - 1; i >= 0; i--) rows.splice(empty[i], 1);
    return;
  }
  if (!empty.length) {
    rows.push(gb_emptyGroupRow_(group, exportDate));
    return;
  }
  for (i = empty.length - 1; i >= 1; i--) rows.splice(empty[i], 1);
}

/** 把團的共用欄寫到該團每一列，回傳改到幾列。不直接改原本的列物件。 */
function gb_applyGroupColumns_(rows, group) {
  var gid = String(group.id);
  var sample = gb_emptyGroupRow_(group, '');
  var changedRows = 0;
  for (var i = 0; i < rows.length; i++) {
    if (gb_rowGroupId_(rows[i]) !== gid || gb_isLegacyRow_(rows[i])) continue;
    var row = rows[i];
    var changed = false;
    for (var c = GB_COL.SHIP_DATE; c <= GB_COL.GROUP_LINK; c++) {
      if (gb_cellText_(row[c]) === gb_cellText_(sample[c])) continue;
      if (!changed) {
        row = row.slice();
        rows[i] = row;
        changed = true;
      }
      row[c] = sample[c];
    }
    if (changed) changedRows++;
  }
  return changedRows;
}

/** 同一筆客訂的每一列，總額、訂金、運費、尾款、付款狀況要一致。 */
function gb_checkGroupRows_(rows, groupId) {
  var gid = String(groupId);
  var byOrder = {};
  var orderCount = 0;
  var total = 0;
  var sigCols = [
    GB_COL.TOTAL_TWD, GB_COL.DEPOSIT, GB_COL.DOMESTIC, GB_COL.INTL,
    GB_COL.BALANCE, GB_COL.PAY_STATUS, GB_COL.PAYMENT_INFO
  ];
  for (var i = 0; i < rows.length; i++) {
    if (String(rows[i][GB_COL.GROUP_ID]) !== gid) continue;
    var oid = String(rows[i][GB_COL.ORDER_ID] || '');
    if (!oid) continue;
    var sig = '';
    for (var s = 0; s < sigCols.length; s++) {
      sig += String(rows[i][sigCols[s]] == null ? '' : rows[i][sigCols[s]]) + '|';
    }
    if (!gb_hasOwn_(byOrder, oid)) {
      byOrder[oid] = sig;
      orderCount++;
      total += Number(rows[i][GB_COL.TOTAL_TWD]) || 0;
    } else if (byOrder[oid] !== sig) {
      return { ok: false, groupId: gid, orderId: oid };
    }
  }
  return { ok: true, groupId: gid, orderCount: orderCount, totalTwd: total };
}

function gb_rawGroupCheck_(groupId) {
  var sheet = SpreadsheetApp.getActive().getSheetByName(GB_SHEET_ORDERS);
  return gb_checkGroupRows_(gb_readOrderRows_(sheet), groupId);
}

/* ---------- 系統設定裡每個團的欄位 ---------- */

/**
 * fields 有給就只寫列出的欄位；沒給就寫 group 物件上「有帶的」欄位。
 * 物件上沒有的欄位不會被清成空白（背景同步拿到的精簡團資料不會洗掉說明與圖片）。
 */
function gb_writeGroupSettings_(group, fields, options) {
  var sh = SpreadsheetApp.getActive().getSheetByName(GB_SHEET_SETTINGS);
  var id = String(group.id || '');
  var want = null;
  var i;
  if (fields) {
    want = {};
    for (i = 0; i < fields.length; i++) want[fields[i]] = true;
  }
  function has(key) {
    return want ? !!want[key] : gb_hasOwn_(group, key);
  }
  if (has('creditCard')) gb_upsertSetting_(sh, 'gb_card_' + id, String(group.creditCard || ''));
  if (has('purchaseCosts')) gb_upsertSetting_(sh, 'gb_purchaseCosts_' + id, JSON.stringify(group.purchaseCosts || []));
  if (has('description')) gb_upsertSetting_(sh, 'gb_description_' + id, String(group.description || ''));
  if (has('remarks')) gb_upsertSetting_(sh, 'gb_remarks_' + id, String(group.remarks || ''));
  if (has('privateNote')) gb_upsertSetting_(sh, 'gb_privateNote_' + id, String(group.privateNote || ''));
  if (has('channel')) gb_upsertSetting_(sh, 'gb_channel_' + id, String(group.channel || ''));
  if (has('opsActive')) gb_upsertSetting_(sh, 'gb_opsActive_' + id, group.opsActive === false ? '0' : '1');
  if (has('portalListed')) gb_upsertSetting_(sh, 'gb_portalListed_' + id, group.portalListed === false ? '0' : '1');
  if (has('stockAlert')) gb_upsertSetting_(sh, 'gb_stockAlert_' + id, group.stockAlert ? '1' : '0');
  if (has('stockAlertNote')) gb_upsertSetting_(sh, 'gb_stockAlertNote_' + id, String(group.stockAlertNote || ''));
  if (options && options.skipImages) return;
  if (!has('imageUrls') && !has('coverImageUrl')) return;
  var imageUrls = group.imageUrls || [];
  if (!imageUrls.length && group.coverImageUrl) imageUrls = [String(group.coverImageUrl)];
  var cover = String(group.coverImageUrl || (imageUrls.length ? imageUrls[0] : '') || '');
  gb_upsertSetting_(sh, 'gb_coverImage_' + id, cover.length > 49000 ? '' : cover);
  gb_writeGroupImages_(sh, id, imageUrls);
}

/* ---------- 版本與變更紀錄 ---------- */

function gb_revMap_(settings, key) {
  return gb_parseRevMap_(gb_readBigSetting_(settings, key));
}

/** 一次把多個 id 的版本各加一，只寫一次設定。回傳 { id: 新版本 }。 */
function gb_bumpRevs_(sheet, key, ids) {
  var out = {};
  if (!ids || !ids.length) return out;
  var cache = gb_loadSettingsMap_(sheet);
  var map = gb_revMap_(cache.map, key);
  for (var i = 0; i < ids.length; i++) {
    var id = String(ids[i]);
    if (gb_hasOwn_(out, id)) continue;
    var next = parseInt(map[id] || '0', 10);
    if (isNaN(next)) next = 0;
    map[id] = String(next + 1);
    out[id] = map[id];
  }
  gb_writeBigSetting_(sheet, key, JSON.stringify(map));
  return out;
}

function gb_bumpRevMap_(sheet, key, id) {
  return gb_bumpRevs_(sheet, key, [id])[String(id)];
}

function gb_nextDataRevision_(sheet) {
  var current = String(gb_loadSettingsMap_(sheet).map.gb_dataRevision || '0');
  var n = parseInt(current, 10);
  if (isNaN(n)) n = 0;
  var next = String(n + 1);
  gb_upsertSetting_(sheet, 'gb_dataRevision', next);
  return next;
}

function gb_readChangeLog_(settings) {
  return gb_readJsonList_(settings, 'gb_changeLog');
}

/**
 * extra.removedGroupIds：這次刪掉的團。
 * extra.full：無法逐筆列出（例如整包匯入），其他畫面看到要整份重讀。
 */
function gb_appendChangeLog_(rev, orderIds, groupIds, extra) {
  var sheet = SpreadsheetApp.getActive().getSheetByName(GB_SHEET_SETTINGS);
  var list = gb_readChangeLog_(gb_loadSettingsMap_(sheet).map);
  var entry = { rev: String(rev), orderIds: orderIds || [], groupIds: groupIds || [], at: new Date().getTime() };
  var removed = (extra && extra.removedGroupIds) || [];
  if (removed.length) entry.removedGroupIds = removed;
  var tooMany = entry.orderIds.length + entry.groupIds.length + removed.length > GB_CHANGE_LOG_ID_LIMIT;
  if ((extra && extra.full) || tooMany) {
    entry.full = true;
    entry.orderIds = [];
    entry.groupIds = [];
    delete entry.removedGroupIds;
  }
  list.push(entry);
  if (list.length > GB_CHANGE_LOG_LIMIT) list = list.slice(list.length - GB_CHANGE_LOG_LIMIT);
  gb_writeBigSetting_(sheet, 'gb_changeLog', JSON.stringify(list));
}

function gb_peekRevision_() {
  GB_SETTINGS_CACHE_ = null;
  var settings = gb_loadSettingsMap_().map;
  return {
    dataRevision: String(settings.gb_dataRevision || '0'),
    changes: gb_readChangeLog_(settings),
    apiLevel: GB_API_LEVEL
  };
}

/* ---------- 每日自動備份 ---------- */

function gb_backupDayText_() {
  return Utilities.formatDate(new Date(), 'Asia/Taipei', 'yyyy-MM-dd');
}

function gb_isBackupSheetName_(name) {
  return String(name).indexOf(GB_BACKUP_PREFIX) === 0 && /^\d{4}-\d{2}-\d{2}$/.test(String(name).substring(GB_BACKUP_PREFIX.length));
}

/**
 * 每天第一次寫入「之前」，把訂單明細與幾份清單照原樣抄到隱藏分頁「備份_日期」。
 * 已持有文件鎖時呼叫。當天已經有備份就什麼都不做。
 * 備份失敗不擋寫入（只記錄），但也不會留下半份備份。
 * 還原方式：把該分頁 A:Z 的內容貼回「訂單明細」，AB:AC 的內容貼回「系統設定」對應的鍵。
 */
function gb_ensureDailyBackup_() {
  var ss, name, created = null;
  try {
    ss = SpreadsheetApp.getActive();
    name = GB_BACKUP_PREFIX + gb_backupDayText_();
    if (ss.getSheetByName(name)) return '';
    var orderSheet = ss.getSheetByName(GB_SHEET_ORDERS);
    var settingsSheet = ss.getSheetByName(GB_SHEET_SETTINGS);
    if (!orderSheet || !settingsSheet) return '';
    var last = orderSheet.getLastRow();
    if (last < 2) return '';
    var values = orderSheet.getRange(1, 1, last, GB_COLS).getValues();
    var settings = gb_loadSettingsMap_(settingsSheet).map;
    var pairs = [['Key', 'Value']];
    for (var key in settings) {
      if (!gb_hasOwn_(settings, key)) continue;
      for (var k = 0; k < GB_BACKUP_SETTING_KEYS.length; k++) {
        var base = GB_BACKUP_SETTING_KEYS[k];
        if (key === base || key.indexOf(base + '__') === 0) { pairs.push([key, settings[key]]); break; }
      }
    }
    created = ss.insertSheet(name);
    gb_growSheet_(created, values.length, GB_COLS + 3);
    // 出貨日是文字（例如 2027/03），先設文字格式，才不會被試算表轉成日期。
    created.getRange(1, GB_COL.SHIP_DATE + 1, values.length, 1).setNumberFormat('@');
    created.getRange(1, GB_COLS + 2, pairs.length, 2).setNumberFormat('@');
    created.getRange(1, 1, values.length, GB_COLS).setValues(values);
    created.getRange(1, GB_COLS + 2, pairs.length, 2).setValues(pairs);
    if (typeof created.hideSheet === 'function') created.hideSheet();
    gb_pruneBackups_(ss);
    return name;
  } catch (err) {
    try { if (created && ss && typeof ss.deleteSheet === 'function') ss.deleteSheet(created); } catch (ignore) {}
    try { console.error('每日備份失敗：' + (err && err.message ? err.message : err)); } catch (ignoreLog) {}
    return '';
  }
}

/** 新分頁預設 1000 列 26 欄，不夠就先加大。 */
function gb_growSheet_(sheet, rows, columns) {
  if (typeof sheet.getMaxRows === 'function' && sheet.getMaxRows() < rows) {
    sheet.insertRowsAfter(sheet.getMaxRows(), rows - sheet.getMaxRows());
  }
  if (typeof sheet.getMaxColumns === 'function' && sheet.getMaxColumns() < columns) {
    sheet.insertColumnsAfter(sheet.getMaxColumns(), columns - sheet.getMaxColumns());
  }
}

function gb_pruneBackups_(ss) {
  if (typeof ss.getSheets !== 'function' || typeof ss.deleteSheet !== 'function') return;
  var sheets = ss.getSheets();
  var backups = [];
  for (var i = 0; i < sheets.length; i++) {
    if (gb_isBackupSheetName_(sheets[i].getName())) backups.push(sheets[i]);
  }
  backups.sort(function (a, b) { return a.getName() < b.getName() ? 1 : a.getName() > b.getName() ? -1 : 0; });
  for (var d = GB_BACKUP_KEEP; d < backups.length; d++) ss.deleteSheet(backups[d]);
}

/* ---------- 讀取 ---------- */

function gb_groupScope_(options) {
  var scope = options && options.groupScope ? String(options.groupScope) : 'all';
  return scope === 'active' || scope === 'ended' ? scope : 'all';
}

/** 已結束的團只回標頭：不帶客訂、圖片與說明。需要時再用 fetchSlice 讀整團。 */
function gb_groupHeaderOnly_(group) {
  group.orderCount = (group.orders || []).length;
  group.orders = [];
  group.imageUrls = [];
  group.coverImageUrl = '';
  group.description = '';
  group.ordersOmitted = true;
  return group;
}

function gb_readBankJournal_(journalSheet, settings) {
  var last = journalSheet.getLastRow();
  var journalRows = last > 1 ? journalSheet.getRange(2, 1, last - 1, 7).getValues() : [];
  var bankJournal = [];
  var i;
  for (i = 0; i < journalRows.length; i++) {
    var r = journalRows[i];
    if (String(r[0] || '').trim() === '') continue;
    var note = String(r[6] || '');
    var m = note.match(/#(\d{5})/) || note.match(/後五碼\s*(\d{5})/);
    bankJournal.push({
      id: r[0], date: r[1], bank: r[2], type: r[3], amount: r[4], category: r[5],
      note: note, lastFive: m ? m[1] : ''
    });
  }
  var revertedJournals = {};
  var opRecords = {};
  for (var settingKey in settings) {
    if (String(settingKey).indexOf('gb_op_') !== 0) continue;
    try {
      var opRecord = JSON.parse(String(settings[settingKey]));
      if (!opRecord) continue;
      opRecords[String(settingKey).substring(6)] = opRecord;
      if (opRecord.journalKept && opRecord.journalEntryId) revertedJournals[String(opRecord.journalEntryId)] = true;
    } catch (ignoreOp) {}
  }
  for (i = 0; i < bankJournal.length; i++) {
    var jid = String(bankJournal[i].id || '');
    var operationId = '';
    if (jid.indexOf('j_pr_') === 0) operationId = jid.substring(5);
    else if (jid.indexOf('j_sup_') === 0) operationId = jid.substring(6);
    if (operationId && !opRecords[operationId]) operationId = '';
    bankJournal[i].operationId = operationId;
    if (revertedJournals[jid]) bankJournal[i].reviewState = '已撤銷審核，原始收入保留，不是退款';
    else if (operationId && opRecords[operationId].status === 'done') bankJournal[i].reviewState = '對應付款操作，收入仍保留';
    else if (operationId) bankJournal[i].reviewState = '對應付款操作處理中，收入仍保留';
    else bankJournal[i].reviewState = '';
  }
  return bankJournal;
}

/**
 * options.groupScope：
 *   all（預設）  全部的團與客訂。
 *   active       進行中的團。options.endedHeaders 為 true 時，已結束的團也會回傳，
 *                但只有標頭（ordersOmitted: true），管理畫面才不會整團看不到。
 *   ended        只有已結束的團（含客訂）。
 * 團是否已結束，看的是團的狀態（該團第一列），不是任何一列。
 */
function gb_fetchAllData_(options) {
  gb_initSheets_();
  var ss = SpreadsheetApp.getActive();
  var orderSheet = ss.getSheetByName(GB_SHEET_ORDERS);
  var journalSheet = ss.getSheetByName(GB_SHEET_JOURNAL);
  var settingsSheet = ss.getSheetByName(GB_SHEET_SETTINGS);
  var scope = gb_groupScope_(options);
  var endedHeaders = scope === 'active' && !!(options && options.endedHeaders);

  var settings = gb_loadSettingsMap_(settingsSheet).map;
  var all = gb_groupsFromRows_(gb_readOrderRows_(orderSheet)).list;
  var orderRevMap = gb_revMap_(settings, 'gb_orderRevMap');
  var groupRevMap = gb_revMap_(settings, 'gb_groupRevMap');

  var groupsOut = [];
  var endedGroupCount = 0;
  for (var gi = 0; gi < all.length; gi++) {
    var group = all[gi];
    var ended = gb_isEndedStatus_(group.status);
    if (ended) endedGroupCount++;
    if (scope === 'ended' && !ended) continue;
    group.groupRevision = String(groupRevMap[group.id] || '0');
    var orders = group.orders || [];
    for (var oi = 0; oi < orders.length; oi++) {
      orders[oi].orderRevision = String(orderRevMap[orders[oi].id] || '0');
    }
    if (scope === 'active' && ended) {
      if (!endedHeaders) continue;
      gb_groupHeaderOnly_(group);
    }
    groupsOut.push(group);
  }

  var bankViewerCfg = gb_migrateBankPassword_(settingsSheet, settings, gb_readBankViewerConfig_(settings));
  return {
    groups: groupsOut,
    bankJournal: gb_readBankJournal_(journalSheet, settings),
    exchangeRate: settings.exchangeRate ? Number(settings.exchangeRate) : 0.22,
    portalConfig: gb_buildPortalConfigFromSettings_(settings),
    paymentReports: gb_readPaymentReports_(settings),
    portalLookupCustomers: gb_readPortalLookupCustomers_(settings),
    customerBalanceMemos: gb_readCustomerBalanceMemos_(settings),
    consolidationShipments: gb_readConsolidationShipments_(settings),
    bankViewer: gb_bankViewerPublicMeta_(bankViewerCfg),
    dataRevision: String(settings.gb_dataRevision || '0'),
    endedGroupCount: endedGroupCount,
    apiLevel: GB_API_LEVEL
  };
}

/**
 * 背景同步用。
 *   groupIds：回傳整個團（所有欄位、所有客訂），並標 ordersComplete，前端整團換掉。
 *   orderIds：回傳那幾筆客訂與所屬團的欄位。
 *   missingGroupIds / missingOrderIds：要的資料已不存在（被刪掉），前端跟著拿掉。
 */
function gb_fetchSlice_(pl) {
  var all = gb_fetchAllData_();
  var wantG = {};
  var wantO = {};
  var i;
  var gids = (pl && pl.groupIds) || [];
  var oids = (pl && pl.orderIds) || [];
  for (i = 0; i < gids.length; i++) wantG[String(gids[i])] = true;
  for (i = 0; i < oids.length; i++) wantO[String(oids[i])] = true;
  var groups = [];
  var foundG = {};
  var foundO = {};
  for (i = 0; i < (all.groups || []).length; i++) {
    var g = all.groups[i];
    var orders = g.orders || [];
    var oi;
    if (wantG[String(g.id)]) {
      foundG[String(g.id)] = true;
      for (oi = 0; oi < orders.length; oi++) foundO[String(orders[oi].id)] = true;
      g.ordersComplete = true;
      groups.push(g);
      continue;
    }
    var picked = [];
    for (oi = 0; oi < orders.length; oi++) {
      if (!wantO[String(orders[oi].id)]) continue;
      picked.push(orders[oi]);
      foundO[String(orders[oi].id)] = true;
    }
    if (!picked.length) continue;
    g.orders = picked;
    groups.push(g);
  }
  var missingGroupIds = [];
  var missingOrderIds = [];
  for (i = 0; i < gids.length; i++) if (!foundG[String(gids[i])]) missingGroupIds.push(String(gids[i]));
  for (i = 0; i < oids.length; i++) if (!foundO[String(oids[i])]) missingOrderIds.push(String(oids[i]));
  return {
    dataRevision: String(all.dataRevision || '0'),
    groups: groups,
    missingGroupIds: missingGroupIds,
    missingOrderIds: missingOrderIds,
    paymentReports: all.paymentReports || [],
    bankJournal: all.bankJournal || [],
    consolidationShipments: all.consolidationShipments || [],
    apiLevel: GB_API_LEVEL
  };
}

/* ---------- 寫入：共用 ---------- */

function gb_writePortalConfig_(settingsSheet, pc) {
  gb_upsertSetting_(settingsSheet, 'portalTitle', pc.title || '');
  gb_upsertSetting_(settingsSheet, 'portalIntro', pc.intro || '');
  gb_upsertSetting_(settingsSheet, 'portalWebsiteUrl', pc.websiteUrl || '');
  gb_upsertSetting_(settingsSheet, 'portalGroupUrl', pc.groupUrl || '');
  gb_upsertSetting_(settingsSheet, 'portalExtraNote', pc.extraNote || '');
  var optional = [
    ['lookupDesc', 'portalLookupDesc'], ['lineFriendUrl', 'portalLineFriendUrl'],
    ['lineShoppingUrl', 'portalLineShoppingUrl'], ['instagramUrl', 'portalInstagramUrl'],
    ['threadsUrl', 'portalThreadsUrl'], ['preorderShopUrl', 'portalPreorderShopUrl'],
    ['spotShopUrl', 'portalSpotShopUrl'], ['footer', 'portalFooter'], ['avatarUrl', 'portalAvatarUrl']
  ];
  var i;
  for (i = 0; i < optional.length; i++) {
    if (pc[optional[i][0]] != null) gb_upsertSetting_(settingsSheet, optional[i][1], pc[optional[i][0]] || '');
  }
  var jsonFields = [
    ['announcements', 'portalAnnouncementsJson'], ['faqItems', 'portalFaqJson'],
    ['processSteps', 'portalProcessStepsJson'], ['guideInfographics', 'portalGuideInfographicsJson'],
    ['socialIconSlots', 'portalSocialIconSlotsJson'], ['teachCards', 'portalTeachCardsJson']
  ];
  for (i = 0; i < jsonFields.length; i++) {
    if (pc[jsonFields[i][0]] != null) {
      gb_upsertSetting_(settingsSheet, jsonFields[i][1], JSON.stringify(pc[jsonFields[i][0]]));
    }
  }
  if (pc.homeOpenGroupIds != null) {
    var ids = (pc.homeOpenGroupIds || []).map(function (x) { return String(x || ''); }).filter(Boolean).slice(0, 3);
    gb_upsertSetting_(settingsSheet, 'portalHomeOpenGroupIdsJson', JSON.stringify(ids));
  }
}

/** 新版前端只送有改的部分：{ portalConfig?, exchangeRate?, portalLookupCustomers?, customerBalanceMemos? }。 */
function gb_applySettingsPatch_(settingsSheet, patch) {
  if (!patch) return;
  if (patch.exchangeRate != null) gb_upsertSetting_(settingsSheet, 'exchangeRate', String(patch.exchangeRate));
  if (patch.portalConfig) gb_writePortalConfig_(settingsSheet, patch.portalConfig);
  if (patch.portalLookupCustomers) gb_writePortalLookupCustomers_(settingsSheet, patch.portalLookupCustomers);
  if (patch.customerBalanceMemos) gb_writeCustomerBalanceMemos_(settingsSheet, patch.customerBalanceMemos);
}

/** 付款回報與集運單。新版送增刪清單；舊版送整份清單。 */
function gb_applySharedLists_(settingsSheet, payload) {
  var settings = gb_loadSettingsMap_(settingsSheet).map;
  if (payload.paymentReportOps) {
    gb_writePaymentReports_(settingsSheet, gb_applyListOps_(gb_readPaymentReports_(settings), payload.paymentReportOps));
  } else if (payload.paymentReports) {
    gb_writePaymentReports_(
      settingsSheet,
      gb_mergeLegacyList_(gb_readPaymentReports_(settings), payload.paymentReports)
    );
  }
  if (payload.consolidationShipmentOps) {
    gb_writeConsolidationShipments_(
      settingsSheet,
      gb_applyListOps_(gb_readConsolidationShipments_(settings), payload.consolidationShipmentOps)
    );
  } else if (payload.consolidationShipments) {
    gb_writeConsolidationShipments_(
      settingsSheet,
      gb_mergeLegacyList_(gb_readConsolidationShipments_(settings), payload.consolidationShipments)
    );
  }
}

function gb_keys_(obj) {
  var out = [];
  for (var key in obj) if (gb_hasOwn_(obj, key)) out.push(key);
  return out;
}

/* ---------- 寫入：局部更新（新版前端一律走這裡） ---------- */

function gb_newGroup_(source) {
  var group = {
    id: String(source.id), name: source.name || String(source.id), status: source.status || '已登記',
    closingDate: source.closingDate || '', saleEndDate: source.saleEndDate || '',
    officialShipDate: source.officialShipDate || '', purchaseDate: source.purchaseDate || '',
    jpyAmount: source.jpyAmount == null ? '' : source.jpyAmount,
    orderId: source.orderId || '', logisticsId: source.logisticsId || '', purchaseLink: source.purchaseLink || '',
    orders: []
  };
  for (var i = 0; i < GB_SETTING_GROUP_FIELDS.length; i++) {
    var key = GB_SETTING_GROUP_FIELDS[i];
    if (gb_hasOwn_(source, key)) group[key] = source[key];
  }
  return group;
}

function gb_normalizeOrderTotals_(order) {
  if (order.items && order.items.length) order.totalTwd = gb_calcItemsTotalTwd_(order.items);
  order.balance = gb_calcOrderBalance_(order.totalTwd, order.deposit, order.domesticShip, order.intlShip);
  return order;
}

/**
 * payload.mutations 支援：
 *   createGroup { group }                 新團（可帶 orders）。團 ID 已存在會被拒絕。
 *   deleteGroup { groupId }               刪團與它的客訂。要帶 groupRevisions[groupId]。
 *   patchGroup  { groupId, fields }       改團的任何欄位。要帶 groupRevisions[groupId]。
 *   upsertOrder { groupId, order }        新增、修改或移動客訂。要帶 orderRevisions[order.id]。
 *   deleteOrder { orderId }               刪客訂。要帶 orderRevisions[orderId]。
 * 團的版本（groupRevision）在團欄位改變、或團裡的客訂有增減時加一。
 */
function gb_applyMutationsLocked_(payload, currentRev) {
  var ss = SpreadsheetApp.getActive();
  var orderSheet = ss.getSheetByName(GB_SHEET_ORDERS);
  var settingsSheet = ss.getSheetByName(GB_SHEET_SETTINGS);
  var settings = gb_loadSettingsMap_(settingsSheet).map;
  var before = gb_readOrderRows_(orderSheet);
  var rows = before.slice();
  var groupsMap = gb_groupsFromRows_(rows).map;
  var orderRevMap = gb_revMap_(settings, 'gb_orderRevMap');
  var groupRevMap = gb_revMap_(settings, 'gb_groupRevMap');
  var orderRevisions = payload.orderRevisions || {};
  var groupRevisions = payload.groupRevisions || {};
  var mutations = payload.mutations || [];
  var exportDate = gb_todayText_();

  var orderHome = {};
  var gid, oid, i, mi, m, g;
  for (gid in groupsMap) {
    if (!gb_hasOwn_(groupsMap, gid)) continue;
    var listed = groupsMap[gid].orders || [];
    for (i = 0; i < listed.length; i++) orderHome[String(listed[i].id)] = gid;
  }

  function requireOrderRev(id) {
    if (orderRevisions[id] == null || String(orderRevisions[id]) === '') {
      throw new Error('缺少這筆訂單的版本，請重新載入後再儲存。');
    }
    if (String(orderRevisions[id]) !== String(orderRevMap[id] || '0')) {
      throw new Error('這筆訂單已在另一個畫面更新，請重新整理後再儲存。');
    }
  }
  function requireGroupRev(id) {
    if (groupRevisions[id] == null || String(groupRevisions[id]) === '') {
      throw new Error('缺少這個團的共同欄位版本，請重新載入後再儲存。');
    }
    if (String(groupRevisions[id]) !== String(groupRevMap[id] || '0')) {
      throw new Error('這個團的共同欄位已在另一個畫面更新，請重新整理後再儲存。');
    }
  }
  function dropOrderFromGroup(groupId, orderId) {
    var owner = groupsMap[groupId];
    if (!owner) return;
    owner.orders = (owner.orders || []).filter(function (o) { return String(o.id) !== String(orderId); });
  }

  // 舊版前端把「移到別團」送成同一筆客訂的刪除加新增。當成移動處理，不能真的刪掉。
  var upsertIds = {};
  for (mi = 0; mi < mutations.length; mi++) {
    if (mutations[mi].op === 'upsertOrder' && mutations[mi].order) upsertIds[String(mutations[mi].order.id)] = true;
  }

  var orderOps = {};      // 客訂 ID → { mode, groupId }
  var touchedGroups = {}; // 列有變動、要檢查的團
  var revGroups = {};     // 團版本要加一的團
  var patchedGroups = {}; // 共用欄要寫到每一列的團
  var settingWrites = []; // 要寫進系統設定的團欄位
  var removedGroups = {};
  var checkedGroupRev = {};

  function upsertOrder(groupId, order, needRev) {
    oid = String(order.id || '');
    if (!oid) throw new Error('客訂缺少編號，無法儲存。');
    if (needRev) requireOrderRev(oid);
    var target = groupsMap[groupId];
    var home = orderHome[oid];
    if (home && home !== groupId) {
      dropOrderFromGroup(home, oid);
      touchedGroups[home] = true;
      revGroups[home] = true;
    }
    if (home !== groupId) revGroups[groupId] = true;
    gb_normalizeOrderTotals_(order);
    var replaced = false;
    for (var k = 0; k < target.orders.length; k++) {
      if (String(target.orders[k].id) === oid) {
        target.orders[k] = order;
        replaced = true;
      }
    }
    if (!replaced) target.orders.push(order);
    orderHome[oid] = groupId;
    orderOps[oid] = { mode: 'upsert', groupId: groupId };
    touchedGroups[groupId] = true;
  }

  for (mi = 0; mi < mutations.length; mi++) {
    m = mutations[mi];
    if (m.op === 'createGroup') {
      if (!m.group || !m.group.id) throw new Error('新團缺少編號，無法儲存。');
      gid = String(m.group.id);
      if (groupsMap[gid]) throw new Error('這個團已經存在，請重新載入後再試。');
      if (m.group.ordersOmitted) throw new Error('這個團的資料不完整，請重新載入後再試。');
      g = gb_newGroup_(m.group);
      groupsMap[gid] = g;
      delete removedGroups[gid];
      touchedGroups[gid] = true;
      revGroups[gid] = true;
      settingWrites.push({ group: g, fields: null });
      var seedOrders = m.group.orders || [];
      for (i = 0; i < seedOrders.length; i++) {
        if (orderHome[String(seedOrders[i].id)]) throw new Error('新團裡的客訂編號已被使用，請重新載入後再試。');
        upsertOrder(gid, seedOrders[i], false);
      }
    } else if (m.op === 'deleteGroup') {
      gid = String(m.groupId || '');
      g = groupsMap[gid];
      if (!g) continue;
      requireGroupRev(gid);
      var doomed = g.orders || [];
      for (i = 0; i < doomed.length; i++) {
        orderOps[String(doomed[i].id)] = { mode: 'delete', groupId: gid };
        delete orderHome[String(doomed[i].id)];
      }
      delete groupsMap[gid];
      delete touchedGroups[gid];
      delete patchedGroups[gid];
      removedGroups[gid] = true;
      revGroups[gid] = true;
    } else if (m.op === 'patchGroup') {
      gid = String(m.groupId || '');
      g = groupsMap[gid];
      if (!g) throw new Error('這個團已不存在，請重新載入後再試。');
      if (!checkedGroupRev[gid]) {
        requireGroupRev(gid);
        checkedGroupRev[gid] = true;
      }
      var fields = m.fields || {};
      var settingFields = [];
      for (var key in fields) {
        if (!gb_hasOwn_(fields, key)) continue;
        if (key === 'orders' || key === 'id' || key === 'groupRevision') continue;
        if (GB_SHARED_GROUP_FIELDS.indexOf(key) >= 0) patchedGroups[gid] = true;
        else if (GB_SETTING_GROUP_FIELDS.indexOf(key) >= 0) settingFields.push(key);
        else throw new Error('不支援用局部更新修改這個團務欄位：' + key);
        g[key] = fields[key];
      }
      if (gb_hasOwn_(fields, 'imageUrls') && !gb_hasOwn_(fields, 'coverImageUrl')) {
        // 只送圖片清單時，封面跟著第一張圖走。
        g.coverImageUrl = (fields.imageUrls && fields.imageUrls[0]) || '';
      }
      if (settingFields.length) settingWrites.push({ group: g, fields: settingFields });
      touchedGroups[gid] = true;
      revGroups[gid] = true;
    } else if (m.op === 'upsertOrder') {
      if (!m.order) throw new Error('缺少客訂內容，無法儲存。');
      gid = String(m.groupId || '');
      if (!groupsMap[gid]) {
        // 舊版前端新建團的第一筆客訂會帶 group。沒帶就是那個團已經被刪掉了。
        if (!m.group) throw new Error('這個團已不存在，請重新載入後再試。');
        g = gb_newGroup_(m.group);
        g.id = gid;
        groupsMap[gid] = g;
        settingWrites.push({ group: g, fields: null });
        revGroups[gid] = true;
      }
      upsertOrder(gid, m.order, true);
    } else if (m.op === 'deleteOrder') {
      oid = String(m.orderId || '');
      if (upsertIds[oid]) continue;
      requireOrderRev(oid);
      var from = orderHome[oid];
      if (!from) continue;
      dropOrderFromGroup(from, oid);
      delete orderHome[oid];
      orderOps[oid] = { mode: 'delete', groupId: from };
      touchedGroups[from] = true;
      revGroups[from] = true;
    } else {
      throw new Error('不支援的儲存操作：' + String(m.op));
    }
  }

  var writes = [];
  for (gid in removedGroups) {
    if (gb_hasOwn_(removedGroups, gid)) gb_removeGroupRows_(rows, gid);
  }
  for (oid in orderOps) {
    if (!gb_hasOwn_(orderOps, oid)) continue;
    var op = orderOps[oid];
    if (removedGroups[op.groupId]) continue;
    var built = op.mode === 'delete' ? [] : gb_orderRows_(groupsMap[op.groupId], gb_findOrder_(groupsMap[op.groupId], oid), exportDate);
    gb_putOrderRows_(rows, oid, built, op.groupId);
    writes.push({ orderId: oid, rows: built.length, mode: op.mode === 'delete' ? 'delete' : 'order', columns: GB_COLS });
  }
  for (gid in patchedGroups) {
    if (!gb_hasOwn_(patchedGroups, gid) || !groupsMap[gid]) continue;
    writes.push({
      groupId: gid, rows: gb_applyGroupColumns_(rows, groupsMap[gid]),
      columns: GB_COL.GROUP_LINK - GB_COL.SHIP_DATE + 1, mode: 'groupFields'
    });
  }
  var rollups = [];
  for (gid in touchedGroups) {
    if (!gb_hasOwn_(touchedGroups, gid) || !groupsMap[gid]) continue;
    gb_settleGroupRows_(rows, groupsMap[gid], exportDate);
    var check = gb_checkGroupRows_(rows, gid);
    if (!check.ok) throw new Error('整團彙整與明細不一致：' + gid);
    rollups.push(check);
  }
  if (gb_testFailStep_() === 'rollup') {
    PropertiesService.getScriptProperties().deleteProperty('HEINA_FAIL_STEP');
    throw new Error('彙整失敗');
  }
  if (gb_testFailStep_() === 'after-delete') {
    PropertiesService.getScriptProperties().deleteProperty('HEINA_FAIL_STEP');
    throw new Error('測試：寫入中斷');
  }

  gb_flushOrderRows_(orderSheet, before, rows);
  var imageOptions = { skipImages: false };
  for (i = 0; i < settingWrites.length; i++) {
    if (removedGroups[String(settingWrites[i].group.id)]) continue;
    gb_writeGroupSettings_(settingWrites[i].group, settingWrites[i].fields, imageOptions);
  }
  gb_applySharedLists_(settingsSheet, payload);
  gb_applySettingsPatch_(settingsSheet, payload.settingsPatch);

  var orderIdList = gb_keys_(orderOps);
  var revGroupList = gb_keys_(revGroups);
  var removedList = gb_keys_(removedGroups);
  var changedGroups = {};
  for (gid in touchedGroups) if (gb_hasOwn_(touchedGroups, gid)) changedGroups[gid] = true;
  for (i = 0; i < revGroupList.length; i++) if (!removedGroups[revGroupList[i]]) changedGroups[revGroupList[i]] = true;

  var orderRevisionsOut = gb_bumpRevs_(settingsSheet, 'gb_orderRevMap', orderIdList);
  var groupRevisionsOut = gb_bumpRevs_(settingsSheet, 'gb_groupRevMap', revGroupList);
  var nextRev = gb_nextDataRevision_(settingsSheet);
  gb_appendChangeLog_(nextRev, orderIdList, gb_keys_(changedGroups), { removedGroupIds: removedList });
  return {
    status: 'success', dataRevision: nextRev, rollups: rollups, writes: writes, sync: 'complete',
    operationId: payload.operationId || ('mut_' + new Date().getTime()),
    orderRevisions: orderRevisionsOut, groupRevisions: groupRevisionsOut, apiLevel: GB_API_LEVEL
  };
}

function gb_findOrder_(group, orderId) {
  var orders = (group && group.orders) || [];
  for (var i = 0; i < orders.length; i++) {
    if (String(orders[i].id) === String(orderId)) return orders[i];
  }
  return null;
}

/* ---------- 寫入：整份儲存（只有舊版前端還會用） ---------- */

/**
 * payload.groups 裡的團整團覆寫；payload.removedGroupIds 裡的團刪除；其餘的團原樣保留。
 * 舊版前端的清單可能不完整（只讀進行中的團、另一個分頁剛開的新團不在裡面），
 * 所以「沒送來」不等於「要刪掉」。
 */
function gb_applyFullSaveLocked_(payload) {
  var ss = SpreadsheetApp.getActive();
  var orderSheet = ss.getSheetByName(GB_SHEET_ORDERS);
  var settingsSheet = ss.getSheetByName(GB_SHEET_SETTINGS);
  var settings = gb_loadSettingsMap_(settingsSheet).map;
  var before = gb_readOrderRows_(orderSheet);
  var rows = before.slice();
  var current = gb_groupsFromRows_(rows).map;
  var orderRevMap = gb_revMap_(settings, 'gb_orderRevMap');
  var incoming = payload.groups || [];
  var exportDate = gb_todayText_();
  var imageOptions = { skipImages: !!payload.skipUnchangedImages };
  var gi, oi, gid, g;

  // 送來的團或客訂如果比試算表舊（別的畫面改過、付款已確認），整份退回，不讓舊資料蓋回去。
  var groupRevMap = gb_revMap_(settings, 'gb_groupRevMap');
  for (gi = 0; gi < incoming.length; gi++) {
    var sentGroupRev = incoming[gi].groupRevision;
    var sentGroupId = String(incoming[gi].id || '');
    if (current[sentGroupId] && sentGroupRev != null && String(sentGroupRev) !== '' &&
        String(sentGroupRev) !== String(groupRevMap[sentGroupId] || '0')) {
      throw new Error('「' + String(incoming[gi].name || sentGroupId) + '」已在另一個畫面更新，請重新整理後再儲存。');
    }
    var sentOrders = incoming[gi].orders || [];
    for (oi = 0; oi < sentOrders.length; oi++) {
      var sentRev = sentOrders[oi].orderRevision;
      if (sentRev == null || String(sentRev) === '') continue;
      if (String(sentRev) !== String(orderRevMap[String(sentOrders[oi].id)] || '0')) {
        throw new Error('「' + String(incoming[gi].name || incoming[gi].id) + '」的客訂已在另一個畫面更新，請重新整理後再儲存。');
      }
    }
  }

  var writtenIds = [];
  var rollups = [];
  for (gi = 0; gi < incoming.length; gi++) {
    g = incoming[gi];
    gid = String(g && g.id ? g.id : '');
    if (!gid) continue;
    if (g.ordersOmitted) {
      // 只有標頭的團：只更新共用欄與設定，客訂、圖片、說明不動。
      if (!current[gid]) continue;
      gb_applyGroupColumns_(rows, g);
      var headerFields = [];
      for (var fi = 0; fi < GB_SETTING_GROUP_FIELDS.length; fi++) {
        var field = GB_SETTING_GROUP_FIELDS[fi];
        if (field === 'imageUrls' || field === 'coverImageUrl' || field === 'description') continue;
        if (gb_hasOwn_(g, field)) headerFields.push(field);
      }
      gb_writeGroupSettings_(g, headerFields, { skipImages: true });
      writtenIds.push(gid);
      continue;
    }
    var orderIds = [];
    for (oi = 0; oi < (g.orders || []).length; oi++) orderIds.push(g.orders[oi].id);
    gb_putGroupRows_(rows, gid, gb_groupRows_(g, exportDate), orderIds);
    gb_writeGroupSettings_(g, null, imageOptions);
    writtenIds.push(gid);
  }
  var removedIds = [];
  var removedList = payload.removedGroupIds || [];
  for (gi = 0; gi < removedList.length; gi++) {
    gid = String(removedList[gi] || '');
    if (!gid || writtenIds.indexOf(gid) >= 0) continue;
    if (gb_removeGroupRows_(rows, gid) >= 0) removedIds.push(gid);
  }
  // 客訂被移走後變成空的團，補回一列團資料。
  for (gid in current) {
    if (!gb_hasOwn_(current, gid) || removedIds.indexOf(gid) >= 0) continue;
    gb_settleGroupRows_(rows, current[gid], exportDate);
  }
  for (gi = 0; gi < writtenIds.length; gi++) {
    var check = gb_checkGroupRows_(rows, writtenIds[gi]);
    if (!check.ok) throw new Error('整團彙整與明細不一致：' + writtenIds[gi]);
    rollups.push(check);
  }

  gb_flushOrderRows_(orderSheet, before, rows);

  // 日記帳與團務分開寫入，避免 saveAppData 覆蓋銀行日記帳
  if (payload.exchangeRate != null) gb_upsertSetting_(settingsSheet, 'exchangeRate', String(payload.exchangeRate));
  if (payload.portalConfig) gb_writePortalConfig_(settingsSheet, payload.portalConfig);
  if (payload.portalLookupCustomers) gb_writePortalLookupCustomers_(settingsSheet, payload.portalLookupCustomers);
  if (payload.customerBalanceMemos) gb_writeCustomerBalanceMemos_(settingsSheet, payload.customerBalanceMemos);
  gb_applySharedLists_(settingsSheet, payload);
  gb_applySettingsPatch_(settingsSheet, payload.settingsPatch);

  var nextRev = gb_nextDataRevision_(settingsSheet);
  gb_appendChangeLog_(nextRev, [], writtenIds, { removedGroupIds: removedIds });
  return { status: 'success', dataRevision: nextRev, rollups: rollups, apiLevel: GB_API_LEVEL };
}

function gb_performSave_(payload) {
  return gb_withDocumentLock_(function () {
    return gb_performSaveLocked_(payload);
  });
}

function gb_performSaveLocked_(payload) {
  gb_initSheets_();
  var settingsSheet = SpreadsheetApp.getActive().getSheetByName(GB_SHEET_SETTINGS);
  GB_SETTINGS_CACHE_ = null;
  var currentRev = String(gb_loadSettingsMap_(settingsSheet).map.gb_dataRevision || '0');
  if (payload && payload.mutations) {
    if (payload.dataRevision == null || String(payload.dataRevision) === '') {
      throw new Error('缺少資料版本，請重新載入後再儲存');
    }
    return gb_applyMutationsLocked_(payload, currentRev);
  }
  gb_requireRevision_(payload, currentRev);
  return gb_applyFullSaveLocked_(payload);
}

/* ---------- 寫入：付款審核 ---------- */

/** 已持有文件鎖。只重寫列出的訂單列，回報清單用這次鎖內讀到的完整清單。不寫日記帳。 */
function gb_commitPaymentLocked_(groups, orderIds, reports, opId) {
  var orderSheet = SpreadsheetApp.getActive().getSheetByName(GB_SHEET_ORDERS);
  var settingsSheet = SpreadsheetApp.getActive().getSheetByName(GB_SHEET_SETTINGS);
  var before = gb_readOrderRows_(orderSheet);
  var rows = before.slice();
  var exportDate = gb_todayText_();
  var seen = {};
  var unique = [];
  var writes = [];
  var touched = {};
  var i, gi, oi;
  for (i = 0; i < (orderIds || []).length; i++) {
    var orderId = String(orderIds[i] || '');
    if (!orderId || seen[orderId]) continue;
    seen[orderId] = true;
    unique.push(orderId);
    var group = null;
    var order = null;
    for (gi = 0; gi < (groups || []).length; gi++) {
      var list = groups[gi].orders || [];
      for (oi = 0; oi < list.length; oi++) {
        if (String(list[oi].id) === orderId) {
          group = groups[gi];
          order = list[oi];
        }
      }
    }
    var built = group ? gb_orderRows_(group, order, exportDate) : [];
    gb_putOrderRows_(rows, orderId, built, group ? group.id : '');
    if (group) touched[String(group.id)] = group;
    writes.push({ orderId: orderId, rows: built.length, mode: built.length ? 'order' : 'delete', columns: GB_COLS });
  }
  var rollups = [];
  for (var gid in touched) {
    if (!gb_hasOwn_(touched, gid)) continue;
    gb_settleGroupRows_(rows, touched[gid], exportDate);
    var check = gb_checkGroupRows_(rows, gid);
    if (!check.ok) throw new Error('整團彙整與明細不一致：' + gid);
    rollups.push(check);
  }
  gb_flushOrderRows_(orderSheet, before, rows);
  gb_bumpRevs_(settingsSheet, 'gb_orderRevMap', unique);
  gb_writePaymentReports_(settingsSheet, reports || []);
  var nextRev = gb_nextDataRevision_(settingsSheet);
  gb_appendChangeLog_(nextRev, unique, []);
  return { writes: writes, dataRevision: nextRev, rollups: rollups, operationId: opId || '' };
}

/* ---------- 維護 ---------- */

/**
 * 舊版每存一筆客訂就在「系統設定」留一列備份標記（gb_op_…:order:…），從來不會被讀取。
 * 這些列越積越多，會拖慢每一次讀取。這個函式把它們清空並回傳清掉幾列。
 * 付款操作的紀錄（確認、補款、撤銷）不會被動到。
 * 從 Apps Script 編輯器手動執行一次即可。
 */
function heinaPruneOperationMarkers() {
  return gb_withDocumentLock_(function () {
    var sheet = SpreadsheetApp.getActive().getSheetByName(GB_SHEET_SETTINGS);
    var last = sheet.getLastRow();
    if (last < 2) return { removed: 0 };
    var values = sheet.getRange(2, 1, last - 1, 2).getValues();
    var kept = [];
    var removed = 0;
    for (var i = 0; i < values.length; i++) {
      var key = String(values[i][0] || '');
      var marker = false;
      if (key.indexOf('gb_op_') === 0) {
        try {
          var record = JSON.parse(String(values[i][1]));
          marker = !!record && record.status === 'backup' && gb_keys_(record).length <= 2;
        } catch (ignore) {}
      }
      if (marker) removed++;
      else kept.push(values[i]);
    }
    if (!removed) return { removed: 0 };
    for (var pad = kept.length; pad < values.length; pad++) kept.push(['', '']);
    sheet.getRange(2, 1, kept.length, 2).setValues(kept);
    GB_SETTINGS_CACHE_ = null;
    return { removed: removed };
  });
}
