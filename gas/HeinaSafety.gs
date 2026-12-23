var HEINA_TEST_SHEET_ID_ = '1oU9ndUnjoW7PaAezK9eEVAdMyXjG8Z1csyqBfex55ak';

function heinaBindTestGuard() {
  var id = SpreadsheetApp.getActive().getId();
  if (id !== HEINA_TEST_SHEET_ID_) {
    throw new Error('拒絕綁定：這不是測試試算表');
  }
  var props = PropertiesService.getScriptProperties();
  props.setProperty('HEINA_ONLY_SPREADSHEET_ID', id);
  props.setProperty('HEINA_TEST_MODE', '1');
  return { ok: true, id: id };
}

function gb_assertWritableSpreadsheet_() {
  var guard = PropertiesService.getScriptProperties().getProperty('HEINA_ONLY_SPREADSHEET_ID');
  if (!guard) return;
  var id = SpreadsheetApp.getActive().getId();
  if (id !== guard) throw new Error('拒絕寫入：目前試算表不是允許的測試表');
}

function gb_withDocumentLock_(fn) {
  gb_assertWritableSpreadsheet_();
  var lock = LockService.getDocumentLock();
  if (!lock.tryLock(25000)) throw new Error('另一筆寫入進行中，請稍候再試');
  try {
    GB_SETTINGS_CACHE_ = null;
    // 每天第一次寫入之前先備份，任何寫入路徑出錯都還有前一刻的資料可以還原。
    gb_ensureDailyBackup_();
    GB_SETTINGS_CACHE_ = null;
    return fn();
  } finally {
    GB_SETTINGS_CACHE_ = null;
    lock.releaseLock();
  }
}

function gb_requireRevision_(payload, currentRev) {
  if (!payload || payload.dataRevision == null || String(payload.dataRevision) === '') {
    throw new Error('缺少資料版本，請重新載入後再儲存');
  }
  if (String(payload.dataRevision) !== String(currentRev)) {
    throw new Error('資料已在另一個畫面更新，請重新整理後再儲存，避免蓋過剛改的內容。');
  }
}

function gb_currentRevision_() {
  GB_SETTINGS_CACHE_ = null;
  var sheet = SpreadsheetApp.getActive().getSheetByName(GB_SHEET_SETTINGS);
  var cache = gb_loadSettingsMap_(sheet);
  return String(cache.map.gb_dataRevision || '0');
}

function gb_testFailStep_() {
  if (PropertiesService.getScriptProperties().getProperty('HEINA_TEST_MODE') !== '1') return '';
  return PropertiesService.getScriptProperties().getProperty('HEINA_FAIL_STEP') || '';
}

function gb_opGet_(id) {
  if (!id) return null;
  GB_SETTINGS_CACHE_ = null;
  var cache = gb_loadSettingsMap_();
  var raw = cache.map['gb_op_' + id];
  if (!raw) return null;
  try { return JSON.parse(String(raw)); } catch (e) { return null; }
}

function gb_opSet_(id, obj) {
  var sheet = SpreadsheetApp.getActive().getSheetByName(GB_SHEET_SETTINGS);
  gb_upsertSetting_(sheet, 'gb_op_' + id, JSON.stringify(obj));
}

function gb_demoClearHazard_() {
  var ss = SpreadsheetApp.getActive();
  var sh = ss.getSheetByName('失敗演練');
  if (!sh) sh = ss.insertSheet('失敗演練');
  sh.clear();
  sh.getRange(1, 1, 2, 1).setValues([['保持'], ['資料']]);
  var last = sh.getLastRow();
  if (last > 0) sh.getRange(1, 1, last, 1).clearContent();
  var lost = String(sh.getRange(1, 1).getValue() || '') === '';
  sh.getRange(1, 1, 2, 1).setValues([['已恢復'], ['演練結束']]);
  return lost;
}

function heinaLockProbe() {
  gb_assertWritableSpreadsheet_();
  var lock = LockService.getDocumentLock();
  var ok = lock.tryLock(800);
  if (!ok) return { acquired: false };
  Utilities.sleep(4000);
  lock.releaseLock();
  return { acquired: true };
}

function gb_groupSeed_(id, name) {
  return {
    id: id, name: name, status: '已登記', closingDate: '2026-08-01', saleEndDate: '2026-08-02',
    officialShipDate: '11月下旬', jpyAmount: 0, orderId: '', logisticsId: '', purchaseLink: '', orders: []
  };
}

function gb_saveMut_(rev, mutations, opId) {
  var all = gb_fetchAllData_();
  var orderRevs = {};
  var groupRevs = {};
  var i, o, order;
  for (i = 0; i < (mutations || []).length; i++) {
    var m = mutations[i];
    if (m.op === 'deleteOrder' || (m.op === 'upsertOrder' && m.order)) {
      var oid = m.op === 'deleteOrder' ? m.orderId : m.order.id;
      order = heinaFindOrder_(all, oid);
      orderRevs[oid] = order ? String(order.order.orderRevision || '0') : '0';
    }
    if (m.op === 'patchGroup' || m.op === 'upsertOrder') {
      var gid = m.groupId;
      var g = null;
      for (o = 0; o < all.groups.length; o++) if (all.groups[o].id === gid) g = all.groups[o];
      groupRevs[gid] = g ? String(g.groupRevision || '0') : '0';
    }
  }
  return gb_performSave_({
    dataRevision: rev,
    orderRevisions: orderRevs,
    groupRevisions: groupRevs,
    mutations: mutations,
    operationId: opId,
    skipUnchangedImages: true
  });
}

