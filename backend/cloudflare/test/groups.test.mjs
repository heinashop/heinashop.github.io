// 團務資料讀寫的回歸測試。每一則對應一個曾經讓團務在管理端消失、被還原或被刪掉的情境。
// 跑的是 gas/*.gs 產生的 business.mjs，所以 Apps Script 與 Cloudflare 兩邊的行為一起被驗證。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createBusiness } from '../src/business.mjs';
import { Workbook, createServices } from '../src/sheets-model.mjs';

const env = { HEINA_SPREADSHEET_ID: 'test-sheet', HEINA_ADMIN_PASSWORD: 'synthetic-admin-test', HEINA_LOOKUP_PIN: '8642', HEINA_BANK_PASSWORD: 'synthetic-bank-test', HEINA_WRITES_ENABLED: 'true' };

function fixture() {
  const book = new Workbook('test-sheet');
  const state = { props: {}, cache: {} };
  const call = (module, action, payload, token) => createBusiness(createServices(book, state, env)).dispatch({ module, action, payload, adminToken: token });
  const login = call('auth', 'login', { password: env.HEINA_ADMIN_PASSWORD });
  const admin = (action, payload) => call('groupbuy', action, payload, login.token);
  const all = () => admin('getAppData', { groupScope: 'all' });
  /** 新版前端的讀法：進行中的團完整回傳，已結束的團只回標頭。 */
  const adminView = () => admin('getAppData', { groupScope: 'active', endedHeaders: true });
  const publicGroups = () => call('groupbuy', 'listPublicGroups').groups;
  const find = (data, id) => data.groups.find((g) => g.id === id);
  /** 以目前試算表上的版本送出局部更新。 */
  const mutate = (mutations, extra = {}) => {
    const data = all();
    const orderRevisions = {};
    const groupRevisions = {};
    for (const g of data.groups) {
      groupRevisions[g.id] = g.groupRevision;
      for (const o of g.orders) orderRevisions[o.id] = o.orderRevision;
    }
    for (const m of mutations) {
      if (m.op === 'upsertOrder' && orderRevisions[m.order.id] == null) orderRevisions[m.order.id] = '0';
    }
    return admin('saveAppData', { dataRevision: data.dataRevision, mutations, orderRevisions, groupRevisions, ...extra });
  };
  const seed = (groups) => admin('saveAppData', { dataRevision: all().dataRevision, mutations: groups.map((g) => ({ op: 'createGroup', group: g })), orderRevisions: {}, groupRevisions: {} });
  const orderSheet = () => book.getSheetByName('訂單明細');
  return { book, call, admin, all, adminView, publicGroups, find, mutate, seed, orderSheet };
}

function order(id, name, twd = 120, extra = {}) {
  return { id, customerName: name, items: [{ name: '商品', qty: 1, jpy: 100, twd }], totalTwd: twd, deposit: 0, domesticShip: 0, intlShip: 0, balance: twd, paymentStatus: '未付款', paymentInfo: '', ...extra };
}

function group(id, name, status = '已登記', orders = [], extra = {}) {
  return { id, name, status, closingDate: '2026-12-25', saleEndDate: '2026-12-25', officialShipDate: '2027/03', purchaseDate: '', creditCard: '', jpyAmount: 0, purchaseCosts: [], orderId: '', logisticsId: '', purchaseLink: '', description: name + ' 說明', imageUrls: [], coverImageUrl: '', remarks: '', channel: '通販', opsActive: true, portalListed: true, orders, ...extra };
}

const ids = (list) => list.map((g) => g.id).sort();

