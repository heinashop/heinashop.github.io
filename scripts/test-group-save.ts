import { applySavedRevisions, diffGroups, SHARED_GROUP_FIELDS } from '../src/sync/groupSave'
import type { GroupBuyGroup, GroupBuyOrder } from '../src/api/types'

type Check = { name: string; ok: boolean; detail: string }
const checks: Check[] = []
function check(name: string, ok: boolean, detail: string) {
  checks.push({ name, ok: !!ok, detail })
}

function order(id: string, qty: number, deposit: number, revision: string): GroupBuyOrder {
  return {
    id,
    customerName: id,
    items: [{ name: '商品', qty, jpy: 10, twd: 20 }],
    totalTwd: qty * 20,
    deposit,
    domesticShip: 0,
    intlShip: 0,
    balance: qty * 20 - deposit,
    paymentStatus: '未付款',
    paymentInfo: '',
    orderRevision: revision,
  }
}

function group(id: string, orders: GroupBuyOrder[], revision: string): GroupBuyGroup {
  return {
    id,
    name: '團' + id,
    status: '已登記',
    closingDate: '2026-11-01',
    saleEndDate: '2026-11-02',
    officialShipDate: '12月',
    jpyAmount: 0,
    orderId: '',
    logisticsId: '',
    purchaseLink: '',
    orders,
    groupRevision: revision,
  }
}

const base = [
  group('g1', [order('a', 1, 10, '1'), order('b', 2, 4, '1')], '1'),
  group('g2', [order('c', 1, 8, '1')], '1'),
]

const editA = [
  group('g1', [order('a', 3, 10, '1'), order('b', 2, 4, '1')], '1'),
  base[1],
]
const diffA = diffGroups(base, editA, false)
check(
  '改 A 訂單只送 A 的 mutation',
  !!diffA && diffA.mutations.length === 1 && diffA.mutations[0].op === 'upsertOrder' && (diffA.mutations[0] as { order: GroupBuyOrder }).order.id === 'a',
  JSON.stringify(diffA?.mutations),
)
check('只帶 A 的訂單版本', !!diffA && diffA.orderRevisions.a === '1' && diffA.orderRevisions.b == null, JSON.stringify(diffA?.orderRevisions))

const editB = [
  base[0],
  group('g2', [order('c', 5, 8, '1')], '1'),
]
const diffB = diffGroups(base, editB, false)
check('改不同團的訂單只送那一筆', !!diffB && diffB.orderRevisions.c === '1' && diffB.orderRevisions.a == null, JSON.stringify(diffB?.orderRevisions))

const groupName = [{ ...base[0], name: '新團名' }, base[1]]
const diffGroup = diffGroups(base, groupName, false)
check(
  '改共同欄位只送 patchGroup 與團版本',
  !!diffGroup && diffGroup.mutations.length === 1 && diffGroup.mutations[0].op === 'patchGroup' && diffGroup.groupRevisions.g1 === '1',
  JSON.stringify(diffGroup?.mutations),
)

const portalEdit = [{ ...base[0], description: '新說明' }, base[1]]
check('舊後端：入口頁欄位改動走整包儲存', diffGroups(base, portalEdit, false) === null, 'description 不在共同欄位')

const newOrder = [
  group('g1', [...base[0].orders, order('d', 1, 1, '0')], '1'),
  base[1],
]
const diffNew = diffGroups(base, newOrder, false)
check('新訂單帶版本 0', !!diffNew && diffNew.orderRevisions.d === '0', JSON.stringify(diffNew?.orderRevisions))

const removed = [group('g1', [order('a', 1, 10, '1')], '1'), base[1]]
const diffDel = diffGroups(base, removed, false)
check('刪除訂單只送 deleteOrder', !!diffDel && diffDel.mutations[0].op === 'deleteOrder' && diffDel.orderRevisions.b === '1', JSON.stringify(diffDel?.mutations))