function heinaRunSafetySelfTest() {
  heinaBindTestGuard();
  if (SpreadsheetApp.getActive().getId() !== HEINA_TEST_SHEET_ID_) {
    throw new Error('測試中止：寫入目標不是測試試算表');
  }
  var results = [];
  function check(phase, name, ok, detail) {
    results.push({ phase: phase, name: name, ok: !!ok, detail: String(detail == null ? '' : detail) });
    if (!ok) throw new Error(phase + ' ' + name + ' — ' + detail);
  }
  try {
    var rev = gb_currentRevision_();
    var missing = false;
    try { gb_saveMut_( '', [], 'op_missing'); } catch (e) { missing = String(e.message).indexOf('缺少資料版本') >= 0; }
    check('1', '缺少版本號被拒絕', missing, missing ? '已拒絕' : '沒有拒絕');

    var stale = false;
    try {
      gb_performSave_({
        dataRevision: rev,
        orderRevisions: {},
        groupRevisions: {},
        mutations: [{ op: 'upsertOrder', groupId: 'g_safe_a', order: { id: 'ord_safe_a1', customerName: '範例客人', deposit: 500, domesticShip: 0, intlShip: 0, paymentStatus: '未付款', paymentInfo: '', items: [{ name: '範例商品A', qty: 1, jpy: 1999, twd: 590 }] } }],
        operationId: 'op_no_order_rev'
      });
    } catch (e2) { stale = String(e2.message).indexOf('缺少這筆訂單的版本') >= 0; }
    check('1', '缺訂單版本時拒絕局部寫入', stale, stale ? '已拒絕' : '沒有拒絕');

    var hazard = gb_demoClearHazard_();
    check('1', '先清空再中斷會讓資料消失', hazard, hazard ? '演練表已清空後恢復' : '演練沒有清空');

    var seeded = gb_saveMut_(rev, [
      { op: 'upsertOrder', groupId: 'g_safe_a', group: gb_groupSeed_('g_safe_a', '安全團A'), order: { id: 'ord_safe_a1', customerName: '範例客人', deposit: 500, domesticShip: 0, intlShip: 0, paymentStatus: '未付款', paymentInfo: '11/20 #66666', items: [{ name: '範例商品A', qty: 1, jpy: 1999, twd: 590 }, { name: '範例商品B', qty: 2, jpy: 999, twd: 125 }] } },
      { op: 'upsertOrder', groupId: 'g_safe_b', group: gb_groupSeed_('g_safe_b', '安全團B'), order: { id: 'ord_safe_b1', customerName: '範例客人B', deposit: 20, domesticShip: 0, intlShip: 0, paymentStatus: '未付款', paymentInfo: '', items: [{ name: '範例商品C', qty: 1, jpy: 100, twd: 40 }] } }
    ], 'op_seed');
    var rollA = null, rollB = null, ri;
    for (ri = 0; ri < seeded.rollups.length; ri++) {
      if (seeded.rollups[ri].groupId === 'g_safe_a') rollA = seeded.rollups[ri];
      if (seeded.rollups[ri].groupId === 'g_safe_b') rollB = seeded.rollups[ri];
    }
    check('3', '範本形狀匯入後 A 團合計 840', rollA && rollA.totalTwd === 840 && rollA.orderCount === 1, 'A ' + (rollA ? rollA.totalTwd : '無'));
    check('3', 'B 團合計 40', rollB && rollB.totalTwd === 40, 'B ' + (rollB ? rollB.totalTwd : '無'));
    rev = seeded.dataRevision;

    var qty = gb_saveMut_(rev, [
      { op: 'upsertOrder', groupId: 'g_safe_a', order: { id: 'ord_safe_a1', customerName: '範例客人', deposit: 600, domesticShip: 0, intlShip: 0, paymentStatus: '未付款', paymentInfo: '11/20 #66666', items: [{ name: '範例商品A', qty: 1, jpy: 1999, twd: 590 }, { name: '範例商品B', qty: 1, jpy: 999, twd: 125 }] } }
    ], 'op_qty');
    var afterA = null, afterB = gb_rawGroupCheck_('g_safe_b');
    for (ri = 0; ri < qty.rollups.length; ri++) if (qty.rollups[ri].groupId === 'g_safe_a') afterA = qty.rollups[ri];
    check('3', '只改 A 團數量後整團重算為 715', afterA && afterA.totalTwd === 715, 'A ' + (afterA ? afterA.totalTwd : '無'));
    check('3', '沒改到的 B 團維持 40', afterB.totalTwd === 40 && qty.rollups.length === 1, 'B ' + afterB.totalTwd + '，重算團數 ' + qty.rollups.length);
    var movedBalance = gb_fetchAllData_();
    var aOrder = null, gi, oi;
    for (gi = 0; gi < movedBalance.groups.length; gi++) {
      if (movedBalance.groups[gi].id !== 'g_safe_a') continue;
      for (oi = 0; oi < movedBalance.groups[gi].orders.length; oi++) {
        if (movedBalance.groups[gi].orders[oi].id === 'ord_safe_a1') aOrder = movedBalance.groups[gi].orders[oi];
      }
    }
    check('3', '訂金 600 時尾款為 115', aOrder && aOrder.deposit === 600 && aOrder.balance === 115, '訂金 ' + (aOrder ? aOrder.deposit : '') + ' 尾款 ' + (aOrder ? aOrder.balance : ''));
    rev = qty.dataRevision;

    var second = gb_saveMut_(rev, [
      { op: 'patchGroup', groupId: 'g_safe_a', fields: { name: '安全團A已改', status: '官方已發貨' } }
    ], 'op_rename');
    check('4', '連續第二次儲存使用新版本', second.dataRevision !== rev, second.dataRevision);
    rev = second.dataRevision;

    var moved = gb_saveMut_(rev, [
      { op: 'upsertOrder', groupId: 'g_safe_b', order: aOrder }
    ], 'op_move');
    var mA = gb_rawGroupCheck_('g_safe_a');
    var mB = gb_rawGroupCheck_('g_safe_b');
    check('3', '訂單移到 B 團後兩邊都重算', mA.orderCount === 0 && mB.orderCount === 2 && mB.totalTwd === 755, 'A筆數 ' + mA.orderCount + ' B合計 ' + mB.totalTwd);
    rev = moved.dataRevision;
    gb_saveMut_(rev, [{ op: 'upsertOrder', groupId: 'g_safe_a', order: aOrder }], 'op_move_back');
    rev = gb_currentRevision_();

    PropertiesService.getScriptProperties().setProperty('HEINA_FAIL_STEP', 'after-delete');
    var interrupted = false;
    var beforeB = gb_rawGroupCheck_('g_safe_b').totalTwd;
    try {
      gb_saveMut_(rev, [{ op: 'upsertOrder', groupId: 'g_safe_a', order: { id: 'ord_safe_a1', customerName: '範例客人', deposit: 600, domesticShip: 0, intlShip: 0, paymentStatus: '未付款', paymentInfo: '11/20 #66666', items: [{ name: '只留一項', qty: 1, jpy: 1, twd: 10 }] } }], 'op_interrupt');
    } catch (e3) { interrupted = String(e3.message).indexOf('寫入中斷') >= 0; }
    var still = gb_rawGroupCheck_('g_safe_a');
    check('3', '寫入中斷後原列恢復且 B 團不變', interrupted && still.totalTwd === 715 && gb_rawGroupCheck_('g_safe_b').totalTwd === beforeB, 'A ' + still.totalTwd + ' B ' + gb_rawGroupCheck_('g_safe_b').totalTwd);
    rev = gb_currentRevision_();

    var ss = SpreadsheetApp.getActive();
    var settingsSheet = ss.getSheetByName(GB_SHEET_SETTINGS);
    gb_upsertSetting_(settingsSheet, 'gb_image_0_g_safe_a', 'IMG_KEEP');
    gb_upsertSetting_(settingsSheet, 'gb_imageCount_g_safe_a', '1');
    gb_writeGroupSettings_({ id: 'g_safe_a', description: '保持說明', imageUrls: ['IMG_NEW'], coverImageUrl: 'IMG_NEW' }, null, { skipImages: true });
    GB_SETTINGS_CACHE_ = null;
    var kept = String(gb_loadSettingsMap_().map.gb_image_0_g_safe_a || '');
    check('5', '沒改圖片時不覆寫圖片格', kept === 'IMG_KEEP', kept);

    var reports = [{
      id: 'pr_safe_1', customerName: '範例客人', remittanceDate: '2026-11-20', lastFive: '12345',
      totalAmount: 600, reportedTotalAmount: 600, orderIds: ['ord_safe_a1'], status: 'pending', submittedAt: new Date().getTime(),
      lines: [{ orderId: 'ord_safe_a1', groupId: 'g_safe_a', groupName: '安全團A已改', lookupCode: 'ord_safe_a1', deposit: 600, expectedDeposit: 600 }]
    }];
    gb_opSet_('op_confirm_1', { status: 'reset' });
    gb_opSet_('op_confirm_2', { status: 'reset' });
    gb_opSet_('op_revert_1', { status: 'reset' });
    gb_opSet_('op_sup_1', { status: 'reset' });
    gb_opSet_('op_sup_2', { status: 'reset' });
    gb_writePaymentReports_(settingsSheet, reports);
    gb_writePortalLookupCustomers_(settingsSheet, [{ name: '範例客人', lineDisplayName: '', lookupPin: '2468' }]);
    var confirmed = gb_confirmPaymentReport_({ reportId: 'pr_safe_1', remittanceBank: '範例銀行', operationId: 'op_confirm_1' });
    var again = gb_confirmPaymentReport_({ reportId: 'pr_safe_1', remittanceBank: '範例銀行', operationId: 'op_confirm_1' });
    var journalCount = 0;
    var allNow = gb_fetchAllData_();
    var ji;
    for (ji = 0; ji < (allNow.bankJournal || []).length; ji++) {
      if (String(allNow.bankJournal[ji].id) === 'j_pr_op_confirm_1') journalCount++;
    }
    var paid = null;
    for (gi = 0; gi < allNow.groups.length; gi++) {
      for (oi = 0; oi < allNow.groups[gi].orders.length; oi++) {
        if (allNow.groups[gi].orders[oi].id === 'ord_safe_a1') paid = allNow.groups[gi].orders[oi];
      }
    }
    check('2', '付款審核寫入一筆日記帳', confirmed.ok && journalCount === 1 && paid && paid.paymentStatus === '已付訂金', '日記帳 ' + journalCount + ' 狀態 ' + (paid ? paid.paymentStatus : ''));
    check('2', '同一審核操作再送不新增收入', again.ok && journalCount === 1 && paid.deposit === 600, '再送 ' + (again && again.ok) + ' 日記帳 ' + journalCount + ' 訂金 ' + (paid ? paid.deposit : ''));

    var reverted = gb_revertPaymentReport_({ reportId: 'pr_safe_1', operationId: 'op_revert_1' });
    allNow = gb_fetchAllData_();
    var afterRevert = null;
    var journalStill = 0;
    for (ji = 0; ji < allNow.bankJournal.length; ji++) if (String(allNow.bankJournal[ji].id) === 'j_pr_op_confirm_1') journalStill++;
    for (gi = 0; gi < allNow.groups.length; gi++) for (oi = 0; oi < allNow.groups[gi].orders.length; oi++) if (allNow.groups[gi].orders[oi].id === 'ord_safe_a1') afterRevert = allNow.groups[gi].orders[oi];
    var revertOp = gb_opGet_('op_revert_1');
    check('2', '撤銷後訂單未付款且日記帳收入仍在', reverted.ok && afterRevert.paymentStatus === '未付款' && afterRevert.deposit === 600 && afterRevert.paymentInfo === '' && journalStill === 1 && revertOp && revertOp.journalKept === true, '狀態 ' + afterRevert.paymentStatus + ' 備註長度 ' + String(afterRevert.paymentInfo || '').length + ' 日記帳 ' + journalStill);
    var revertedRow = null;
    var negativeRows = 0;
    for (ji = 0; ji < allNow.bankJournal.length; ji++) {
      if (String(allNow.bankJournal[ji].id) === 'j_pr_op_confirm_1') revertedRow = allNow.bankJournal[ji];
      if (Number(allNow.bankJournal[ji].amount) < 0) negativeRows++;
    }
    check('2', '日記帳可辨識付款操作 ID', revertedRow && revertedRow.operationId === 'op_confirm_1', revertedRow ? revertedRow.operationId : '無');
    check('2', '日記帳標示已撤銷審核且不是退款', revertedRow && String(revertedRow.reviewState).indexOf('撤銷') >= 0 && String(revertedRow.reviewState).indexOf('不是退款') >= 0 && negativeRows === 0 && Number(revertedRow.amount) === 600, revertedRow ? revertedRow.reviewState + ' / 金額 ' + revertedRow.amount + ' / 負數列 ' + negativeRows : '無');
    var rawIncome = 0;
    for (ji = 0; ji < allNow.bankJournal.length; ji++) rawIncome += Number(allNow.bankJournal[ji].amount) || 0;
    check('2', '原始收入合計與訂單已付金額分開', revertedRow && Number(revertedRow.amount) === 600 && afterRevert.deposit === 600 && rawIncome >= 600, '原始收入合計 ' + rawIncome + ' / 這筆收入 ' + (revertedRow ? revertedRow.amount : '') + ' / 訂單訂金 ' + afterRevert.deposit);

    gb_confirmPaymentReport_({ reportId: 'pr_safe_1', remittanceBank: '範例銀行', operationId: 'op_confirm_2' });
    gb_updatePaymentReportLineFlags_({ reportId: 'pr_safe_1', orderId: 'ord_safe_a1', needsSupplement: true });
    GB_SETTINGS_CACHE_ = null;
    var sup1 = gb_supplementPaymentReport_({ reportId: 'pr_safe_1', orderId: 'ord_safe_a1', amount: 30, remittanceDate: '2026-11-21', remittanceBank: '範例銀行', note: '補款', operationId: 'op_sup_1' });
    var sup2 = gb_supplementPaymentReport_({ reportId: 'pr_safe_1', orderId: 'ord_safe_a1', amount: 30, remittanceDate: '2026-11-21', remittanceBank: '範例銀行', note: '補款', operationId: 'op_sup_1' });
    allNow = gb_fetchAllData_();
    var dep = 0, supJ = 0;
    for (gi = 0; gi < allNow.groups.length; gi++) for (oi = 0; oi < allNow.groups[gi].orders.length; oi++) if (allNow.groups[gi].orders[oi].id === 'ord_safe_a1') dep = allNow.groups[gi].orders[oi].deposit;
    for (ji = 0; ji < allNow.bankJournal.length; ji++) if (String(allNow.bankJournal[ji].id) === 'j_sup_op_sup_1') supJ++;
    check('2', '同一補款操作再送不加第二次', sup1.ok && sup2.ok && dep === 630 && supJ === 1, '訂金 ' + dep + ' 日記帳 ' + supJ);

    gb_updatePaymentReportLineFlags_({ reportId: 'pr_safe_1', orderId: 'ord_safe_a1', needsSupplement: true });
    PropertiesService.getScriptProperties().setProperty('HEINA_FAIL_STEP', 'journal');
    var failedJournal = false;
    try {
      gb_supplementPaymentReport_({ reportId: 'pr_safe_1', orderId: 'ord_safe_a1', amount: 10, remittanceDate: '2026-11-22', remittanceBank: '範例銀行', note: '再補', operationId: 'op_sup_2' });
    } catch (e4) { failedJournal = String(e4.message).indexOf('日記帳寫入失敗') >= 0; }
    var midDep = 0;
    allNow = gb_fetchAllData_();
    for (gi = 0; gi < allNow.groups.length; gi++) for (oi = 0; oi < allNow.groups[gi].orders.length; oi++) if (allNow.groups[gi].orders[oi].id === 'ord_safe_a1') midDep = allNow.groups[gi].orders[oi].deposit;
    var resumed = gb_supplementPaymentReport_({ reportId: 'pr_safe_1', orderId: 'ord_safe_a1', amount: 10, remittanceDate: '2026-11-22', remittanceBank: '範例銀行', note: '再補', operationId: 'op_sup_2' });
    allNow = gb_fetchAllData_();
    var endDep = 0, sup2n = 0;
    for (gi = 0; gi < allNow.groups.length; gi++) for (oi = 0; oi < allNow.groups[gi].orders.length; oi++) if (allNow.groups[gi].orders[oi].id === 'ord_safe_a1') endDep = allNow.groups[gi].orders[oi].deposit;
    for (ji = 0; ji < allNow.bankJournal.length; ji++) if (String(allNow.bankJournal[ji].id) === 'j_sup_op_sup_2') sup2n++;
    check('2', '日記帳失敗後補寫不重加訂金', failedJournal && midDep === 640 && resumed.ok && endDep === 640 && sup2n === 1, '中途 ' + midDep + ' 補寫後 ' + endDep + ' 日記帳 ' + sup2n);

    var lookup = gb_customerLookup_({ customerName: '範例客人', lookupPin: '2468' });
    var match = lookup.matches && lookup.matches.length ? lookup.matches[0] : null;
    var sheetOrder = null;
    allNow = gb_fetchAllData_();
    for (gi = 0; gi < allNow.groups.length; gi++) for (oi = 0; oi < allNow.groups[gi].orders.length; oi++) if (allNow.groups[gi].orders[oi].id === 'ord_safe_a1') sheetOrder = allNow.groups[gi].orders[oi];
    check('4', '查單與試算表明細一致', match && sheetOrder && match.order.deposit === sheetOrder.deposit && match.order.balance === sheetOrder.balance && match.order.paymentStatus === sheetOrder.paymentStatus && match.groupName === allNow.groups.filter(function (g) { return g.id === 'g_safe_a'; })[0].name, match ? (match.order.deposit + '/' + match.order.balance + '/' + match.order.paymentStatus) : '無查單');

    var snap = { dataRevision: gb_currentRevision_(), group: gb_rawGroupCheck_('g_safe_a') };
    check('4', '版本檢查只帶該團合計', snap.group.groupId === 'g_safe_a' && snap.dataRevision !== '', snap.dataRevision + ' / ' + snap.group.totalTwd);

    var started = Date.now();
    gb_fetchAllData_();
    check('5', '測試表讀取完成', true, (Date.now() - started) + ' 毫秒');
  } catch (err) {
    results.push({ phase: 'stop', name: '測試中止', ok: false, detail: err && err.message ? String(err.message) : String(err) });
  }
  var outId = SpreadsheetApp.getActive().getId();
  var log = SpreadsheetApp.getActive().getSheetByName('測試結果');
  if (!log) log = SpreadsheetApp.getActive().insertSheet('測試結果');
  log.clear();
  var lines = [['階段', '項目', '通過', '明細', '試算表']];
  var ri2;
  for (ri2 = 0; ri2 < results.length; ri2++) {
    lines.push([results[ri2].phase, results[ri2].name, results[ri2].ok ? '通過' : '失敗', results[ri2].detail, outId]);
  }
  if (lines.length) log.getRange(1, 1, lines.length, 5).setValues(lines);
  return { spreadsheetId: outId, results: results };
}