test('已結束的團：管理端仍看得到（只回標頭），不再只有顧客看得到', () => {
  const f = fixture();
  f.seed([group('gA', '進行團', '已登記', [order('o1', '甲')]), group('gB', '已結束的團', '已結束', [order('o2', '乙'), order('o3', '丙')], { imageUrls: ['data:image/png;base64,AAAA'], coverImageUrl: 'data:image/png;base64,AAAA' })]);
  const view = f.adminView();
  assert.deepEqual(ids(view.groups), ['gA', 'gB']);
  assert.equal(view.endedGroupCount, 1);
  assert.equal(view.apiLevel, 2);
  const ended = f.find(view, 'gB');
  assert.equal(ended.ordersOmitted, true);
  assert.equal(ended.orderCount, 2);
  assert.deepEqual(ended.orders, []);
  assert.deepEqual(ended.imageUrls, []);
  assert.equal(ended.status, '已結束');
  assert.equal(f.find(view, 'gA').orders.length, 1);
  assert.equal(f.find(view, 'gA').ordersOmitted, undefined);
  // 需要客訂時再讀整團。
  const slice = f.admin('fetchSlice', { groupIds: ['gB'] });
  assert.equal(slice.groups[0].ordersComplete, true);
  assert.equal(slice.groups[0].orders.length, 2);
  assert.equal(slice.groups[0].imageUrls.length, 1);
  assert.deepEqual(ids(f.admin('getAppData', { groupScope: 'ended' }).groups), ['gB']);
  // 舊版前端沒有要求標頭時，維持原本的回傳方式。
  assert.deepEqual(ids(f.admin('getAppData', { groupScope: 'active' }).groups), ['gA']);
  assert.deepEqual(ids(f.publicGroups()), ['gA', 'gB']);
});

test('只有一列被標成已結束：整團不會從管理端消失', () => {
  const f = fixture();
  f.seed([group('gA', '兩筆客訂的團', '已登記', [order('o1', '甲'), order('o2', '乙')])]);
  f.orderSheet().getRange(3, 16).setValue('已結束'); // 第二筆客訂那一列的 __GroupStatus
  const legacyActive = f.admin('getAppData', { groupScope: 'active' });
  assert.deepEqual(ids(legacyActive.groups), ['gA']);
  assert.equal(f.find(legacyActive, 'gA').orders.length, 2);
  assert.equal(f.adminView().endedGroupCount, 0);
  assert.equal(f.publicGroups()[0].status, '已登記');
  // 下一次改團的欄位時，每一列的狀態會被拉齊。
  f.mutate([{ op: 'patchGroup', groupId: 'gA', fields: { name: '兩筆客訂的團（改名）' } }]);
  const statuses = f.orderSheet().getDataRange().getValues().slice(1).map((r) => r[15]);
  assert.deepEqual(statuses, ['已登記', '已登記']);
});

test('刪掉團裡最後一筆客訂，團還在', () => {
  const f = fixture();
  f.seed([group('gA', '只有一單的團', '已登記', [order('o1', '甲')])]);
  f.mutate([{ op: 'deleteOrder', orderId: 'o1' }]);
  const data = f.all();
  assert.deepEqual(ids(data.groups), ['gA']);
  assert.deepEqual(data.groups[0].orders, []);
  assert.deepEqual(ids(f.publicGroups()), ['gA']);
  // 再加回客訂時，暫時佔位的那一列會被拿掉，不會留下重複的列。
  f.mutate([{ op: 'upsertOrder', groupId: 'gA', order: order('o2', '乙') }]);
  assert.equal(f.orderSheet().getLastRow(), 2);
  assert.equal(f.all().groups[0].orders.length, 1);
});

test('把團裡唯一的客訂移到別團，原本的團還在，客訂也沒有不見', () => {
  for (const sourceFirst of [true, false]) {
    const f = fixture();
    const groups = [group('gA', '來源團', '已登記', [order('o1', '甲')]), group('gB', '目的團', '已登記', [order('o2', '乙')])];
    f.seed(sourceFirst ? groups : groups.reverse());
    const moved = f.find(f.all(), 'gA').orders[0];
    // 舊版前端把移團送成「刪除＋新增」，兩種順序都要是移動，不能變成刪除。
    const mutations = [{ op: 'deleteOrder', orderId: 'o1' }, { op: 'upsertOrder', groupId: 'gB', order: moved }];
    f.mutate(sourceFirst ? mutations : mutations.reverse());
    const data = f.all();
    assert.deepEqual(ids(data.groups), ['gA', 'gB']);
    assert.deepEqual(f.find(data, 'gA').orders, []);
    assert.deepEqual(f.find(data, 'gB').orders.map((o) => o.id).sort(), ['o1', 'o2']);
  }
});

