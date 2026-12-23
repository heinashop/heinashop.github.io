/**
 * 前端的儲存請求直接交給後端邏輯執行（gas/*.gs 產生的 business.mjs + 記憶體試算表），
 * 模擬兩個分頁同時操作，確認團務不會消失、不會被舊資料蓋回去。
 *
 *   npx tsx scripts/test-group-flow.ts
 */
// @ts-expect-error 產生的模組沒有型別宣告
import { createBusiness } from '../backend/cloudflare/src/business.mjs'
// @ts-expect-error 測試用的記憶體試算表沒有型別宣告
import { Workbook, createServices } from '../backend/cloudflare/src/sheets-model.mjs'
import type { GroupBuyAppData, GroupBuyGroup, GroupBuyOrder } from '../src/api/types'
import { noteBackendLevel } from '../src/sync/backendLevel'
import { applySavedRevisions, buildGroupSavePayload, type SaveResult } from '../src/sync/groupSave'
import { mergeSliceGroups, type SheetSlice } from '../src/sync/sheetSync'

const env = { HEINA_SPREADSHEET_ID: 't', HEINA_ADMIN_PASSWORD: 'synthetic-admin-test', HEINA_LOOKUP_PIN: '8642', HEINA_BANK_PASSWORD: 'x', HEINA_WRITES_ENABLED: 'true' }
const book = new Workbook('t')
const state = { props: {}, cache: {} }
const raw = (module: string, action: string, payload?: unknown, adminToken?: string) =>
  createBusiness(createServices(book, state, env)).dispatch({ module, action, payload, adminToken })
const token = raw('auth', 'login', { password: env.HEINA_ADMIN_PASSWORD }).token as string
const admin = <T>(action: string, payload?: unknown) => raw('groupbuy', action, payload, token) as T
const everything = () => admin<GroupBuyAppData>('getAppData', { groupScope: 'all' })
const publicIds = () => (raw('groupbuy', 'listPublicGroups').groups as { id: string }[]).map((g) => g.id).sort()

type Check = { name: string; ok: boolean; detail: string }
const checks: Check[] = []
const check = (name: string, ok: boolean, detail = '') => checks.push({ name, ok: !!ok, detail })

function order(id: string, name: string): GroupBuyOrder {
  return { id, customerName: name, items: [{ name: '商品', qty: 1, jpy: 100, twd: 120 }], totalTwd: 120, deposit: 0, domesticShip: 0, intlShip: 0, balance: 120, paymentStatus: '未付款', paymentInfo: '' }
}
function group(id: string, name: string, status: string, orders: GroupBuyOrder[], extra: Partial<GroupBuyGroup> = {}): GroupBuyGroup {
  return { id, name, status, channel: '通販', opsActive: true, portalListed: true, closingDate: '2026-12-25', saleEndDate: '2026-12-25', officialShipDate: '2027/03', jpyAmount: 0, orderId: '', logisticsId: '', purchaseLink: '', description: '', imageUrls: [], coverImageUrl: '', remarks: '', orders, ...extra }
}

/** 一個開著的管理畫面：自己的清單、自己記得的「上次儲存時的樣子」。 */
class Tab {
  groups: GroupBuyGroup[] = []
  base: GroupBuyGroup[] = []
  revision = '0'
  /** 背景同步做到哪一版。自己存檔時，中間若夾著別人的變更就不往前跳。 */
  synced = 0
  load() {
    const data = admin<GroupBuyAppData>('getAppData', { groupScope: 'active', endedHeaders: true })
    noteBackendLevel(data.apiLevel)
    this.groups = this.base = data.groups
    this.revision = String(data.dataRevision)
    this.synced = Number(this.revision)
  }
  save(next: GroupBuyGroup[]) {
    const { payload } = buildGroupSavePayload(this.base, next, { exchangeRate: 0.22 })
    const saved = admin<SaveResult>('saveAppData', { ...payload, dataRevision: this.revision })
    this.groups = this.base = applySavedRevisions(next, saved)
    this.revision = String(saved.dataRevision)
    if (Number(this.revision) === this.synced + 1) this.synced += 1
  }
  /** 背景同步：照變更紀錄去要有變動的團。 */
  sync() {
    const peek = admin<{ dataRevision: string; changes: Array<{ rev: string; groupIds?: string[]; orderIds?: string[]; removedGroupIds?: string[] }> }>('peekRevision')
    const newer = peek.changes.filter((c) => Number(c.rev) > this.synced)
    const slice = admin<SheetSlice>('fetchSlice', { groupIds: newer.flatMap((c) => c.groupIds || []), orderIds: newer.flatMap((c) => c.orderIds || []) })
    slice.missingGroupIds = [...(slice.missingGroupIds || []), ...newer.flatMap((c) => c.removedGroupIds || [])]
    this.groups = mergeSliceGroups(this.groups, slice)
    this.base = mergeSliceGroups(this.base, slice)
    this.revision = String(slice.dataRevision)
    this.synced = Number(this.revision)
  }
  edit(id: string, change: (g: GroupBuyGroup) => GroupBuyGroup) {
    return this.groups.map((g) => (g.id === id ? change(g) : g))
  }
}