function heinaRowFingerprint_(orderId, columns) {
  var sheet = SpreadsheetApp.getActive().getSheetByName(GB_SHEET_ORDERS);
  var last = sheet.getLastRow();
  var rows = last > 1 ? sheet.getRange(2, 1, last - 1, GB_COLS).getValues() : [];
  var out = [];
  var i, c;
  for (i = 0; i < rows.length; i++) {
    if (String(rows[i][GB_COL.ORDER_ID]) !== String(orderId)) continue;
    var parts = [];
    if (!columns) {
      for (c = 0; c < GB_COLS; c++) parts.push(String(rows[i][c] == null ? '' : rows[i][c]));
    } else {
      for (c = 0; c < columns.length; c++) parts.push(String(rows[i][columns[c]] == null ? '' : rows[i][columns[c]]));
    }
    out.push(parts.join('|'));
  }
  return out.join('\n');
}

function heinaRunOrderSpanTest() {
  heinaBindTestGuard();
  if (SpreadsheetApp.getActive().getId() !== HEINA_TEST_SHEET_ID_) throw new Error('測試中止：寫入目標不是測試試算表');
  var results = [];
  function check(name, ok, detail) {
    results.push({ name: name, ok: !!ok, detail: String(detail == null ? '' : detail) });
    if (!ok) throw new Error(name + ' — ' + detail);
  }
  try {
    var rev = gb_currentRevision_();
    var seeded = gb_saveMut_(rev, [
      { op: 'upsertOrder', groupId: 'g_span_a', group: gb_groupSeed_('g_span_a', '局部團A'), order: { id: 'ord_span_a1', customerName: '局部客人A', deposit: 10, domesticShip: 0, intlShip: 0, paymentStatus: '未付款', paymentInfo: '', items: [{ name: '商品1', qty: 1, jpy: 100, twd: 30 }] } },
      { op: 'upsertOrder', groupId: 'g_span_a', order: { id: 'ord_span_a2', customerName: '局部客人B', deposit: 5, domesticShip: 0, intlShip: 0, paymentStatus: '未付款', paymentInfo: '', items: [{ name: '商品2', qty: 2, jpy: 50, twd: 15 }] } },
      { op: 'upsertOrder', groupId: 'g_span_b', group: gb_groupSeed_('g_span_b', '局部團B'), order: { id: 'ord_span_b1', customerName: '局部客人C', deposit: 8, domesticShip: 0, intlShip: 0, paymentStatus: '未付款', paymentInfo: '', items: [{ name: '商品3', qty: 1, jpy: 80, twd: 25 }] } }
    ], 'op_span_seed');
    var beforeA2 = heinaRowFingerprint_('ord_span_a2');
    var beforeB = heinaRowFingerprint_('ord_span_b1');
    rev = seeded.dataRevision;
    var edited = gb_saveMut_(rev, [
      { op: 'upsertOrder', groupId: 'g_span_a', order: { id: 'ord_span_a1', customerName: '局部客人A', deposit: 12, domesticShip: 0, intlShip: 0, paymentStatus: '未付款', paymentInfo: '', items: [{ name: '商品1', qty: 3, jpy: 100, twd: 30 }] } }
    ], 'op_span_edit');
    var write = (edited.writes || [])[0] || {};
    check('只寫入被改的訂單列', write.mode === 'order' && write.orderId === 'ord_span_a1' && write.rows === 1, '模式 ' + write.mode + ' 列數 ' + write.rows);
    check('同團另一筆訂單所有欄位不變', heinaRowFingerprint_('ord_span_a2') === beforeA2, '比對完成');
    check('其他團訂單所有欄位不變', heinaRowFingerprint_('ord_span_b1') === beforeB, '比對完成');
    var roll = null;
    var ri;
    for (ri = 0; ri < edited.rollups.length; ri++) if (edited.rollups[ri].groupId === 'g_span_a') roll = edited.rollups[ri];
    check('整團重算含兩筆訂單', roll && roll.orderCount === 2 && roll.totalTwd === 120, roll ? (roll.orderCount + '/' + roll.totalTwd) : '無');
    var itemCols = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 23, 24, 25];
    var itemBefore = heinaRowFingerprint_('ord_span_a2', itemCols);
    rev = edited.dataRevision;
    var renamed = gb_saveMut_(rev, [
      { op: 'patchGroup', groupId: 'g_span_a', fields: { name: '局部團A已改', status: '購買', officialShipDate: '12月上旬' } }
    ], 'op_span_name');
    var fieldWrite = (renamed.writes || [])[0] || {};
    check('團名只更新共用欄', fieldWrite.mode === 'groupFields' && fieldWrite.columns === 11, '模式 ' + fieldWrite.mode + ' 欄數 ' + fieldWrite.columns);
    check('共用欄更新沒改到其他訂單的商品與金額', heinaRowFingerprint_('ord_span_a2', itemCols) === itemBefore && heinaRowFingerprint_('ord_span_b1') === beforeB, '比對完成');
    var nameCol = heinaRowFingerprint_('ord_span_a1', [GB_COL.GROUP_NAME]);
    check('同一團的訂單看得到新團名', nameCol.indexOf('局部團A已改') >= 0 && heinaRowFingerprint_('ord_span_a2', [GB_COL.GROUP_NAME]).indexOf('局部團A已改') >= 0, nameCol);
    var peek = gb_peekRevision_();
    check('版本紀錄不是用合計金額', String(peek.dataRevision) === String(renamed.dataRevision) && peek.changes.length > 0 && String(peek.changes[peek.changes.length - 1].rev) === String(renamed.dataRevision), peek.dataRevision);
  } catch (err) {
    results.push({ name: '測試中止', ok: false, detail: err && err.message ? String(err.message) : String(err) });
  }
  var sheet = SpreadsheetApp.getActive().getSheetByName('局部更新結果');
  if (!sheet) sheet = SpreadsheetApp.getActive().insertSheet('局部更新結果');
  sheet.clear();
  var lines = [['項目', '通過', '明細', '試算表']];
  var n;
  for (n = 0; n < results.length; n++) lines.push([results[n].name, results[n].ok ? '通過' : '失敗', results[n].detail, SpreadsheetApp.getActive().getId()]);
  sheet.getRange(1, 1, lines.length, 4).setValues(lines);
  return { spreadsheetId: SpreadsheetApp.getActive().getId(), results: results };
}