test('另一個分頁用舊清單整份儲存：別的分頁剛開的團不會被刪掉', () => {
  const f = fixture();
  f.seed([group('gA', '舊團A', '已登記', [order('o1', '甲')]), group('gP', '開團預告P', '已登記', [], { opsActive: false })]);
  const tabA = f.admin('getAppData', { groupScope: 'active' });
  f.mutate([{ op: 'patchGroup', groupId: 'gP', fields: { opsActive: true } }]); // 分頁 B：成團
  f.mutate([{ op: 'createGroup', group: group('gN', '新開的團N', '已登記', [order('o9', '丙')]) }]); // 分頁 B：新開團
  // 分頁 A（舊版前端）整份送出它手上的舊清單，並帶著它聽到的最新版本號。
  const stale = tabA.groups.filter((g) => g.id !== 'gP').map((g) => (g.id === 'gA' ? { ...g, remarks: '改備註' } : g));
  f.admin('saveAppData', { dataRevision: f.all().dataRevision, groups: stale, removedGroupIds: [] });
  const data = f.all();
  assert.deepEqual(ids(data.groups), ['gA', 'gN', 'gP']);
  assert.equal(f.find(data, 'gN').orders.length, 1);
  assert.equal(f.find(data, 'gP').opsActive, true);
  assert.equal(f.find(data, 'gA').remarks, '改備註');
});

test('整份儲存只在明確指定時才刪團', () => {
  const f = fixture();
  f.seed([group('gA', '團A'), group('gB', '團B'), group('gE', '已結束團', '已結束', [order('o1', '甲')])]);
  const rev = () => f.all().dataRevision;
  f.admin('saveAppData', { dataRevision: rev(), groups: [] });
  assert.deepEqual(ids(f.all().groups), ['gA', 'gB', 'gE']);
  f.admin('saveAppData', { dataRevision: rev(), groups: [], removedGroupIds: ['gB', 'gE'] });
  assert.deepEqual(ids(f.all().groups), ['gA']);
});

test('舊分頁改團的欄位：別的畫面已經改過同一團時被擋下，不會把成團狀態改回去', () => {
  const f = fixture();
  f.seed([group('gP', '開團預告P', '已登記', [], { opsActive: false })]);
  const stale = f.adminView();
  f.mutate([{ op: 'patchGroup', groupId: 'gP', fields: { opsActive: true } }]);
  assert.throws(
    () => f.admin('saveAppData', { dataRevision: stale.dataRevision, mutations: [{ op: 'patchGroup', groupId: 'gP', fields: { remarks: '舊分頁的備註' } }], orderRevisions: {}, groupRevisions: { gP: f.find(stale, 'gP').groupRevision } }),
    /另一個畫面更新/,
  );
  assert.equal(f.find(f.all(), 'gP').opsActive, true);
});

test('還沒重新整理的舊版畫面整份儲存：新版畫面改過的團不會被改回去', () => {
  const f = fixture();
  f.seed([group('gP', '開團預告P', '已登記', [], { opsActive: false }), group('gA', '團A')]);
  const stale = f.all();
  f.mutate([{ op: 'patchGroup', groupId: 'gP', fields: { opsActive: true } }]); // 新版畫面：成團
  const payload = { dataRevision: f.all().dataRevision, groups: stale.groups.map((g) => (g.id === 'gA' ? { ...g, remarks: '舊畫面的修改' } : g)) };
  assert.throws(() => f.admin('saveAppData', payload), /開團預告P.*另一個畫面更新/);
  assert.equal(f.find(f.all(), 'gP').opsActive, true);
  assert.equal(f.find(f.all(), 'gA').remarks, '');
});

test('整份儲存帶著舊的客訂（付款已在別處確認）會被退回', () => {
  const f = fixture();
  f.seed([group('gA', '團A', '已登記', [order('o1', '甲')])]);
  const stale = f.all();
  const paid = { ...f.find(stale, 'gA').orders[0], paymentStatus: '已付訂金', deposit: 40, paymentInfo: '12/20 #12345' };
  f.mutate([{ op: 'upsertOrder', groupId: 'gA', order: paid }]);
  assert.throws(() => f.admin('saveAppData', { dataRevision: f.all().dataRevision, groups: stale.groups }), /另一個畫面更新/);
  assert.equal(f.find(f.all(), 'gA').orders[0].paymentStatus, '已付訂金');
});

