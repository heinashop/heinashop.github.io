import type { GroupBuyGroup, GroupBuyOrder } from '../../api/types'
import { buildOrderFinancials } from '../../daigou/logic/orderCalc'
import { useDaigouStore } from '../../daigou/store'
import type { Order, OrderItem, OrderStatus, PaymentStatus, GroupStatus, Shipment } from '../../daigou/types'
import { customerNamesEqual, formatV50CustomerNameTag } from './customerNameKey'
import { isDaigouOrderShipped, isV50GroupReadyToShip, normalizeGroupStatus } from './v50Utils'

const V50_ORDER_TAG = 'v50OrderId:'

type StoreState = ReturnType<typeof useDaigouStore.getState>

/**
 * 批次寫入用的暫存。store 每次 setState 都會把整份資料寫進 localStorage，
 * 幾百筆客訂逐筆寫會寫出幾百 MB，手機瀏覽器會卡死後自動重新整理。
 * 批次期間所有讀寫都落在這份暫存，結束時只寫一次；內容沒變就完全不寫。
 */
let draft: StoreState | null = null

function readStore(): StoreState {
  return draft ?? useDaigouStore.getState()
}

function writeStore(update: (s: StoreState) => StoreState) {
  if (draft) draft = update(draft)
  else useDaigouStore.setState(update)
}

function batchStore<T>(fn: () => T): T {
  if (draft) return fn()
  const start = useDaigouStore.getState()
  draft = start
  try {
    return fn()
  } finally {
    const end = draft
    draft = null
    if (end && end !== start) useDaigouStore.setState(() => end)
  }
}

/** 除了 updatedAt 以外，要寫入的欄位是否都跟現有的一樣。 */
function sameFields(current: object, next: object): boolean {
  const a = current as Record<string, unknown>
  const b = next as Record<string, unknown>
  for (const key of Object.keys(b)) {
    if (key === 'updatedAt') continue
    if (a[key] === b[key]) continue
    if (JSON.stringify(a[key]) !== JSON.stringify(b[key])) return false
  }
  return true
}

/**
 * 備註裡是否有這個完整標記（後面要是空白或結尾）。
 * 用 includes 的話，編號 A1 會誤配到 A10 的資料。
 */
export function noteHasMarker(note: string | undefined | null, marker: string): boolean {
  const text = String(note || '')
  let from = 0
  for (;;) {
    const at = text.indexOf(marker, from)
    if (at < 0) return false
    const next = text.charAt(at + marker.length)
    if (next === '' || /\s/.test(next)) return true
    from = at + 1
  }
}

function buildV50GroupInternalNotes(groupId: string, status?: string) {
  return `v50GroupId:${groupId} v50Status:${normalizeGroupStatus(status)}`
}

export function findSyncedDaigouOrderId(v50OrderId: string): string | null {
  const marker = `${V50_ORDER_TAG}${v50OrderId}`
  const directId = `o_v50_${v50OrderId}`
  const o = readStore().orders.find(
    (x) => x.id === directId || noteHasMarker(x.internalNote, marker) || noteHasMarker(x.notes, marker),
  )
  return o?.id ?? null
}

/** 刪除團務客訂時，一併移除客單管理鏡像與相關出貨列 */
export function removeSyncedDaigouOrder(v50OrderId: string) {
  const daigouId = findSyncedDaigouOrderId(v50OrderId)
  if (!daigouId) return
  writeStore((s) => ({
    ...s,
    orders: s.orders.filter((o) => o.id !== daigouId),
    shipments: s.shipments.filter((x) => x.orderId !== daigouId),
    shipmentRecords: s.shipmentRecords.filter((x) => x.orderId !== daigouId),
    myShipRecords: s.myShipRecords.filter((x) => x.orderId !== daigouId),
  }))
}

function v50PaymentToDaigou(status: string): PaymentStatus {
  if (status === '已付訂金') return 'deposit_paid'
  if (status === '已結清' || status === '已付款') return 'fully_paid'
  // 貨到付款：不收訂金，改列尾款待收（出貨／取貨時收取）
  if (status === '貨到付款') return 'balance_due'
  return 'unpaid'
}