const ids = (list: { id: string }[]) => list.map((g) => g.id).sort().join(',')
const find = (id: string) => everything().groups.find((g) => g.id === id)

const a = new Tab()
const b = new Tab()
a.load()
a.save([
  group('gA', '進行團A', '已登記', [order('o1', '甲'), order('o2', '乙')]),
  group('gP', '開團預告P', '已登記', [], { opsActive: false }),
  group('gE', '已結束團E', '已結束', [order('o3', '丙')], { description: '舊團說明', imageUrls: ['https://example.invalid/e.png'], coverImageUrl: 'https://example.invalid/e.png' }),
])
check('一次建立三個團', ids(everything().groups) === 'gA,gE,gP', ids(everything().groups))

a.load()
b.load()
check('管理畫面列得出已結束的團（只有標頭）', a.groups.find((g) => g.id === 'gE')?.ordersOmitted === true && a.groups.find((g) => g.id === 'gE')?.orderCount === 1)

// 分頁 B：成團、開新團。分頁 A 完全沒有同步就去改另一團的備註。
b.save(b.edit('gP', (g) => ({ ...g, opsActive: true })))
b.save([group('gN', '新開的團N', '已登記', [order('o9', '丁')]), ...b.groups])
a.save(a.edit('gA', (g) => ({ ...g, remarks: '分頁A改的備註' })))
check('分頁 A 用舊清單儲存後，分頁 B 開的新團還在', ids(everything().groups) === 'gA,gE,gN,gP', ids(everything().groups))
check('分頁 B 的成團狀態沒有被改回去', find('gP')?.opsActive === true)
check('分頁 A 的修改有存進去', find('gA')?.remarks === '分頁A改的備註')
check('顧客看到的團與管理端一致', publicIds().join(',') === 'gA,gE,gN,gP', publicIds().join(','))

// 分頁 A 的清單裡 gP 還是「非團務」。它去改 gP 的備註，不能把成團改回去，要被擋下。
let blocked = ''
try {
  a.save(a.edit('gP', (g) => ({ ...g, remarks: '舊畫面改的' })))
} catch (e) {
  blocked = e instanceof Error ? e.message : String(e)
}
check('舊畫面改別人剛改過的團會被擋下', blocked.includes('另一個畫面更新'), blocked)
a.sync()
check('背景同步後分頁 A 也看得到新團與成團狀態', ids(a.groups) === 'gA,gE,gN,gP' && a.groups.find((g) => g.id === 'gP')?.opsActive === true, ids(a.groups))
a.save(a.edit('gP', (g) => ({ ...g, remarks: '同步後再改' })))
check('同步後可以正常儲存', find('gP')?.remarks === '同步後再改' && find('gP')?.opsActive === true)

// 已結束的團只有標頭時改狀態，客訂、圖片、說明都要留著。
a.save(a.edit('gE', (g) => ({ ...g, status: '已抵台' })))
const reopened = find('gE')
check('已結束的團改回進行中，客訂、圖片、說明都還在', reopened?.status === '已抵台' && reopened.orders.length === 1 && reopened.imageUrls?.length === 1 && reopened.description === '舊團說明', JSON.stringify({ s: reopened?.status, o: reopened?.orders.length }))

// 刪掉最後一筆客訂、把唯一的客訂移走，團都要留著。
a.load()
a.save(a.edit('gN', (g) => ({ ...g, orders: [] })))
check('刪掉團裡最後一筆客訂，團還在', ids(everything().groups) === 'gA,gE,gN,gP' && find('gN')?.orders.length === 0)
const moving = a.groups.find((g) => g.id === 'gE')!.orders[0]
a.save(a.groups.map((g) => (g.id === 'gE' ? { ...g, orders: [] } : g.id === 'gN' ? { ...g, orders: [moving] } : g)))
check('把唯一的客訂移到別團，兩個團都在，客訂沒有不見', find('gE')?.orders.length === 0 && find('gN')?.orders[0]?.id === 'o3', JSON.stringify(everything().groups.map((g) => [g.id, g.orders.length])))

// 明確刪團才會刪。
b.load()
b.save(b.groups.filter((g) => g.id !== 'gP'))
check('明確刪除的團才會消失', ids(everything().groups) === 'gA,gE,gN')
a.sync()
check('另一個分頁同步後也看不到被刪的團', ids(a.groups) === 'gA,gE,gN', ids(a.groups))

const failed = checks.filter((c) => !c.ok)
for (const c of checks) console.log(`${c.ok ? 'PASS' : 'FAIL'} ${c.name}${c.detail && !c.ok ? ' — ' + c.detail : ''}`)
console.log(`summary ${checks.length - failed.length}/${checks.length} passed`)
// sheetSync 會開一個 BroadcastChannel，不主動結束的話程序不會退出。
process.exit(failed.length ? 1 : 0)