test('客人剛送出的付款回報不會被管理員的儲存蓋掉', () => {
  const f = fixture();
  f.seed([group('gA', '團A', '已登記', [order('o1', '甲'), order('o2', '乙')])]);
  const snapshot = f.all();
  const sent = f.call('groupbuy', 'submitPaymentReport', { customerName: '甲', lookupPin: '8642', remittanceDate: '2026-12-20', lastFive: '12345', totalAmount: 120, orderIds: ['o1'], clientRequestId: 'r1' });
  assert.equal(sent.ok, true);
  // 舊版前端：整份回報清單（不含剛送出的那筆）。
  f.admin('saveAppData', { dataRevision: f.all().dataRevision, mutations: [], orderRevisions: {}, groupRevisions: {}, paymentReports: snapshot.paymentReports });
  assert.equal(f.all().paymentReports.length, 1);
  // 新版前端：只送要移除的編號。
  const other = f.call('groupbuy', 'submitPaymentReport', { customerName: '乙', lookupPin: '8642', remittanceDate: '2026-12-21', lastFive: '54321', totalAmount: 120, orderIds: ['o2'], clientRequestId: 'r2' });
  f.mutate([], { paymentReportOps: { remove: [sent.reportId] } });
  assert.deepEqual(f.all().paymentReports.map((r) => r.id), [other.reportId]);
});

test('局部更新可以建團、改任何團欄位、刪團，並留下變更紀錄', () => {
  const f = fixture();
  f.seed([group('gA', '團A', '已登記', [order('o1', '甲')])]);
  const created = f.mutate([{ op: 'createGroup', group: group('gN', '新團', '已登記', [order('o5', '戊')], { opsActive: false, privateNote: '內部備註' }) }]);
  assert.equal(created.groupRevisions.gN, '1');
  assert.equal(created.orderRevisions.o5, '1');
  let n = f.find(f.all(), 'gN');
  assert.equal(n.opsActive, false);
  assert.equal(n.privateNote, '內部備註');
  assert.equal(n.orders.length, 1);
  assert.throws(() => f.mutate([{ op: 'createGroup', group: group('gN', '重複') }]), /已經存在/);

  f.mutate([{ op: 'patchGroup', groupId: 'gN', fields: { opsActive: true, status: '已下單', description: '新說明', creditCard: '玉山 #1234', purchaseCosts: [{ id: 'c1', jpyTotal: 5000 }], imageUrls: ['https://example.invalid/a.png', 'https://example.invalid/b.png'], stockAlert: true, stockAlertNote: '缺 A 款' } }]);
  n = f.find(f.all(), 'gN');
  assert.equal(n.opsActive, true);
  assert.equal(n.status, '已下單');
  assert.equal(n.description, '新說明');
  assert.equal(n.creditCard, '玉山 #1234');
  assert.equal(n.purchaseCosts[0].jpyTotal, 5000);
  assert.deepEqual(n.imageUrls, ['https://example.invalid/a.png', 'https://example.invalid/b.png']);
  assert.equal(n.coverImageUrl, 'https://example.invalid/a.png');
  assert.equal(n.stockAlert, true);
  assert.equal(n.privateNote, '內部備註');
  assert.equal(n.orders[0].customerName, '戊');
  assert.throws(() => f.mutate([{ op: 'patchGroup', groupId: 'gN', fields: { unknownField: 1 } }]), /不支援/);

  const before = f.all();
  f.mutate([{ op: 'deleteGroup', groupId: 'gN' }]);
  assert.deepEqual(ids(f.all().groups), ['gA']);
  // 舊分頁想把客訂存回已經被刪掉的團，或改已刪除的客訂，都會被擋下。
  assert.throws(() => f.mutate([{ op: 'upsertOrder', groupId: 'gN', order: order('o6', '己') }]), /已不存在/);
  assert.throws(
    () => f.admin('saveAppData', { dataRevision: before.dataRevision, mutations: [{ op: 'upsertOrder', groupId: 'gA', order: f.find(before, 'gN').orders[0] }], orderRevisions: { o5: f.find(before, 'gN').orders[0].orderRevision }, groupRevisions: {} }),
    /另一個畫面更新/,
  );

  const peek = f.admin('peekRevision');
  assert.equal(peek.apiLevel, 2);
  const last = peek.changes[peek.changes.length - 1];
  assert.deepEqual(last.removedGroupIds, ['gN']);
  const slice = f.admin('fetchSlice', { groupIds: ['gN', 'gA'], orderIds: ['o5'] });
  assert.deepEqual(slice.missingGroupIds, ['gN']);
  assert.deepEqual(slice.missingOrderIds, ['o5']);
  assert.deepEqual(ids(slice.groups), ['gA']);
});