function heinaCurrentRevision() {
  heinaBindTestGuard();
  return gb_currentRevision_();
}

function heinaPrepareParallel() {
  return heinaPrepareParallel_();
}

function heinaParallelTask(spec) {
  return heinaParallelTask_(spec);
}

function heinaParallelTask_(spec) {
  heinaBindTestGuard();
  var label = spec && spec.label ? String(spec.label) : 'task';
  var started = new Date().getTime();
  var out;
  try {
    if (spec.kind === 'mutate') {
      var saved = gb_performSave_({
        dataRevision: String(spec.revision),
        orderRevisions: spec.orderRevisions || {},
        groupRevisions: spec.groupRevisions || {},
        mutations: spec.mutations || [],
        operationId: spec.opId || ('par_' + started),
        skipUnchangedImages: true
      });
      out = { ok: true, dataRevision: saved.dataRevision, writes: saved.writes || [] };
    } else if (spec.kind === 'confirm') {
      out = gb_confirmPaymentReport_(spec.payload || {});
    } else if (spec.kind === 'lock') {
      out = heinaLockProbe();
    } else {
      out = { ok: false, message: '未知任務' };
    }
  } catch (err) {
    out = { ok: false, message: err && err.message ? String(err.message) : String(err) };
  }
  var log = SpreadsheetApp.getActive().getSheetByName('並行結果');
  if (!log) {
    log = SpreadsheetApp.getActive().insertSheet('並行結果');
    log.appendRow(['標籤', '開始', '結束', '結果']);
  }
  log.appendRow([label, started, new Date().getTime(), JSON.stringify(out)]);
  return out;
}

