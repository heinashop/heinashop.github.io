/** 本機鏡像校正：沒客訂的團也要有、試算表上沒有的要移除、數量異常時不動。 */
const mem = new Map<string, string>()
let storageWrites = 0
;(globalThis as { localStorage?: unknown }).localStorage = {
  getItem: (k: string) => mem.get(k) ?? null,
  setItem: (k: string, v: string) => {
    storageWrites += 1
    mem.set(k, v)
  },
  removeItem: (k: string) => void mem.delete(k),
}
// 讓 store 的 persist 真的寫進上面的 localStorage，才量得到寫入次數。
;(globalThis as { window?: unknown }).window = globalThis

import type { GroupBuyGroup } from '../src/api/types'

function assert(ok: unknown, message: string) {
  if (!ok) throw new Error('FAIL: ' + message)
  console.log('ok  ' + message)
}

function group(id: string, orderIds: string[], extra: Partial<GroupBuyGroup> = {}): GroupBuyGroup {
  return {
    id,
    name: '團 ' + id,
    status: '已登記',
    closingDate: '2026-12-25',
    saleEndDate: '2026-12-28',
    orders: orderIds.map((oid) => ({
      id: oid,
      customerName: '客 ' + oid,
      paymentStatus: '未付款',
      items: [{ name: '品', qty: 1, jpy: 100, twd: 30 }],
    })),
    ...extra,
  } as unknown as GroupBuyGroup
}

async function main() {
  const { useDaigouStore } = await import('../src/daigou/store')
  const { reconcileV50Mirror } = await import('../src/modules/groupbuy/v50DaigouSync')
  const { summarizeImminentDates } = await import('../src/modules/groupbuy/v50Utils')
  const mirroredOrders = () =>
    useDaigouStore.getState().orders.filter((o) => (o.internalNote || '').includes('v50OrderId:'))
  const mirroredGroups = () =>
    useDaigouStore.getState().groups.filter((g) => (g.internalNotes || '').includes('v50GroupId:'))
  const seedCount = useDaigouStore.getState().orders.length

  const many = Array.from({ length: 30 }, (_, i) => 'o' + i)
  const full = [group('gA', many), group('gB', ['b1', 'b2']), group('gEmpty', [])]
  assert(reconcileV50Mirror(full, { completeList: true }) === 0, '第一次校正沒有東西要移除')
  assert(mirroredOrders().length === 32, '32 筆客訂都進鏡像')
  assert(mirroredGroups().length === 3, '沒有客訂的團也進鏡像')

  const lessOne = [group('gA', many), group('gB', ['b1']), group('gEmpty', [])]
  assert(reconcileV50Mirror(lessOne, { completeList: true }) === 1, '別台刪掉的客訂從鏡像移除')
  assert(!mirroredOrders().some((o) => (o.internalNote || '').includes('v50OrderId:b2')), 'b2 不在鏡像')

  const noB = [group('gA', many), group('gEmpty', [])]
  assert(reconcileV50Mirror(noB, { completeList: true }) === 1, '整團被刪：客訂移除')
  assert(mirroredGroups().length === 2, '整團被刪：鏡像團移除')

  assert(reconcileV50Mirror([group('gA', ['o0'])], { completeList: false }) === 0, '增量同步只帶幾筆客訂時不移除其他客訂')
  assert(mirroredOrders().length === 30, '30 筆仍在')

  const header = [group('gA', [], { ordersOmitted: true } as Partial<GroupBuyGroup>), group('gEmpty', [])]
  assert(reconcileV50Mirror(header, { completeList: true }) === 0, '只有標頭的團不拿來判斷客訂是否消失')

  assert(reconcileV50Mirror([group('gEmpty', [])], { completeList: true }) === -1, '一次少掉大量資料視為異常，不動本機')
  assert(mirroredOrders().length === 30, '異常時鏡像原封不動')
  assert(reconcileV50Mirror([], { completeList: true }) === 0, '空清單不動任何資料')
  assert(mirroredOrders().length === 30, '空清單後鏡像原封不動')
  assert(useDaigouStore.getState().orders.length === seedCount + 30, '非鏡像的客單沒被動到')

  assert(
    reconcileV50Mirror([], { completeList: false, removedOrderIds: ['o1'], removedGroupIds: [] }) === 1,
    '明確通知刪除的客訂會移除',
  )

  const today = '2026-12-24'
  const s = summarizeImminentDates(
    [
      group('x1', []),
      group('x2', ['q'], { closingDate: '2026-12-25', saleEndDate: '2026-12-26' }),
      group('x3', [], { status: '已下單' }),
      group('x4', [], { closingDate: '2027-01-10', saleEndDate: '2026-12-24' }),
    ],
    today,
  )
  assert(s.closingGroups.length === 2 && s.saleEndGroups.length === 3, '結單 2、結束販賣 3（沒有客訂的團也算，已下單不算）')
  // 幾百筆客訂逐筆寫本機儲存會讓手機瀏覽器卡死重整，整批只能寫一次。
  const big: GroupBuyGroup[] = []
  for (let g = 0; g < 90; g++) {
    big.push(group('big' + String(g).padStart(3, '0'), Array.from({ length: 6 }, (_, i) => `bo${String(g).padStart(3, '0')}x${i}`)))
  }
  storageWrites = 0
  reconcileV50Mirror(big, { completeList: false })
  assert(storageWrites <= 2, `540 筆客訂第一次同步只寫本機儲存 ${storageWrites} 次`)
  storageWrites = 0
  reconcileV50Mirror(big, { completeList: false })
  assert(storageWrites === 0, '資料沒變時不寫本機儲存')
  const { syncV50GroupsToDaigou } = await import('../src/modules/groupbuy/v50DaigouSync')
  big[0] = group('big000', ['bo000x0', 'bo000x1', 'bo000x2', 'bo000x3', 'bo000x4', 'bo000x5', 'boNew'])
  storageWrites = 0
  syncV50GroupsToDaigou(big)
  assert(storageWrites === 1, '多一筆客訂時只寫一次')
  assert(mirroredOrders().some((o) => (o.internalNote || '').includes('v50OrderId:boNew')), '新客訂有進鏡像')
  console.log('mirror reconcile: all passed')
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