test('整份儲存也會留下變更紀錄，其他畫面才知道要更新哪些團', () => {
  const f = fixture();
  f.admin('saveAppData', { dataRevision: f.all().dataRevision, groups: [group('gA', '團A'), group('gB', '團B')] });
  const peek = f.admin('peekRevision');
  const last = peek.changes[peek.changes.length - 1];
  assert.equal(last.rev, peek.dataRevision);
  assert.deepEqual([...last.groupIds].sort(), ['gA', 'gB']);
});

test('只寫回有變動的那一段，其他團的列不重寫', () => {
  const f = fixture();
  f.seed([group('gA', '團A', '已登記', [order('o1', '甲'), order('o2', '乙')]), group('gB', '團B', '已登記', [order('o3', '丙')])]);
  f.book.requests.length = 0;
  f.mutate([{ op: 'upsertOrder', groupId: 'gA', order: { ...f.find(f.all(), 'gA').orders[1], deposit: 50 } }]);
  const orderSheetId = f.orderSheet().id;
  const writes = f.book.requests.filter((r) => r.updateCells && r.updateCells.range.sheetId === orderSheetId);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].updateCells.range.startRowIndex, 2); // 第 3 列：o2
  assert.equal(writes[0].updateCells.range.endRowIndex, 3);
  assert.equal(f.find(f.all(), 'gA').orders[1].deposit, 50);
  assert.equal(f.find(f.all(), 'gB').orders.length, 1);
});

test('刪掉中間的客訂：後面的列往上補，不留重複或空洞', () => {
  const f = fixture();
  f.seed([group('gA', '團A', '已登記', [order('o1', '甲'), order('o2', '乙')]), group('gB', '團B', '已登記', [order('o3', '丙')])]);
  f.mutate([{ op: 'deleteOrder', orderId: 'o1' }]);
  const rows = f.orderSheet().getDataRange().getValues().slice(1).filter((r) => r.some((v) => v !== ''));
  assert.deepEqual(rows.map((r) => r[23]), ['o2', 'o3']);
  assert.equal(f.orderSheet().getLastRow(), 3);
});

test('超過單一儲存格上限的清單會分段存，讀回來內容一樣', () => {
  const f = fixture();
  f.seed([group('gA', '團A', '已登記', [order('o1', '甲')])]);
  const shipments = Array.from({ length: 220 }, (_, i) => ({ id: 'cs_' + i, status: 'consolidating', note: '=公式開頭的文字也要原樣保留 ' + 'x'.repeat(380), parcels: [] }));
  f.mutate([], { consolidationShipmentOps: { upsert: shipments } });
  const stored = f.all().consolidationShipments;
  assert.equal(stored.length, 220);
  assert.deepEqual(stored.find((s) => s.id === 'cs_7'), shipments[7]);
  const settings = Object.fromEntries(f.book.getSheetByName('系統設定').getDataRange().getValues().map((r) => [r[0], r[1]]));
  assert.ok(Number(settings.consolidationShipmentsJson__parts) >= 2);
  assert.ok(String(settings.consolidationShipmentsJson).length <= 40000);
  assert.equal(String(settings.consolidationShipmentsJson__1).charAt(0), '~');
  // 變短之後，多出來的分段會清空。
  f.mutate([], { consolidationShipmentOps: { remove: shipments.slice(1).map((s) => s.id) } });
  assert.equal(f.all().consolidationShipments.length, 1);
  const after = Object.fromEntries(f.book.getSheetByName('系統設定').getDataRange().getValues().map((r) => [r[0], r[1]]));
  assert.equal(after.consolidationShipmentsJson__parts, '');
  assert.equal(after.consolidationShipmentsJson__1, '');
});