function heinaPrepareParallel_() {
  heinaBindTestGuard();
  var rev = gb_currentRevision_();
  var seeded = gb_saveMut_(rev, [
    { op: 'upsertOrder', groupId: 'g_par_a', group: gb_groupSeed_('g_par_a', '並行團A'), order: { id: 'ord_par_1', customerName: '並行客人1', deposit: 10, domesticShip: 0, intlShip: 0, paymentStatus: '未付款', paymentInfo: '', items: [{ name: '並行商品', qty: 1, jpy: 10, twd: 40 }] } },
    { op: 'upsertOrder', groupId: 'g_par_a', order: { id: 'ord_par_2', customerName: '並行客人2', deposit: 4, domesticShip: 0, intlShip: 0, paymentStatus: '未付款', paymentInfo: '', items: [{ name: '另一商品', qty: 1, jpy: 5, twd: 20 }] } }
  ], 'op_par_seed');
  var settings = SpreadsheetApp.getActive().getSheetByName(GB_SHEET_SETTINGS);
  gb_opSet_('op_par_confirm', { status: 'reset' });
  gb_writePaymentReports_(settings, [{
    id: 'pr_par_1', customerName: '並行客人1', remittanceDate: '2026-11-21', lastFive: '13579',
    totalAmount: 10, reportedTotalAmount: 10, orderIds: ['ord_par_1'], status: 'pending', submittedAt: new Date().getTime(),
    lines: [{ orderId: 'ord_par_1', groupId: 'g_par_a', groupName: '並行團A', lookupCode: 'ord_par_1', deposit: 10, expectedDeposit: 10 }]
  }]);
  return {
    revision: seeded.dataRevision,
    spreadsheetId: SpreadsheetApp.getActive().getId()
  };
}