function v50OrderStatus(group: GroupBuyGroup, payment: PaymentStatus): OrderStatus {
  const groupStatus = normalizeGroupStatus(group.status)
  if (groupStatus === '已結束') return 'completed'
  if (groupStatus === '已抵台' && payment !== 'unpaid') return 'ready_to_ship'
  if (payment === 'deposit_paid') return 'deposit_paid'
  if (payment === 'fully_paid') return 'fully_paid'
  if (payment === 'balance_due') return 'waiting_balance'
  return 'waiting_deposit'
}

function ensureShipmentForDaigouOrder(order: Order) {
  const st = readStore()
  if (st.shipments.some((s) => s.orderId === order.id)) return
  if (isDaigouOrderShipped(order.orderStatus)) return

  const shipment: Shipment = {
    id: `s_v50_${order.id}`,
    orderId: order.id,
    customerId: order.customerId,
    carrier: '待填寫',
    trackingNo: '',
    status: 'not_packed',
    shipDate: '',
    notes: '團務已抵台，待出貨',
  }
  writeStore((s) => ({ ...s, shipments: [shipment, ...s.shipments] }))
}

function ensureShipmentsForV50Group(group: GroupBuyGroup) {
  if (!isV50GroupReadyToShip(normalizeGroupStatus(group.status))) return
  const marker = `v50GroupId:${group.id}`
  const dgGroup = readStore().groups.find((g) => noteHasMarker(g.internalNotes, marker))
  if (!dgGroup) return
  for (const o of readStore().orders.filter((x) => x.groupId === dgGroup.id)) {
    ensureShipmentForDaigouOrder(o)
  }
}

/** 依客單管理現有資料補齊出貨物流佇列（團務已抵台，含未付訂金） */
export function reconcileShippingQueueFromDaigou() {
  batchStore(() => {
    const st = readStore()
    for (const g of st.groups) {
      if (!isV50GroupReadyToShip(g.internalNotes)) continue
      for (const o of st.orders.filter((x) => x.groupId === g.id)) {
        ensureShipmentForDaigouOrder(o)
      }
    }
  })
}

function ensureV50Customer(name: string) {
  const trimmed = String(name ?? '').trim()
  const st = readStore()
  const customer = st.customers.find(
    (c) =>
      customerNamesEqual(c.name, trimmed) || customerNamesEqual(c.lineDisplayName, trimmed),
  )
  if (customer) return customer

  const nc = {
    name: trimmed,
    lineDisplayName: trimmed,
    phoneLast3: '000',
    socialAccount: '',
    tags: [] as const,
    riskScore: 0,
    pickupReliability: 80,
    totalOrders: 0,
    totalUnpaidBalance: 0,
    notes: '由 V50 團務客訂自動建立',
  }
  const newId = `c_v50_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 9)}`
  writeStore((s) => ({
    ...s,
    customers: [
      {
        ...nc,
        id: newId,
        tags: [...nc.tags],
      },
      ...s.customers,
    ],
  }))
  return readStore().customers.find((c) => c.id === newId)!
}

function ensureV50Group(group: GroupBuyGroup) {
  const st = readStore()
  const marker = `v50GroupId:${group.id}`
  const internalNotes = buildV50GroupInternalNotes(group.id, group.status)
  const existing = st.groups.find((g) => noteHasMarker(g.internalNotes, marker))

  const meta = {
    name: group.name,
    internalNotes,
    closingDate: group.closingDate || new Date().toISOString().slice(0, 10),
    saleEndDate: group.saleEndDate || group.closingDate || new Date().toISOString().slice(0, 10),
    officialShipDate: String(group.officialShipDate ?? '').trim(),
    exchangeRate: 0.22,
    jpyAmountTotal: Number(group.jpyAmount) || 0,
    orderNumber: group.orderId || '',
    logisticsNumber: group.logisticsId || '',
    purchaseLink: group.purchaseLink || '',
    status: (normalizeGroupStatus(group.status) === '已結束' ? 'completed' : 'open') as GroupStatus,
    customerAnnouncement: String(group.description ?? '').trim(),
    coverImageUrl: String(group.coverImageUrl ?? '').trim(),
    notes: String(group.remarks ?? '').trim(),
  }

  if (existing) {
    if (sameFields(existing, meta)) return existing
    writeStore((s) => ({
      ...s,
      groups: s.groups.map((g) => (g.id === existing.id ? { ...g, ...meta } : g)),
    }))
    return readStore().groups.find((g) => g.id === existing.id)!
  }

  const ng = {
    id: `g_v50_${group.id}`,
    ...meta,
    createdAt: Date.now(),
  }
  writeStore((s) => ({ ...s, groups: [ng, ...s.groups] }))
  return ng
}