test('新版前端只送有改的設定，不會連帶把顧客頁文字改回舊版', () => {
  const f = fixture();
  f.seed([group('gA', '團A')]);
  f.mutate([], { settingsPatch: { portalConfig: { title: '新標題', intro: '', websiteUrl: '', groupUrl: '', extraNote: '', homeOpenGroupIds: ['gA'] } } });
  assert.equal(f.all().portalConfig.title, '新標題');
  // 舊版前端在局部更新裡夾帶的 portalConfig 一樣不會被寫入。
  f.mutate([{ op: 'patchGroup', groupId: 'gA', fields: { name: '團A2' } }], { portalConfig: { title: '舊標題', intro: '', websiteUrl: '', groupUrl: '', extraNote: '' } });
  const data = f.all();
  assert.equal(data.portalConfig.title, '新標題');
  assert.deepEqual(data.portalConfig.homeOpenGroupIds, ['gA']);
  assert.equal(data.groups[0].name, '團A2');
});

test('資料包合併匯入：多品項客訂每一列都保留，版本往前並通知其他畫面整份重讀', () => {
  const f = fixture();
  const twoItems = order('o1', '甲', 120, { items: [{ name: '商品1', qty: 1, jpy: 100, twd: 50 }, { name: '商品2', qty: 2, jpy: 200, twd: 35 }], totalTwd: 120 });
  f.seed([group('gA', '團A', '已登記', [twoItems, order('o2', '乙')])]);
  const pack = f.admin('exportDataPack').pack;
  const before = Number(f.all().dataRevision);
  const result = f.admin('importDataPack', { pack, mode: 'merge', sheets: ['訂單明細'] });
  assert.equal(result.ok, true);
  const data = f.all();
  assert.equal(f.find(data, 'gA').orders.find((o) => o.id === 'o1').items.length, 2);
  assert.equal(f.find(data, 'gA').orders.length, 2);
  assert.ok(Number(data.dataRevision) > before);
  const changes = f.admin('peekRevision').changes;
  assert.equal(changes[changes.length - 1].full, true);
});

test('已結束的團只有標頭時，整份儲存不會把它的客訂、圖片與說明清掉', () => {
  const f = fixture();
  f.seed([group('gE', '已結束團', '已結束', [order('o1', '甲')], { imageUrls: ['https://example.invalid/a.png'], coverImageUrl: 'https://example.invalid/a.png' })]);
  const header = f.find(f.adminView(), 'gE');
  f.admin('saveAppData', { dataRevision: f.all().dataRevision, groups: [{ ...header, status: '已抵台', remarks: '重新開啟' }] });
  const g = f.find(f.all(), 'gE');
  assert.equal(g.status, '已抵台');
  assert.equal(g.remarks, '重新開啟');
  assert.equal(g.orders.length, 1);
  assert.deepEqual(g.imageUrls, ['https://example.invalid/a.png']);
  assert.equal(g.description, '已結束團 說明');
});

/* ---------- 2026-12-15 整批消失的重現：畫面沒讀到資料，卻把空清單存了回去 ---------- */

test('畫面沒讀到資料時新增一個團再儲存：其他團、客訂與付款回報都還在', () => {
  const f = fixture();
  f.seed([group('gA', '團A', '已登記', [order('o1', '甲')]), group('gB', '團B', '已下單', [order('o2', '乙')]), group('gE', '舊團', '已結束', [order('o3', '丙')])]);
  f.call('groupbuy', 'submitPaymentReport', { customerName: '甲', lookupPin: '8642', remittanceDate: '2026-12-01', lastFive: '12345', totalAmount: 120, orderIds: ['o1'], clientRequestId: 'r1' });
  const before = f.all();
  assert.equal(before.paymentReports.length, 1);
  // 讀取失敗的畫面：清單是空的，付款回報、集運單也是空的，只有剛新增的一個團。
  f.admin('saveAppData', { dataRevision: before.dataRevision, groups: [group('gN', '新團')], removedGroupIds: [], paymentReports: [], consolidationShipments: [] });
  const after = f.all();
  assert.deepEqual(ids(after.groups), ['gA', 'gB', 'gE', 'gN']);
  assert.deepEqual(f.find(after, 'gA').orders.map((o) => o.id), ['o1']);
  assert.deepEqual(f.find(after, 'gB').orders.map((o) => o.id), ['o2']);
  assert.equal(after.paymentReports.length, 1, '空的付款回報清單不能把既有的回報清掉');
});