function heinaOrderLevelSave_(globalRev, orderRevs, groupRevs, mutations, opId) {
  return gb_performSave_({
    dataRevision: String(globalRev),
    orderRevisions: orderRevs,
    groupRevisions: groupRevs,
    mutations: mutations,
    operationId: opId,
    skipUnchangedImages: true
  });
}

function heinaFindOrder_(all, orderId) {
  var gi, oi;
  for (gi = 0; gi < all.groups.length; gi++) {
    for (oi = 0; oi < (all.groups[gi].orders || []).length; oi++) {
      if (all.groups[gi].orders[oi].id === orderId) return { group: all.groups[gi], order: all.groups[gi].orders[oi] };
    }
  }
  return null;
}

function heinaOrderLevelSpec() {
  heinaBindTestGuard();
  var all = gb_fetchAllData_();
  var a = heinaFindOrder_(all, 'ord_ol_a');
  var b = heinaFindOrder_(all, 'ord_ol_b');
  return {
    global: gb_currentRevision_(),
    aRev: a.order.orderRevision,
    bRev: b.order.orderRevision,
    gRev: a.group.groupRevision
  };
}

function heinaOrderLevelTask(spec) {
  heinaBindTestGuard();
  var which = spec && spec.which === 'b' ? 'b' : 'a';
  var orderId = which === 'b' ? 'ord_ol_b' : 'ord_ol_a';
  var name = which === 'b' ? '版本客人B' : '版本客人A';
  var item = which === 'b' ? '版本商品B' : '版本商品A';
  var qty = which === 'b' ? 6 : 5;
  var twd = which === 'b' ? 16 : 20;
  var deposit = which === 'b' ? 4 : 10;
  var revs = {};
  revs[orderId] = spec.orderRevision;
  var started = new Date().getTime();
  var out;
  try {
    out = heinaOrderLevelSave_(spec.globalRevision, revs, { g_ol: spec.groupRevision }, [
      { op: 'upsertOrder', groupId: 'g_ol', order: { id: orderId, customerName: name, deposit: deposit, domesticShip: 0, intlShip: 0, paymentStatus: '未付款', paymentInfo: '', items: [{ name: item, qty: qty, jpy: 10, twd: twd }] } }
    ], 'op_ol_pair_' + which + '_' + started);
    out.ok = true;
  } catch (err) {
    out = { ok: false, message: err && err.message ? String(err.message) : String(err) };
  }
  var log = SpreadsheetApp.getActive().getSheetByName('並行結果');
  if (!log) {
    log = SpreadsheetApp.getActive().insertSheet('並行結果');
    log.appendRow(['標籤', '開始', '結束', '結果']);
  }
  log.appendRow(['level-' + which, started, new Date().getTime(), JSON.stringify(out)]);
  return out;
}

function heinaRunOrderLevelTest() {
  heinaBindTestGuard();
  if (SpreadsheetApp.getActive().getId() !== HEINA_TEST_SHEET_ID_) throw new Error('測試中止：寫入目標不是測試試算表');
  var results = [];
  function check(name, ok, detail) {
    results.push({ name: name, ok: !!ok, detail: String(detail == null ? '' : detail) });
    if (!ok) throw new Error(name + ' — ' + detail);
  }
  try {
    var rev = gb_currentRevision_();
    var seeded = gb_saveMut_(rev, [
      { op: 'upsertOrder', groupId: 'g_ol', group: gb_groupSeed_('g_ol', '版本團'), order: { id: 'ord_ol_a', customerName: '版本客人A', deposit: 10, domesticShip: 0, intlShip: 0, paymentStatus: '未付款', paymentInfo: '', items: [{ name: '版本商品A', qty: 1, jpy: 10, twd: 20 }] } },
      { op: 'upsertOrder', groupId: 'g_ol', order: { id: 'ord_ol_b', customerName: '版本客人B', deposit: 4, domesticShip: 0, intlShip: 0, paymentStatus: '未付款', paymentInfo: '', items: [{ name: '版本商品B', qty: 1, jpy: 8, twd: 16 }] } }
    ], 'op_ol_seed');
    var all = gb_fetchAllData_();
    var a = heinaFindOrder_(all, 'ord_ol_a');
    var b = heinaFindOrder_(all, 'ord_ol_b');
    check('訂單版本已建立', a && b && Number(a.order.orderRevision) >= 1 && Number(b.order.orderRevision) >= 1, (a ? a.order.orderRevision : '') + '/' + (b ? b.order.orderRevision : ''));
    var staleGlobal = rev;
    var savedA = heinaOrderLevelSave_(staleGlobal, { ord_ol_a: a.order.orderRevision }, { g_ol: a.group.groupRevision }, [
      { op: 'upsertOrder', groupId: 'g_ol', order: { id: 'ord_ol_a', customerName: '版本客人A', deposit: 10, domesticShip: 0, intlShip: 0, paymentStatus: '未付款', paymentInfo: '', items: [{ name: '版本商品A', qty: 3, jpy: 10, twd: 20 }] } }
    ], 'op_ol_a');
    check('其他訂單已更新時仍可儲存這一筆', savedA && savedA.dataRevision !== staleGlobal, savedA.dataRevision);
    var beforeB = heinaRowFingerprint_('ord_ol_b');
    var savedB = heinaOrderLevelSave_(staleGlobal, { ord_ol_b: b.order.orderRevision }, { g_ol: b.group.groupRevision }, [
      { op: 'upsertOrder', groupId: 'g_ol', order: { id: 'ord_ol_b', customerName: '版本客人B', deposit: 4, domesticShip: 0, intlShip: 0, paymentStatus: '未付款', paymentInfo: '', items: [{ name: '版本商品B', qty: 2, jpy: 8, twd: 16 }] } }
    ], 'op_ol_b');
    check('不同訂單先後儲存都成功', savedB && savedB.writes && savedB.writes[0].orderId === 'ord_ol_b' && savedB.writes[0].rows === 1, savedB.dataRevision);
    var bSaved = heinaRowFingerprint_('ord_ol_b');
    var blocked = false;
    try {
      heinaOrderLevelSave_(savedB.dataRevision, { ord_ol_a: a.order.orderRevision }, { g_ol: a.group.groupRevision }, [
        { op: 'upsertOrder', groupId: 'g_ol', order: { id: 'ord_ol_a', customerName: '版本客人A', deposit: 99, domesticShip: 0, intlShip: 0, paymentStatus: '未付款', paymentInfo: '', items: [{ name: '版本商品A', qty: 9, jpy: 10, twd: 20 }] } }
      ], 'op_ol_a_stale');
    } catch (errA) { blocked = String(errA.message).indexOf('這筆訂單') >= 0; }
    var afterA = heinaFindOrder_(gb_fetchAllData_(), 'ord_ol_a');
    check('同一筆訂單的舊版本不能覆蓋', blocked && afterA.order.items[0].qty === 3 && afterA.order.deposit === 10, '數量 ' + afterA.order.items[0].qty);
    check('先存的另一筆訂單內容保留', heinaRowFingerprint_('ord_ol_b') === bSaved, 'B 未變');
    var patched = heinaOrderLevelSave_(staleGlobal, {}, { g_ol: a.group.groupRevision }, [
      { op: 'patchGroup', groupId: 'g_ol', fields: { name: '版本團已改', status: '購買' } }
    ], 'op_ol_patch');
    check('共同欄位在訂單各自更新後仍可寫入', patched.writes && patched.writes[0].mode === 'groupFields', patched.writes[0].mode);
    var patchBlocked = false;
    try {
      heinaOrderLevelSave_(patched.dataRevision, {}, { g_ol: a.group.groupRevision }, [
        { op: 'patchGroup', groupId: 'g_ol', fields: { name: '舊團名', status: '已登記' } }
      ], 'op_ol_patch_stale');
    } catch (errG) { patchBlocked = String(errG.message).indexOf('共同欄位') >= 0; }
    var named = heinaRowFingerprint_('ord_ol_a', [GB_COL.GROUP_NAME]);
    check('舊的共同欄位版本不能覆蓋新團名', patchBlocked && named.indexOf('版本團已改') >= 0 && heinaRowFingerprint_('ord_ol_b', [GB_COL.GROUP_NAME]).indexOf('版本團已改') >= 0, named);
    check('商品列沒有被共同欄位更新改掉', afterA.order.items[0].qty === 3 && heinaFindOrder_(gb_fetchAllData_(), 'ord_ol_b').order.items[0].qty === 2, 'A3 B2');
  } catch (err) {
    results.push({ name: '測試中止', ok: false, detail: err && err.message ? String(err.message) : String(err) });
  }
  var sheet = SpreadsheetApp.getActive().getSheetByName('訂單版本結果');
  if (!sheet) sheet = SpreadsheetApp.getActive().insertSheet('訂單版本結果');
  sheet.clear();
  var lines = [['項目', '通過', '明細', '試算表']];
  var n;
  for (n = 0; n < results.length; n++) lines.push([results[n].name, results[n].ok ? '通過' : '失敗', results[n].detail, SpreadsheetApp.getActive().getId()]);
  sheet.getRange(1, 1, lines.length, 4).setValues(lines);
  return { spreadsheetId: SpreadsheetApp.getActive().getId(), results: results };
}

