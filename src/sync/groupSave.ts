import type {
  ConsolidationShipment,
  CustomerPaymentReport,
  GroupBuyGroup,
  GroupBuyOrder,
  GroupBuySavePayload,
  ListOps,
} from '../api/types'
import { normalizeGroupStatus } from '../modules/groupbuy/v50Utils'
import { backendSupportsScopedSave } from './backendLevel'

/** 存在「訂單明細」每一列的團欄位。 */
export const SHARED_GROUP_FIELDS = [
  'officialShipDate',
  'name',
  'status',
  'closingDate',
  'saleEndDate',
  'purchaseDate',
  'jpyAmount',
  'orderId',
  'logisticsId',
  'purchaseLink',
] as const

/** 存在「系統設定」的團欄位。新後端可以用局部更新修改。 */
export const SETTING_GROUP_FIELDS = [
  'creditCard',
  'purchaseCosts',
  'description',
  'imageUrls',
  'coverImageUrl',
  'remarks',
  'privateNote',
  'channel',
  'opsActive',
  'portalListed',
  'stockAlert',
  'stockAlertNote',
] as const

const SHARED = new Set<string>(SHARED_GROUP_FIELDS)
const PATCHABLE = new Set<string>([...SHARED_GROUP_FIELDS, ...SETTING_GROUP_FIELDS])
/** 不是團的內容，比對時略過。 */
const GROUP_META = new Set(['orders', 'orderRevision', 'groupRevision', 'ordersOmitted', 'orderCount', 'ordersComplete'])

export type OrderMutation =
  | { op: 'upsertOrder'; groupId: string; group?: GroupBuyGroup; order: GroupBuyOrder }
  | { op: 'deleteOrder'; orderId: string }
  | { op: 'patchGroup'; groupId: string; fields: Record<string, unknown> }
  | { op: 'createGroup'; group: GroupBuyGroup }
  | { op: 'deleteGroup'; groupId: string }

export type GroupDiff = {
  mutations: OrderMutation[]
  orderRevisions: Record<string, string>
  groupRevisions: Record<string, string>
}

export type SaveResult = {
  dataRevision?: string
  orderRevisions?: Record<string, string>
  groupRevisions?: Record<string, string>
  writes?: Array<{ orderId?: string; groupId?: string; mode?: string; rows?: number }>
  rollups?: Array<{ groupId: string; orderCount?: number; totalTwd?: number }>
}

/** 儲存前這個畫面手上的清單，用來算出「這次增刪了哪些項目」。 */
export type SaveBaseLists = {
  paymentReports?: CustomerPaymentReport[]
  consolidationShipments?: ConsolidationShipment[]
}