const moved = [group('g1', [order('a', 1, 10, '1')], '1'), group('g2', [order('c', 1, 8, '1'), order('b', 2, 4, '1')], '1')]
check('舊後端：移團改走整份儲存（局部更新會把客訂弄丟）', diffGroups(base, moved, false) === null, '回傳 null')
const emptied = [group('g1', [order('a', 1, 10, '1'), order('b', 2, 4, '1')], '1'), group('g2', [], '1')]
check('舊後端：刪掉團裡最後一筆客訂改走整份儲存（局部更新會讓團消失）', diffGroups(base, emptied, false) === null, '回傳 null')

// ---- 新後端：所有改動都用局部更新表示 ----
const ops = (list: GroupBuyGroup[]) => diffGroups(base, list, true)!
const scopedMove = ops(moved)
check(
  '新後端：移團只送一筆 upsertOrder，帶原本的訂單版本',
  scopedMove.mutations.length === 1 && scopedMove.mutations[0].op === 'upsertOrder' && scopedMove.orderRevisions.b === '1',
  JSON.stringify(scopedMove.mutations.map((m) => m.op)),
)
const scopedPortal = ops(portalEdit)
check(
  '新後端：說明、圖片等欄位也走 patchGroup',
  scopedPortal.mutations.length === 1 && scopedPortal.mutations[0].op === 'patchGroup' && scopedPortal.groupRevisions.g1 === '1',
  JSON.stringify(scopedPortal.mutations),
)
const created = ops([...base, group('g3', [order('z', 1, 0, '0')], '0')])
check(
  '新後端：新團送 createGroup，其他團不出現在請求裡',
  created.mutations.length === 1 && created.mutations[0].op === 'createGroup',
  JSON.stringify(created.mutations.map((m) => m.op)),
)
const dropped = ops([base[0]])
check(
  '新後端：刪團送 deleteGroup 與團版本',
  dropped.mutations.length === 1 && dropped.mutations[0].op === 'deleteGroup' && dropped.groupRevisions.g2 === '1',
  JSON.stringify(dropped.mutations),
)
const header: GroupBuyGroup = { ...group('g9', [], '3'), status: '已結束', ordersOmitted: true, orderCount: 5 }
const headerEdit = diffGroups([...base, header], [...base, { ...header, status: '已抵台' }], true)!
check(
  '新後端：只有標頭的已結束團改狀態，不會送出刪除客訂',
  headerEdit.mutations.length === 1 && headerEdit.mutations[0].op === 'patchGroup',
  JSON.stringify(headerEdit.mutations),
)
const formShaped = { ...base[0] } as Record<string, unknown>
const withAlert = [{ ...base[0], stockAlert: true } as GroupBuyGroup, base[1]]
delete formShaped.stockAlert
check(
  '新後端：表單沒帶的欄位不會被當成清空',
  diffGroups(withAlert, [formShaped as unknown as GroupBuyGroup, base[1]], true)!.mutations.length === 0,
  '沒有 mutation',
)
check('新後端：沒有改動時不送任何 mutation', ops(base).mutations.length === 0, '0')

check('共同欄位清單固定 10 欄', SHARED_GROUP_FIELDS.length === 10, String(SHARED_GROUP_FIELDS.length))

const revised = applySavedRevisions(editA, {
  orderRevisions: { a: '2' },
  groupRevisions: {},
})
check('儲存後更新訂單版本', revised[0].orders?.[0].orderRevision === '2', String(revised[0].orders?.[0].orderRevision))
check('未改的訂單版本不動', revised[0].orders?.[1].orderRevision === '1', String(revised[0].orders?.[1].orderRevision))

const failed = checks.filter((c) => !c.ok)
for (const c of checks) console.log(`${c.ok ? 'PASS' : 'FAIL'} ${c.name} — ${c.detail}`)
console.log(`summary ${checks.length - failed.length}/${checks.length} passed`)
if (failed.length) process.exitCode = 1
