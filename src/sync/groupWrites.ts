import type { UnifiedClient } from '../api/client'
import type { GroupBuyAppData, GroupBuyGroup, GroupBuySavePayload, PortalConfig } from '../api/types'
import { backendSupportsScopedSave } from './backendLevel'
import { buildGroupSavePayload } from './groupSave'

const EMPTY_PORTAL: PortalConfig = { title: '', intro: '', websiteUrl: '', groupUrl: '', extraNote: '' }

function readEverything(api: UnifiedClient) {
  return api.call<GroupBuyAppData>({
    module: 'groupbuy',
    action: 'getAppData',
    payload: { groupScope: 'all', fresh: true },
  })
}

/**
 * 給不長期持有團務清單的頁面用（開團專區、顧客頁設定）：
 * 先向後端讀最新的資料，套用這次的修改，再存回去。
 * 不拿畫面上或快取裡可能已經過期的清單去存，別的分頁剛改的內容才不會被蓋回去。
 */
export async function saveGroupChange(
  api: UnifiedClient,
  change: (groups: GroupBuyGroup[]) => GroupBuyGroup[],
): Promise<GroupBuyGroup[]> {
  const data = await readEverything(api)
  const base = data.groups || []
  const next = change(base)
  const { payload } = buildGroupSavePayload(base, next, {
    exchangeRate: data.exchangeRate ?? 0.22,
    portalConfig: data.portalConfig,
  })
  await api.call({
    module: 'groupbuy',
    action: 'saveAppData',
    payload: { ...payload, dataRevision: data.dataRevision },
  })
  return next
}

/** 只改顧客頁設定（公告、連結、首頁釘選…），不碰團務與付款回報。 */
export async function savePortalConfig(
  api: UnifiedClient,
  update: (current: PortalConfig) => PortalConfig,
  exchangeRate?: number,
): Promise<PortalConfig> {
  const data = await readEverything(api)
  const portalConfig = update(data.portalConfig || EMPTY_PORTAL)
  const rate = exchangeRate ?? data.exchangeRate ?? 0.22
  const payload: GroupBuySavePayload = backendSupportsScopedSave()
    ? {
        mutations: [],
        orderRevisions: {},
        groupRevisions: {},
        settingsPatch: { portalConfig, ...(exchangeRate != null ? { exchangeRate } : {}) },
      }
    : // 舊後端只能整份存：用剛讀回來的完整清單，不送付款回報。
      { groups: data.groups || [], exchangeRate: rate, portalConfig }
  await api.call({
    module: 'groupbuy',
    action: 'saveAppData',
    payload: { ...payload, dataRevision: data.dataRevision },
  })
  return portalConfig
}
