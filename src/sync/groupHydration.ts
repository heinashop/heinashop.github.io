import type { UnifiedClient } from '../api/client'
import type { GroupBuyAppData, GroupBuyGroup } from '../api/types'
import type { SheetSlice } from './sheetSync'

/** 清單裡有沒有只載入標頭的團（已結束的團）。 */
export function hasGroupHeaders(groups: GroupBuyGroup[]) {
  return groups.some((group) => group.ordersOmitted)
}

/** 把指定的團整團讀回來（含客訂、圖片、說明）。結果用 mergeSliceGroups 併進清單。 */
export function fetchFullGroups(api: UnifiedClient, groupIds: string[]): Promise<SheetSlice> {
  return api.call<SheetSlice>({ module: 'groupbuy', action: 'fetchSlice', payload: { groupIds, orderIds: [] } })
}

/** 一次把所有已結束的團整團讀回來，給匯出、匯入這類需要完整清單的功能用。 */
export async function fetchEndedGroups(api: UnifiedClient): Promise<SheetSlice> {
  const data = await api.call<GroupBuyAppData>({
    module: 'groupbuy',
    action: 'getAppData',
    payload: { groupScope: 'ended', fresh: true },
  })
  return {
    dataRevision: String(data.dataRevision ?? '0'),
    groups: (data.groups || []).map((group) => ({ ...group, ordersComplete: true })),
  }
}