test('舊格式整份送回集運單：只新增與更新，不會把沒送來的集運單刪掉', () => {
  const f = fixture();
  f.seed([group('gA', '團A')]);
  f.mutate([], { consolidationShipmentOps: { upsert: [{ id: 's1', name: '第一批' }, { id: 's2', name: '第二批' }] } });
  f.admin('saveAppData', { dataRevision: f.all().dataRevision, groups: [], consolidationShipments: [{ id: 's2', name: '第二批改名' }] });
  const ships = f.all().consolidationShipments;
  assert.deepEqual(ships.map((s) => s.id).sort(), ['s1', 's2']);
  assert.equal(ships.find((s) => s.id === 's2').name, '第二批改名');
  f.mutate([], { consolidationShipmentOps: { remove: ['s1'] } });
  assert.deepEqual(f.all().consolidationShipments.map((s) => s.id), ['s2']);
});

test('每天第一次寫入前自動備份：備份是寫入前的樣子，同一天不重複，只留最近幾天', () => {
  const f = fixture();
  f.seed([group('gA', '團A', '已登記', [order('o1', '甲')])]);
  const backups = () => f.book.getSheets().filter((s) => /^備份_\d{4}-\d{2}-\d{2}$/.test(s.getName()));
  // 第一次寫入時試算表還是空的，沒有東西可備份。
  assert.equal(backups().length, 0);
  // 模擬隔天：把今天的備份分頁拿掉後再寫入，應該先抄一份「寫入前」的資料。
  const rowCount = f.orderSheet().getLastRow();
  const snapshot = JSON.stringify(f.orderSheet().getRange(1, 1, rowCount, 26).getValues());
  f.mutate([{ op: 'deleteGroup', groupId: 'gA' }]);
  assert.equal(backups().length, 1);
  const sheet = backups()[0];
  assert.equal(sheet.hidden, true);
  assert.equal(JSON.stringify(sheet.getRange(1, 1, rowCount, 26).getValues()), snapshot, '備份內容要是刪團之前的訂單明細');
  const keys = sheet.getRange(1, 28, sheet.getLastRow(), 1).getValues().map((r) => r[0]).filter(Boolean);
  assert.ok(keys.includes('gb_orderRevMap') && keys.includes('gb_dataRevision'));
  assert.equal(ids(f.all().groups).length, 0);
  // 同一天再寫入不會多一份。
  f.seed([group('gB', '團B')]);
  assert.equal(backups().length, 1);
  // 舊的備份超過保留天數會被清掉。
  for (let d = 1; d <= 14; d++) f.book.insertSheet('備份_2026-01-' + String(d).padStart(2, '0'));
  f.book.deleteSheet(sheet);
  f.seed([group('gC', '團C')]);
  const names = backups().map((s) => s.getName()).sort();
  assert.equal(names.length, 10);
  assert.ok(!names.includes('備份_2026-01-01') && names.includes('備份_2026-01-14'));
});

test('備份失敗不會擋住寫入，也不留下半份備份', () => {
  const f = fixture();
  f.seed([group('gA', '團A')]);
  const realInsert = f.book.insertSheet.bind(f.book);
  f.book.insertSheet = (name) => { if (String(name).startsWith('備份_')) throw new Error('模擬建立分頁失敗'); return realInsert(name); };
  f.seed([group('gB', '團B')]);
  assert.deepEqual(ids(f.all().groups), ['gA', 'gB']);
  assert.equal(f.book.getSheets().filter((s) => s.getName().startsWith('備份_')).length, 0);
});

/* ---------- 安全：查單與登入 ---------- */