function canonical(value: unknown): string {
  if (value === null || value === undefined) return 'null'
  if (typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  const record = value as Record<string, unknown>
  return `{${Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`)
    .join(',')}}`
}

function same(a: unknown, b: unknown) {
  return canonical(a) === canonical(b)
}

function orderValue(order: GroupBuyOrder) {
  const copy = { ...order } as Record<string, unknown>
  delete copy.orderRevision
  return copy
}

function withoutMeta(group: GroupBuyGroup): GroupBuyGroup {
  const copy = { ...group } as Record<string, unknown>
  delete copy.groupRevision
  delete copy.ordersOmitted
  delete copy.orderCount
  delete copy.ordersComplete
  copy.orders = (group.orders || []).map((order) => orderValue(order))
  return copy as unknown as GroupBuyGroup
}

function orderHomes(groups: GroupBuyGroup[]) {
  const homes = new Map<string, { groupId: string; order: GroupBuyOrder }>()
  for (const group of groups) {
    for (const order of group.orders || []) homes.set(order.id, { groupId: group.id, order })
  }
  return homes
}

/** 依 id 比出清單這次增刪了什麼。沒有變動時回傳 undefined。 */
export function diffListOps<T extends { id: string }>(base: T[] | undefined, next: T[] | undefined): ListOps<T> | undefined {
  if (!base || !next) return undefined
  const before = new Map(base.map((item) => [item.id, item]))
  const after = new Set(next.map((item) => item.id))
  const remove = base.filter((item) => !after.has(item.id)).map((item) => item.id)
  const upsert = next.filter((item) => !same(before.get(item.id), item))
  if (!remove.length && !upsert.length) return undefined
  return { ...(remove.length ? { remove } : {}), ...(upsert.length ? { upsert } : {}) }
}

/**
 * 新後端：把兩份清單的差異變成局部更新。任何改動都能表示，所以一定有結果。
 * 只會點名有改的團與客訂；畫面上沒有的團、只有標頭的已結束團的客訂，都不會被動到。
 */
function diffScoped(baseGroups: GroupBuyGroup[], nextGroups: GroupBuyGroup[]): GroupDiff {
  const base = new Map(baseGroups.map((group) => [group.id, group]))
  const next = new Map(nextGroups.map((group) => [group.id, group]))
  const baseHomes = orderHomes(baseGroups)
  const nextHomes = orderHomes(nextGroups)
  const mutations: OrderMutation[] = []
  const orderRevisions: Record<string, string> = {}
  const groupRevisions: Record<string, string> = {}

  for (const [groupId, nextGroup] of next) {
    const baseGroup = base.get(groupId)
    if (!baseGroup) {
      if (nextGroup.ordersOmitted) continue
      mutations.push({ op: 'createGroup', group: withoutMeta(nextGroup) })
      continue
    }

    const fields: Record<string, unknown> = {}
    for (const key of new Set([...Object.keys(baseGroup), ...Object.keys(nextGroup)])) {
      if (GROUP_META.has(key) || !PATCHABLE.has(key)) continue
      const after = (nextGroup as Record<string, unknown>)[key]
      // 表單沒帶的欄位（undefined）視為沒改，不會把原本的值清掉。
      if (after === undefined) continue
      if (same((baseGroup as Record<string, unknown>)[key], after)) continue
      fields[key] = after
    }
    if (Object.keys(fields).length) {
      mutations.push({ op: 'patchGroup', groupId, fields })
      groupRevisions[groupId] = String(baseGroup.groupRevision ?? '0')
    }

    // 只有標頭的團沒有載入客訂，空的 orders 不代表客訂被刪掉。
    if (baseGroup.ordersOmitted || nextGroup.ordersOmitted) continue

    const baseOrders = new Map((baseGroup.orders || []).map((order) => [order.id, order]))
    const nextOrders = new Map((nextGroup.orders || []).map((order) => [order.id, order]))
    for (const [orderId, baseOrder] of baseOrders) {
      // 還在別的團裡＝移團，由目的團那邊送一筆 upsertOrder 就好。
      if (nextOrders.has(orderId) || nextHomes.has(orderId)) continue
      mutations.push({ op: 'deleteOrder', orderId })
      orderRevisions[orderId] = String(baseOrder.orderRevision ?? '0')
    }
    for (const [orderId, nextOrder] of nextOrders) {
      const known = baseOrders.get(orderId) || baseHomes.get(orderId)?.order
      if (baseOrders.has(orderId) && same(orderValue(known as GroupBuyOrder), orderValue(nextOrder))) continue
      orderRevisions[orderId] = String(known?.orderRevision ?? '0')
      mutations.push({ op: 'upsertOrder', groupId, order: nextOrder })
    }
  }

  for (const [groupId, baseGroup] of base) {
    if (next.has(groupId)) continue
    mutations.push({ op: 'deleteGroup', groupId })
    groupRevisions[groupId] = String(baseGroup.groupRevision ?? '0')
  }

  // 建團要排在把客訂移進去之前；刪團排最後，移走的客訂才不會跟著被刪。
  const rank = { createGroup: 0, patchGroup: 1, upsertOrder: 2, deleteOrder: 3, deleteGroup: 4 } as const
  mutations.sort((a, b) => rank[a.op] - rank[b.op])
  // 新團自己帶著客訂；那些客訂如果是從別團移來的，要用原本的版本。
  for (const mutation of mutations) {
    if (mutation.op !== 'createGroup') continue
    const moved = (mutation.group.orders || []).filter((order) => baseHomes.has(order.id))
    if (!moved.length) continue
    mutation.group = { ...mutation.group, orders: (mutation.group.orders || []).filter((order) => !baseHomes.has(order.id)) }
    for (const order of moved) {
      orderRevisions[order.id] = String(baseHomes.get(order.id)?.order.orderRevision ?? '0')
      mutations.push({ op: 'upsertOrder', groupId: mutation.group.id, order })
    }
  }
  mutations.sort((a, b) => rank[a.op] - rank[b.op])
  return { mutations, orderRevisions, groupRevisions }
}

/**
 * 舊後端：局部更新只支援改客訂與共用欄。其他改動回傳 null，改走整份儲存。
 * 會讓某一團沒有任何客訂的改動（刪最後一筆、移團）在舊後端會讓整個團消失，也一律走整份儲存。
 */
function diffLegacy(baseGroups: GroupBuyGroup[], nextGroups: GroupBuyGroup[]): GroupDiff | null {
  const base = new Map(baseGroups.map((group) => [group.id, group]))
  const next = new Map(nextGroups.map((group) => [group.id, group]))
  if (base.size !== next.size) return null
  for (const id of base.keys()) if (!next.has(id)) return null

  const baseHomes = orderHomes(baseGroups)
  const mutations: OrderMutation[] = []
  const orderRevisions: Record<string, string> = {}
  const groupRevisions: Record<string, string> = {}

  for (const [groupId, nextGroup] of next) {
    const baseGroup = base.get(groupId)
    if (!baseGroup) return null

    const fields: Record<string, unknown> = {}
    for (const key of new Set([...Object.keys(baseGroup), ...Object.keys(nextGroup)])) {
      if (GROUP_META.has(key)) continue
      const before = (baseGroup as Record<string, unknown>)[key]
      const after = (nextGroup as Record<string, unknown>)[key]
      if (same(before, after)) continue
      if (!SHARED.has(key)) return null
      fields[key] = after
    }
    if (Object.keys(fields).length) {
      mutations.push({ op: 'patchGroup', groupId, fields })
      groupRevisions[groupId] = String(baseGroup.groupRevision ?? '0')
    }

    const baseOrders = new Map((baseGroup.orders || []).map((order) => [order.id, order]))
    const nextOrders = new Map((nextGroup.orders || []).map((order) => [order.id, order]))
    if (baseOrders.size > 0 && nextOrders.size === 0) return null

    for (const [orderId, baseOrder] of baseOrders) {
      if (nextOrders.has(orderId)) continue
      mutations.push({ op: 'deleteOrder', orderId })
      orderRevisions[orderId] = String(baseOrder.orderRevision ?? '0')
    }
    for (const [orderId, nextOrder] of nextOrders) {
      const baseOrder = baseOrders.get(orderId)
      if (baseOrder) {
        if (same(orderValue(baseOrder), orderValue(nextOrder))) continue
        orderRevisions[orderId] = String(baseOrder.orderRevision ?? '0')
      } else {
        if (baseHomes.has(orderId)) return null
        orderRevisions[orderId] = '0'
      }
      mutations.push({ op: 'upsertOrder', groupId, order: nextOrder })
    }
  }

  return { mutations, orderRevisions, groupRevisions }
}

/**
 * 比出最近一次從後端拿到的清單與編輯後清單的差異。
 * scoped 省略時依目前後端的等級決定。舊後端遇到它不支援的改動會回傳 null。
 */
export function diffGroups(
  baseGroups: GroupBuyGroup[],
  nextGroups: GroupBuyGroup[],
  scoped = backendSupportsScopedSave(),
): GroupDiff | null {
  return scoped ? diffScoped(baseGroups, nextGroups) : diffLegacy(baseGroups, nextGroups)
}

function groupsForFullSave(baseGroups: GroupBuyGroup[], nextGroups: GroupBuyGroup[]): GroupBuyGroup[] {
  const endedBase = new Map(
    baseGroups
      .filter((group) => normalizeGroupStatus(group.status) === '已結束')
      .map((group) => [group.id, JSON.stringify(group)]),
  )
  return nextGroups.filter((group) => {
    if (normalizeGroupStatus(group.status) !== '已結束') return true
    return endedBase.get(group.id) !== JSON.stringify(group)
  })
}

/**
 * extras 是畫面目前的付款回報、集運單、匯率與顧客頁設定。
 *   新後端：只送 mutations 與清單的增刪；匯率與顧客頁設定不會跟著團務一起送。
 *   舊後端：沿用原本的整份儲存格式。
 */
export function buildGroupSavePayload(
  baseGroups: GroupBuyGroup[],
  nextGroups: GroupBuyGroup[],
  extras: Record<string, unknown>,
  baseLists: SaveBaseLists = {},
): { payload: GroupBuySavePayload; mutationMode: boolean } {
  if (backendSupportsScopedSave()) {
    const diff = diffScoped(baseGroups, nextGroups)
    const paymentReportOps = diffListOps(baseLists.paymentReports, extras.paymentReports as CustomerPaymentReport[] | undefined)
    const consolidationShipmentOps = diffListOps(
      baseLists.consolidationShipments,
      extras.consolidationShipments as ConsolidationShipment[] | undefined,
    )
    return {
      payload: {
        mutations: diff.mutations,
        orderRevisions: diff.orderRevisions,
        groupRevisions: diff.groupRevisions,
        ...(paymentReportOps ? { paymentReportOps } : {}),
        ...(consolidationShipmentOps ? { consolidationShipmentOps } : {}),
      },
      mutationMode: true,
    }
  }

  const diff = diffLegacy(baseGroups, nextGroups)
  const removedGroupIds = baseGroups
    .filter((group) => !nextGroups.some((item) => item.id === group.id))
    .map((group) => group.id)
  const base: Record<string, unknown> = { ...extras, removedGroupIds }
  delete base.groups
  delete base.mutations
  delete base.orderRevisions
  delete base.groupRevisions
  if (!diff) {
    return { payload: { ...base, groups: groupsForFullSave(baseGroups, nextGroups) } as GroupBuySavePayload, mutationMode: false }
  }
  return {
    payload: {
      ...base,
      mutations: diff.mutations,
      orderRevisions: diff.orderRevisions,
      groupRevisions: diff.groupRevisions,
    } as GroupBuySavePayload,
    mutationMode: true,
  }
}

export function applySavedRevisions(groups: GroupBuyGroup[], result: SaveResult | null | undefined): GroupBuyGroup[] {
  if (!result) return groups
  const orderMap = result.orderRevisions || {}
  const groupMap = result.groupRevisions || {}
  return groups.map((group) => ({
    ...group,
    groupRevision: groupMap[group.id] != null ? String(groupMap[group.id]) : group.groupRevision,
    orders: (group.orders || []).map((order) => ({
      ...order,
      orderRevision: orderMap[order.id] != null ? String(orderMap[order.id]) : order.orderRevision,
    })),
  }))
}
