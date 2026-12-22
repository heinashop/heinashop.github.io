export type SyncState = 'idle' | 'syncing' | 'error' | 'conflict' | 'paused'

export type SheetChange = {
  rev: string
  orderIds?: string[]
  groupIds?: string[]
  removedGroupIds?: string[]
  /** 無法逐筆列出的變更，其他畫面要整份重讀。 */
  full?: boolean
  at?: number
}

type SliceGroup = {
  id: string
  orders?: Array<{ id: string }>
  /** 這個團的客訂完整回傳了，整團換掉（別的畫面刪掉的客訂才會跟著消失）。 */
  ordersComplete?: boolean
  /** 只有標頭，沒有載入客訂。 */
  ordersOmitted?: boolean
}

export type SheetSlice = {
  dataRevision: string
  groups?: SliceGroup[]
  /** 已經不存在的團與客訂，畫面跟著拿掉。 */
  missingGroupIds?: string[]
  missingOrderIds?: string[]
  /** groups 是完整清單，整份換掉（別的畫面做了無法逐筆列出的改動時）。 */
  replaceAll?: boolean
  paymentReports?: unknown[]
  bankJournal?: unknown[]
  consolidationShipments?: unknown[]
}

function stripSliceFlags<T extends SliceGroup>(group: T): T {
  if (!group.ordersComplete) return group
  const copy = { ...group }
  delete copy.ordersComplete
  return copy
}

/**
 * 把背景同步拿到的資料併進畫面上的清單。
 *   整團回傳（ordersComplete）或畫面上原本沒有的團：整團換掉。
 *   只回傳幾筆客訂：更新那幾筆，其他客訂不動。
 *   畫面上只有標頭的已結束團：只更新團的欄位，不把零星客訂塞進去。
 */
export function mergeSliceGroups<T extends SliceGroup>(prev: T[], slice: SheetSlice): T[] {
  const incoming = (slice.groups || []) as T[]
  if (slice.replaceAll) return incoming.map(stripSliceFlags)
  const map = new Map<string, T>(prev.map((group) => [group.id, group]))
  for (const group of incoming) {
    const current = map.get(group.id)
    if (!current || group.ordersComplete) {
      map.set(group.id, stripSliceFlags(group))
      continue
    }
    if (current.ordersOmitted) {
      map.set(group.id, { ...current, ...group, orders: current.orders || [], ordersOmitted: true } as T)
      continue
    }
    const orders = [...(current.orders || [])]
    for (const order of group.orders || []) {
      const index = orders.findIndex((item) => item.id === order.id)
      if (index >= 0) orders[index] = { ...orders[index], ...order }
      else orders.push(order)
    }
    map.set(group.id, { ...current, ...group, orders } as T)
  }
  for (const id of slice.missingGroupIds || []) map.delete(id)
  let list = [...map.values()]
  const goneOrders = new Set(slice.missingOrderIds || [])
  if (goneOrders.size) {
    list = list.map((group) =>
      (group.orders || []).some((order) => goneOrders.has(order.id))
        ? ({ ...group, orders: (group.orders || []).filter((order) => !goneOrders.has(order.id)) } as T)
        : group,
    )
  }
  return list
}

/** @deprecated 改用 mergeSliceGroups，才會處理被刪掉的團與客訂。 */
export function mergeGroupList<T extends SliceGroup>(prev: T[], incoming: T[]): T[] {
  return mergeSliceGroups(prev, { dataRevision: '0', groups: incoming })
}

let editing = false
let appliedRevision = 0
let ticket = 0

export function setSheetEditing(value: boolean) {
  editing = value
  window.dispatchEvent(new CustomEvent('heina-sync-status', { detail: { state: value ? 'paused' : 'idle', message: value ? '有未儲存的修改，暫停背景同步' : '' } }))
}

export function isSheetEditing() {
  return editing
}

export function noteAppliedRevision(revision: string | number | null | undefined) {
  const next = Number(revision)
  if (!Number.isFinite(next)) return
  if (next >= appliedRevision) appliedRevision = next
}

/** 自己剛存完的版本。只有緊接在已同步的版本之後才算數。 */
export function noteOwnSave(revision: string | number | null | undefined) {
  const next = Number(revision)
  if (Number.isFinite(next) && next === appliedRevision + 1) appliedRevision = next
}

export function appliedRevisionNumber() {
  return appliedRevision
}

export function nextSyncTicket() {
  ticket += 1
  return ticket
}

export function isLatestTicket(value: number) {
  return value === ticket
}

const channel = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel('heina-sheet-sync') : null

export function publishSheetChange(slice: SheetSlice) {
  noteAppliedRevision(slice.dataRevision)
  channel?.postMessage(slice)
  window.dispatchEvent(new CustomEvent('heina-remote-change', { detail: slice }))
}

export function subscribeSheetChange(listener: (slice: SheetSlice) => void) {
  const onWindow = (event: Event) => {
    const slice = (event as CustomEvent<SheetSlice>).detail
    if (!slice || Number(slice.dataRevision) < appliedRevisionNumber()) return
    listener(slice)
  }
  const onChannel = (event: MessageEvent<SheetSlice>) => {
    const slice = event.data
    if (!slice || Number(slice.dataRevision) < appliedRevisionNumber()) return
    listener(slice)
  }
  window.addEventListener('heina-remote-change', onWindow)
  channel?.addEventListener('message', onChannel)
  return () => {
    window.removeEventListener('heina-remote-change', onWindow)
    channel?.removeEventListener('message', onChannel)
  }
}
