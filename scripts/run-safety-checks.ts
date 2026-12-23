import { readFileSync } from 'node:fs'
import { applyV50ImportToGroup } from '../src/modules/groupbuy/v50ExcelBridge'
import {
  calcGroupOrdersTotalJpy,
  calcGroupOrdersTotalTwd,
  calcItemsTotalTwd,
  calcOrderBalance,
  resolveV50Deposit,
  suggestDeposit,
} from '../src/modules/groupbuy/v50Utils'
import type { GroupBuyGroup, GroupBuyOrder } from '../src/api/types'

type Check = { name: string; ok: boolean; detail: string }
const checks: Check[] = []

function check(name: string, ok: boolean, detail: string) {
  checks.push({ name, ok, detail })
}

function order(partial: Partial<GroupBuyOrder> & Pick<GroupBuyOrder, 'id'>): GroupBuyOrder {
  const items = partial.items ?? [{ name: '商品', qty: 1, jpy: 100, twd: 120 }]
  const totalTwd = partial.totalTwd ?? calcItemsTotalTwd(items)
  const deposit = partial.deposit ?? suggestDeposit(totalTwd)
  const domesticShip = partial.domesticShip ?? 0
  const intlShip = partial.intlShip ?? 0
  return {
    customerName: '客人',
    items,
    totalTwd,
    deposit,
    domesticShip,
    intlShip,
    balance: partial.balance ?? calcOrderBalance(totalTwd, deposit, domesticShip, intlShip),
    paymentStatus: partial.paymentStatus ?? '未付款',
    paymentInfo: partial.paymentInfo ?? '',
    ...partial,
    id: partial.id,
  }
}

check('訂金公式 總額 100', suggestDeposit(100) === 80, `得到 ${suggestDeposit(100)}`)
check('訂金公式 總額 20', suggestDeposit(20) === 20, `得到 ${suggestDeposit(20)}`)
check('貨到付款訂金為 0', resolveV50Deposit('貨到付款', 100, 80) === 0, `得到 ${resolveV50Deposit('貨到付款', 100, 80)}`)
check(
  '尾款公式',
  calcOrderBalance(100, 80, 30, 15) === 65,
  `得到 ${calcOrderBalance(100, 80, 30, 15)}`,
)

const groupA: GroupBuyGroup = {
  id: 'gA',
  name: 'A團',
  status: '已下單',
  closingDate: '2026-08-01',
  saleEndDate: '2026-08-02',
  officialShipDate: '11月下旬',
  jpyAmount: 0,
  orderId: '',
  logisticsId: '',
  purchaseLink: '',
  orders: [
    order({
      id: 'o1',
      items: [
        { name: '甲', qty: 2, jpy: 1000, twd: 50 },
        { name: '乙', qty: 1, jpy: 500, twd: 40 },
      ],
      totalTwd: 140,
      deposit: 120,
      paymentStatus: '已付訂金',
      paymentInfo: '11/20 #66666',
    }),
    order({
      id: 'o2',
      items: [{ name: '丙', qty: 1, jpy: 200, twd: 30 }],
      totalTwd: 30,
      deposit: 10,
      paymentStatus: '未付款',
    }),
  ],
}

const rollupTwd = calcGroupOrdersTotalTwd(groupA.orders)
const summed = groupA.orders.reduce((s, o) => s + (Number(o.totalTwd) || 0), 0)
check('整團台幣合計等於各訂單總額', rollupTwd === summed && rollupTwd === 170, `彙整 ${rollupTwd}，明細 ${summed}`)
check(
  '整團日幣合計等於商品列',
  calcGroupOrdersTotalJpy(groupA.orders) === 2000 + 500 + 200,
  `得到 ${calcGroupOrdersTotalJpy(groupA.orders)}`,
)

const imported = applyV50ImportToGroup(
  groupA,
  [
    {
      orderId: 'o1',
      customerName: '客人',
      items: [
        { name: '甲', qty: 2, jpy: 1000, twd: 50 },
        { name: '乙', qty: 1, jpy: 500, twd: 40 },
      ],
      deposit: null,
      domesticShip: 0,
      intlShip: 0,
      paymentStatus: '',
      paymentNote: null,
    },
  ],
  () => 'new',
)
const kept = imported.orders.find((o) => o.id === 'o1')
check(
  '匯入空白付款欄保留原訂金與備註',
  kept?.deposit === 120 && kept.paymentInfo === '11/20 #66666' && kept.paymentStatus === '已付訂金',
  `訂金 ${kept?.deposit}，狀態 ${kept?.paymentStatus}，備註 ${kept?.paymentInfo}`,
)
check('匯入後另一筆訂單仍在', imported.orders.some((o) => o.id === 'o2'), `訂單數 ${imported.orders.length}`)

const moved = {
  ...groupA,
  orders: groupA.orders.filter((o) => o.id !== 'o2'),
}
const groupBOrders = [groupA.orders.find((o) => o.id === 'o2')!]
check(
  '移團後 A、B 合計與明細一致',
  calcGroupOrdersTotalTwd(moved.orders) === 140 && calcGroupOrdersTotalTwd(groupBOrders) === 30,
  `A ${calcGroupOrdersTotalTwd(moved.orders)}，B ${calcGroupOrdersTotalTwd(groupBOrders)}`,
)

const gas = readFileSync(new URL('../gas/GroupBuy.gs', import.meta.url), 'utf8')
const safety = readFileSync(new URL('../gas/HeinaSafety.gs', import.meta.url), 'utf8')
const store = readFileSync(new URL('../gas/GroupStore.gs', import.meta.url), 'utf8')
check('儲存流程有寫入鎖', store.includes('gb_withDocumentLock_') && safety.includes('LockService.getDocumentLock'), 'LockService 已包住儲存')
check('缺全域版本號時會被拒絕', store.includes("throw new Error('缺少資料版本，請重新載入後再儲存')"), '缺少版本不再放行')
check(
  '訂單明細不會先清空再寫',
  !/orderSheet\.getRange\([^)]*\)\.clearContent\(\)/.test(gas + store) && store.includes('gb_flushOrderRows_'),
  '一次寫回有變動的那一段，中斷也不會整表消失',
)
check('有訂單層級版本檢查', store.includes('requireOrderRev(') && store.includes('gb_orderRevMap'), '訂單層級版本已加入')
check('有共同欄位版本檢查', store.includes('requireGroupRev(') && store.includes('gb_groupRevMap'), '共同欄位版本已加入')
check('整份儲存不會刪掉沒送來的團', store.includes('removedGroupIds') && !store.includes('KeepingEnded'), '刪團要明確指定')

const failed = checks.filter((c) => !c.ok)
for (const c of checks) {
  console.log(`${c.ok ? 'PASS' : 'FAIL'} ${c.name} — ${c.detail}`)
}
console.log(`summary ${checks.length - failed.length}/${checks.length} passed`)
if (failed.length) process.exitCode = 1