function mapItems(order: GroupBuyOrder): OrderItem[] {
  return (order.items || []).map((it, i) => ({
    productId: `v50_${order.id}_${i}`,
    name: it.name,
    qty: Number(it.qty) || 1,
    jpyUnit: Number(it.jpy) || 0,
    twdUnit: Number(it.twd) || 0,
  }))
}

/** 將 V50 團內客訂鏡像至客單管理（同一筆訂單以 v50OrderId 對應更新） */
export function syncV50OrderToDaigou(group: GroupBuyGroup, order: GroupBuyOrder) {
  const customer = ensureV50Customer(order.customerName)
  const dg = ensureV50Group(group)
  const paymentStatus = v50PaymentToDaigou(order.paymentStatus)
  const items = mapItems(order)
  const domesticShipping = Number(order.domesticShip) || 0
  const internationalShipping = Number(order.intlShip) || 0
  const isCod = order.paymentStatus === '貨到付款'
  const depositOverride = isCod
    ? 0
    : order.deposit != null && String(order.deposit) !== '' && Number(order.deposit) > 0
      ? Number(order.deposit)
      : undefined
  const { deposit, balance, totalAmount } = buildOrderFinancials(
    items,
    domesticShipping,
    internationalShipping,
    depositOverride,
  )
  const totalReceived =
    paymentStatus === 'fully_paid'
      ? totalAmount
      : paymentStatus === 'deposit_paid'
        ? deposit
        : 0
  const marker = `${V50_ORDER_TAG}${order.id}`
  const nameTag = formatV50CustomerNameTag(order.customerName)
  const st = readStore()
  const existing = st.orders.find((o) => noteHasMarker(o.internalNote, marker) || noteHasMarker(o.notes, marker))

  const noteParts = [marker, `v50GroupId:${group.id}`, nameTag]
  if (isCod) noteParts.push('v50Payment:貨到付款')

  const payload: Omit<Order, 'id' | 'lookupCode' | 'createdAt'> & { id?: string; lookupCode?: string; createdAt?: number } = {
    customerId: customer.id,
    groupId: dg.id,
    items,
    deposit,
    balance,
    domesticShipping,
    internationalShipping,
    totalAmount,
    totalReceived,
    outstandingAmount: Math.max(0, totalAmount - totalReceived),
    paymentStatus,
    orderStatus:
      existing && isDaigouOrderShipped(existing.orderStatus)
        ? existing.orderStatus
        : v50OrderStatus(group, paymentStatus),
    notes: order.paymentInfo || '',
    internalNote: noteParts.filter(Boolean).join(' '),
    customerNote: '',
    updatedAt: Date.now(),
  }

  if (existing) {
    if (sameFields(existing, payload)) return existing.lookupCode
    writeStore((s) => ({
      ...s,
      orders: s.orders.map((o) =>
        o.id === existing.id ? { ...o, ...payload, id: o.id, lookupCode: o.lookupCode, createdAt: o.createdAt } : o,
      ),
    }))
    return existing.lookupCode
  }

  const lookupCode = `V50-${String(order.id).slice(-6).toUpperCase()}`
  const no: Order = {
    ...payload,
    id: `o_v50_${order.id}`,
    lookupCode,
    createdAt: Date.now(),
  }
  writeStore((s) => ({ ...s, orders: [no, ...s.orders] }))
  return lookupCode
}

export function syncV50GroupOrdersToDaigou(group: GroupBuyGroup) {
  batchStore(() => {
    for (const o of group.orders || []) {
      syncV50OrderToDaigou(group, o)
    }
    ensureShipmentsForV50Group(group)
  })
}

/** 一次同步很多團，整批只寫一次本機儲存。不移除任何鏡像資料。 */
export function syncV50GroupsToDaigou(groups: GroupBuyGroup[]) {
  batchStore(() => {
    for (const g of groups || []) if (g && !g.ordersOmitted) syncV50GroupOrdersToDaigou(g)
  })
}

const V50_GROUP_NOTE = /v50GroupId:(\S+)/
const V50_ORDER_NOTE = /v50OrderId:(\S+)/
/** 一次要清掉的鏡像超過這個比例時視為異常（例如試算表被誤清），不動本機資料。 */
const MIRROR_PRUNE_MAX_RATIO = 0.3
const MIRROR_PRUNE_ALWAYS_OK = 20