test('查單：名字要完全相符，輸入一個字不會查到別人的訂單', () => {
  const f = fixture();
  f.seed([group('gA', '團A', '已登記', [order('o1', '小明'), order('o2', '小明明'), order('o3', '阿華')])]);
  const lookup = (name, pin = '8642') => f.call('groupbuy', 'customerLookup', { customerName: name, lookupPin: pin });
  assert.deepEqual(lookup('小明').matches.map((m) => m.order.id), ['o1']);
  assert.deepEqual(lookup('明').matches, []);
  assert.deepEqual(lookup('小').matches, []);
  // 輸入訂單編號只會看到那一筆訂單的客人。
  assert.deepEqual(lookup('o3').matches.map((m) => m.order.customerName), ['阿華']);
});

test('查單密碼猜錯次數：換功能、換大小寫都算同一位客人，鎖定後正確密碼也要等', () => {
  const f = fixture();
  f.seed([group('gA', '團A', '已登記', [order('o1', 'Amy')])]);
  for (let i = 0; i < 3; i++) f.call('groupbuy', 'customerLookup', { customerName: 'Amy', lookupPin: '0000' });
  for (let i = 0; i < 3; i++) f.call('preorder', 'customerLookup', { customerName: 'amy', lookupPin: '0001' });
  for (let i = 0; i < 2; i++) f.call('groupbuy', 'customerBalanceMemos', { customerName: 'AMY', lookupPin: '0002' });
  const locked = f.call('groupbuy', 'customerLookup', { customerName: 'Amy', lookupPin: '8642' });
  assert.match(locked.lookupError, /嘗試次數過多/);
  assert.deepEqual(locked.matches, []);
  assert.match(f.call('preorder', 'customerLookup', { customerName: 'Amy', lookupPin: '8642' }).lookupError, /嘗試次數過多/);
});

test('全站猜錯太多次會暫停查單密碼驗證，擋掉逐一掃描名字', () => {
  const f = fixture();
  f.seed([group('gA', '團A', '已登記', [order('o1', '甲')])]);
  for (let i = 0; i < 60; i++) f.call('groupbuy', 'customerLookup', { customerName: '路人' + i, lookupPin: '0000' });
  assert.match(f.call('groupbuy', 'customerLookup', { customerName: '甲', lookupPin: '8642' }).lookupError, /嘗試次數過多/);
});

test('改查單密碼：不存在的名字不能設定，也不會在名單裡多出資料', () => {
  const f = fixture();
  f.seed([group('gA', '團A', '已登記', [order('o1', '甲')])]);
  const change = (name) => f.call('groupbuy', 'changeLookupPin', { customerName: name, currentPin: '8642', newPin: '1357', confirmPin: '1357' });
  assert.equal(change('不存在的人').ok, false);
  assert.equal(change('x'.repeat(500)).ok, false);
  assert.deepEqual(f.all().portalLookupCustomers, []);
  assert.equal(change('甲').ok, true);
  assert.deepEqual(f.all().portalLookupCustomers.map((c) => c.name), ['甲']);
  assert.equal(f.call('groupbuy', 'customerLookup', { customerName: '甲', lookupPin: '1357' }).matches.length, 1);
});

test('管理登入：鎖定後不能一直猜，正確密碼最多等一個間隔就能登入', () => {
  const f = fixture();
  const login = (password) => f.call('auth', 'login', { password });
  for (let i = 0; i < 5; i++) assert.equal(login('wrong-' + i).ok, false);
  // 鎖定後第一個請求會被比對（佔用這 20 秒的名額），之後的請求直接被拒絕，連正確密碼都不比對。
  assert.equal(login('wrong-again').ok, false);
  const blocked = login('synthetic-admin-test');
  assert.equal(blocked.ok, false);
  assert.match(blocked.message, /20 秒/);
});

test('管理登入：別人把登入猜到鎖定後，店主用正確密碼仍然登得進去', () => {
  const f = fixture();
  const login = (password) => f.call('auth', 'login', { password });
  for (let i = 0; i < 5; i++) login('wrong-' + i);
  assert.equal(login('synthetic-admin-test').ok, true);
  // 登入成功後計數歸零，不再受限制。
  assert.equal(login('synthetic-admin-test').ok, true);
});