function heinaMeasurePerformance_() {
  heinaBindTestGuard();
  var rev = gb_currentRevision_();
  var seeded = gb_saveMut_(rev, [
    { op: 'upsertOrder', groupId: 'g_perf', group: gb_groupSeed_('g_perf', '效能團'), order: { id: 'ord_perf_1', customerName: '效能客人1', deposit: 10, domesticShip: 0, intlShip: 0, paymentStatus: '未付款', paymentInfo: '', items: [{ name: '效能商品', qty: 1, jpy: 10, twd: 20 }] } },
    { op: 'upsertOrder', groupId: 'g_perf', order: { id: 'ord_perf_2', customerName: '效能客人2', deposit: 4, domesticShip: 0, intlShip: 0, paymentStatus: '未付款', paymentInfo: '', items: [{ name: '效能商品2', qty: 2, jpy: 8, twd: 16 }] } }
  ], 'op_perf_seed');
  var readTimes = [];
  var i;
  for (i = 0; i < 3; i++) {
    var r0 = new Date().getTime();
    gb_fetchAllData_();
    readTimes.push(new Date().getTime() - r0);
  }
  var all = gb_fetchAllData_();
  var current = heinaFindOrder_(all, 'ord_perf_1');
  var o0 = new Date().getTime();
  var one = heinaOrderLevelSave_(all.dataRevision, { ord_perf_1: current.order.orderRevision }, { g_perf: current.group.groupRevision }, [
    { op: 'upsertOrder', groupId: 'g_perf', order: { id: 'ord_perf_1', customerName: '效能客人1', deposit: 10, domesticShip: 0, intlShip: 0, paymentStatus: '未付款', paymentInfo: '', items: [{ name: '效能商品', qty: 2, jpy: 10, twd: 20 }] } }
  ], 'op_perf_order');
  var orderLevelMs = new Date().getTime() - o0;
  all = gb_fetchAllData_();
  var f0 = new Date().getTime();
  var full = gb_performSave_({
    groups: all.groups,
    dataRevision: all.dataRevision,
    exchangeRate: all.exchangeRate,
    portalConfig: all.portalConfig,
    paymentReports: all.paymentReports,
    consolidationShipments: all.consolidationShipments,
    skipUnchangedImages: true
  });
  var fullMs = new Date().getTime() - f0;
  return {
    seededRevision: seeded.dataRevision,
    readTimes: readTimes,
    orderLevelMs: orderLevelMs,
    orderLevelWrites: one.writes,
    fullMs: fullMs,
    fullRevision: full.dataRevision,
    orderCount: (all.groups || []).reduce(function (n, g) { return n + (g.orders || []).length; }, 0),
    groupCount: (all.groups || []).length
  };
}

function heinaRunAcceptance_() {
  heinaBindTestGuard();
  var suites = [];
  var t0 = new Date().getTime();
  var safety = heinaRunSafetySelfTest();
  suites.push({ name: '安全與付款', ms: new Date().getTime() - t0, results: safety.results, spreadsheetId: safety.spreadsheetId });
  t0 = new Date().getTime();
  var span = heinaRunOrderSpanTest();
  suites.push({ name: '局部更新', ms: new Date().getTime() - t0, results: span.results, spreadsheetId: span.spreadsheetId });
  t0 = new Date().getTime();
  var level = heinaRunOrderLevelTest();
  suites.push({ name: '訂單版本', ms: new Date().getTime() - t0, results: level.results, spreadsheetId: level.spreadsheetId });
  t0 = new Date().getTime();
  var perf = heinaMeasurePerformance_();
  suites.push({ name: '效能', ms: new Date().getTime() - t0, results: [{ name: '效能數據', ok: perf.orderLevelMs > 0 && perf.fullMs > 0, detail: JSON.stringify(perf) }] });
  var failed = 0;
  var i, j;
  for (i = 0; i < suites.length; i++) {
    for (j = 0; j < suites[i].results.length; j++) if (!suites[i].results[j].ok) failed++;
  }
  var out = { spreadsheetId: SpreadsheetApp.getActive().getId(), at: new Date().getTime(), failed: failed, suites: suites };
  var sheet = SpreadsheetApp.getActive().getSheetByName('驗收結果');
  if (!sheet) sheet = SpreadsheetApp.getActive().insertSheet('驗收結果');
  sheet.clear();
  var lines = [['套件', '項目', '通過', '明細', '毫秒']];
  for (i = 0; i < suites.length; i++) {
    for (j = 0; j < suites[i].results.length; j++) {
      lines.push([suites[i].name, suites[i].results[j].name, suites[i].results[j].ok ? '通過' : '失敗', suites[i].results[j].detail, suites[i].ms]);
    }
  }
  sheet.getRange(1, 1, lines.length, 5).setValues(lines);
  return out;
}