export type MirrorReconcileOptions = {
  /** groups 是否為試算表上全部的團（一般讀取是；只抓幾團的增量同步不是）。 */
  completeList: boolean
  /** 已確定從試算表刪除的團。 */
  removedGroupIds?: string[]
  /** 已確定從試算表刪除的客訂。 */
  removedOrderIds?: string[]
}

/**
 * 用試算表讀到的團，校正本機「客單管理」鏡像：
 * 1. 逐團把客訂寫進鏡像（沒有客訂的團也建立）
 * 2. 試算表上已經沒有的客訂／團，從鏡像移除，總覽與客單頁才不會算到不存在的資料
 * 回傳實際移除的鏡像客訂數；-1 表示數量異常而沒有清。
 */
export function reconcileV50Mirror(groups: GroupBuyGroup[], options: MirrorReconcileOptions): number {
  return batchStore(() => reconcileV50MirrorNow(groups, options))
}

function reconcileV50MirrorNow(groups: GroupBuyGroup[], options: MirrorReconcileOptions): number {
  const list = (groups || []).filter((g) => g && g.id)
  const removedGroups = new Set((options.removedGroupIds || []).map(String))
  const removedOrders = new Set((options.removedOrderIds || []).map(String))
  if (list.length === 0 && removedGroups.size === 0 && removedOrders.size === 0) return 0

  for (const g of list) {
    if (g.ordersOmitted) continue
    syncV50GroupOrdersToDaigou(g)
    if (!(g.orders || []).length) ensureV50Group(g)
  }

  const allGroupIds = new Set(list.map((g) => String(g.id)))
  // 增量同步的團可能只帶幾筆客訂，只有整團回傳的才能拿來判斷「這筆客訂已經不在」。
  const fullGroupIds = new Set(
    list
      .filter((g) => !g.ordersOmitted && (options.completeList || (g as { ordersComplete?: boolean }).ordersComplete))
      .map((g) => String(g.id)),
  )
  const liveOrderIds = new Set<string>()
  for (const g of list) for (const o of g.orders || []) liveOrderIds.add(String(o.id))

  const st = readStore()
  const groupGone = (gid: string) =>
    removedGroups.has(gid) || (options.completeList && !allGroupIds.has(gid))
  const mirrored = st.orders.filter((o) => V50_ORDER_NOTE.test(o.internalNote || ''))
  const staleOrderIds = new Set<string>()
  for (const o of mirrored) {
    const note = o.internalNote || ''
    const oid = note.match(V50_ORDER_NOTE)?.[1] || ''
    const gid = note.match(V50_GROUP_NOTE)?.[1] || ''
    if (!oid || !gid || liveOrderIds.has(oid)) continue
    if (removedOrders.has(oid) || groupGone(gid) || fullGroupIds.has(gid)) staleOrderIds.add(o.id)
  }

  if (
    staleOrderIds.size > MIRROR_PRUNE_ALWAYS_OK &&
    staleOrderIds.size > mirrored.length * MIRROR_PRUNE_MAX_RATIO
  ) {
    console.warn(
      `[heina] 鏡像客訂有 ${staleOrderIds.size}/${mirrored.length} 筆在試算表上找不到，數量異常，本機資料保留不動。`,
    )
    return -1
  }

  const staleGroupIds = new Set<string>()
  for (const g of st.groups) {
    const gid = (g.internalNotes || '').match(V50_GROUP_NOTE)?.[1] || ''
    if (!gid || !groupGone(gid)) continue
    const stillUsed = st.orders.some((o) => o.groupId === g.id && !staleOrderIds.has(o.id))
    if (!stillUsed) staleGroupIds.add(g.id)
  }
  if (staleOrderIds.size === 0 && staleGroupIds.size === 0) return 0

  writeStore((s) => ({
    ...s,
    orders: s.orders.filter((o) => !staleOrderIds.has(o.id)),
    groups: s.groups.filter((g) => !staleGroupIds.has(g.id)),
    // 只收掉系統自動排進去、還沒動過的出貨列；手動填過的出貨紀錄留著。
    shipments: s.shipments.filter(
      (x) => !(staleOrderIds.has(x.orderId) && x.status === 'not_packed' && !x.trackingNo),
    ),
  }))
  return staleOrderIds.size
}