function heinaParallelSpec() { heinaBindTestGuard(); var all = gb_fetchAllData_(); var a = heinaFindOrder_(all, 'ord_par_1'); var b = heinaFindOrder_(all, 'ord_par_2'); var g = a ? a.group : null; return { globalRevision: gb_currentRevision_(), orderRevisions: { ord_par_1: a ? String(a.order.orderRevision || '0') : '0', ord_par_2: b ? String(b.order.orderRevision || '0') : '0' }, groupRevision: g ? String(g.groupRevision || '0') : '0' }; }


function heinaSeedUi_() { heinaBindTestGuard(); PropertiesService.getScriptProperties().deleteProperty('HEINA_FAIL_STEP'); var rev = gb_currentRevision_(); var out = gb_saveMut_(rev, [ { op: 'upsertOrder', groupId: 'g_ui_a', group: gb_groupSeed_('g_ui_a', 'UI測試團A'), order: { id: 'ord_ui_a1', customerName: 'UI客人A1', deposit: 100, domesticShip: 0, intlShip: 0, paymentStatus: '已付訂金', paymentInfo: '11/20 測試 #11111', items: [{ name: 'UI商品A', qty: 1, jpy: 1000, twd: 500 }] } }, { op: 'upsertOrder', groupId: 'g_ui_a', order: { id: 'ord_ui_a2', customerName: 'UI客人A2', deposit: 0, domesticShip: 0, intlShip: 0, paymentStatus: '未付款', paymentInfo: '', items: [{ name: 'UI商品B', qty: 2, jpy: 500, twd: 120 }] } }, { op: 'upsertOrder', groupId: 'g_ui_b', group: gb_groupSeed_('g_ui_b', 'UI測試團B'), order: { id: 'ord_ui_b1', customerName: 'UI客人B1', deposit: 50, domesticShip: 30, intlShip: 20, paymentStatus: '已付訂金', paymentInfo: '11/19 測試 #22222', items: [{ name: 'UI商品C', qty: 1, jpy: 800, twd: 300 }] } }, { op: 'patchGroup', groupId: 'g_ui_a', fields: { name: 'UI測試團A' } }, { op: 'patchGroup', groupId: 'g_ui_b', fields: { name: 'UI測試團B' } } ], 'op_ui_seed'); var all = gb_fetchAllData_(); gb_writePaymentReports_(SpreadsheetApp.getActive().getSheetByName(GB_SHEET_SETTINGS), [{ id: 'pr_ui_1', customerName: 'UI客人A1', remittanceDate: '2026-11-20', lastFive: '11111', totalAmount: 100, reportedTotalAmount: 100, orderIds: ['ord_ui_a1'], status: 'pending', submittedAt: new Date().getTime(), lines: [{ orderId: 'ord_ui_a1', groupId: 'g_ui_a', groupName: 'UI測試團A', lookupCode: 'ord_ui_a1', deposit: 100, expectedDeposit: 100 }] }]); var settingsSheet = SpreadsheetApp.getActive().getSheetByName(GB_SHEET_SETTINGS); var lookupList = gb_readPortalLookupCustomers_(gb_loadSettingsMap_(settingsSheet).map); lookupList = gb_upsertPortalLookupPin_(lookupList, 'UI客人A2', '1234'); lookupList = gb_upsertPortalLookupPin_(lookupList, 'UI客人A1', '1234'); gb_writePortalLookupCustomers_(settingsSheet, lookupList); return { ok: true, revision: out.dataRevision, groups: all.groups.length }; }


function heinaSeedConcurrency_() {
  heinaBindTestGuard();
  var rev = gb_currentRevision_();
  var orders = [];
  var names = ['併發客人A', '併發客人B', '併發客人C', '併發客人D', '併發客人E', '併發客人F', '併發客人G', '併發客人H', '併發客人I'];
  var ops = [];
  for (var i = 0; i < names.length; i++) {
    var oid = 'ord_cc_' + (i + 1);
    orders.push({ id: oid, customerName: names[i] });
    ops.push({
      op: 'upsertOrder',
      groupId: i === 0 ? 'g_cc' : 'g_cc',
      group: i === 0 ? gb_groupSeed_('g_cc', '付款併發測試團') : undefined,
      order: {
        id: oid,
        customerName: names[i],
        deposit: 0,
        domesticShip: 0,
        intlShip: 0,
        paymentStatus: '未付款',
        paymentInfo: '',
        items: [{ name: '併發商品', qty: 1, jpy: 100, twd: 50 }]
      }
    });
  }
  var saved = gb_saveMut_(rev, ops, 'op_cc_seed');
  var all = gb_fetchAllData_();
  var cleaned = (all.paymentReports || []).filter(function (r) {
    var ids = r.orderIds || [];
    for (var k = 0; k < ids.length; k++) if (String(ids[k]).indexOf('ord_cc_') === 0) return false;
    return true;
  });
  gb_writePaymentReports_(SpreadsheetApp.getActive().getSheetByName(GB_SHEET_SETTINGS), cleaned);
  return { ok: true, revision: saved.dataRevision, orders: orders };
}

function heinaConcurrencyReport_() {
  heinaBindTestGuard();
  var all = gb_fetchAllData_();
  var out = [];
  for (var i = 0; i < (all.paymentReports || []).length; i++) {
    var r = all.paymentReports[i];
    if (String(r.clientRequestId || '').indexOf('cc_') === 0) {
      out.push({ id: r.id, clientRequestId: r.clientRequestId, orderIds: r.orderIds, status: r.status, totalAmount: r.totalAmount, journalEntryId: r.journalEntryId || '' });
    }
  }
  var orders = [];
  for (var g = 0; g < all.groups.length; g++) {
    var os = all.groups[g].orders || [];
    for (var j = 0; j < os.length; j++) {
      if (String(os[j].id).indexOf('ord_cc_') === 0) {
        orders.push({ id: os[j].id, customerName: os[j].customerName, deposit: os[j].deposit, paymentStatus: os[j].paymentStatus });
      }
    }
  }
  return { dataRevision: all.dataRevision, reports: out, orders: orders, journal: all.bankJournal || [] };
}
