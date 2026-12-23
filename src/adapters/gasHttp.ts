import type { UnifiedClient } from '../api/client'
import type { GroupBuyAppData, UnifiedRequest } from '../api/types'
import { attachAdminToken } from '../auth/attachAdminToken'
import { gasWebAppUrl, hasRemoteGas } from '../config/gasEndpoint'
import { backendSupportsScopedSave, noteBackendLevel } from '../sync/backendLevel'
import { mergeSliceGroups, noteAppliedRevision, noteOwnSave, type SheetSlice } from '../sync/sheetSync'

export { hasRemoteGas }

type GasEnvelope<T> = {
  ok?: boolean
  result?: T
  error?: string
}

function unwrap<T>(data: unknown): T {
  if (!data || typeof data !== 'object') {
    throw new Error('Apps Script 回應無效')
  }
  const env = data as GasEnvelope<T>
  if (env.ok === false) throw new Error(env.error || 'Apps Script 錯誤')
  if (env.ok === true && 'result' in env) return env.result as T
  return data as T
}

function parseEnvelope<T>(text: string): T {
  const trimmed = text.replace(/^\)\]\}',?\s*/, '').trim()
  if (!trimmed || trimmed.startsWith('<')) {
    throw new Error('Apps Script 回傳了網頁而不是資料。請確認 Web App 已重新部署，且存取權為「任何人」。')
  }
  let data: unknown
  try {
    data = JSON.parse(trimmed)
  } catch {
    throw new Error('Apps Script 回應不是 JSON')
  }
  return unwrap<T>(data)
}

async function postCall<T>(url: string, req: UnifiedRequest): Promise<T> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain;charset=utf-8' },
    body: JSON.stringify(req),
    redirect: 'follow',
    credentials: 'omit',
  })
  const text = await res.text()
  return parseEnvelope<T>(text)
}

function jsonpCall<T>(url: string, req: UnifiedRequest): Promise<T> {
  const payload = JSON.stringify(req)
  const callback = `heina_cb_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
  const joiner = url.includes('?') ? '&' : '?'
  const src = `${url}${joiner}callback=${encodeURIComponent(callback)}&payload=${encodeURIComponent(payload)}`
  if (src.length > 7000) {
    return Promise.reject(
      new Error('跨網域要求過大，且 POST 被瀏覽器擋住。請確認 Apps Script 部署為「任何人」可存取後再試。'),
    )
  }
  return new Promise((resolve, reject) => {
    const w = window as unknown as Record<string, unknown>
    const script = document.createElement('script')
    const timer = window.setTimeout(() => {
      cleanup()
      reject(new Error('Apps Script 回應逾時'))
    }, 45000)
    function cleanup() {
      window.clearTimeout(timer)
      delete w[callback]
      script.remove()
    }
    w[callback] = (data: unknown) => {
      cleanup()
      try {
        resolve(unwrap<T>(data))
      } catch (e) {
        reject(e instanceof Error ? e : new Error(String(e)))
      }
    }
    script.onerror = () => {
      cleanup()
      reject(new Error('無法連線 Apps Script'))
    }
    script.src = src
    document.head.appendChild(script)
  })
}

function shouldTryJsonp(err: unknown): boolean {
  if (err instanceof TypeError) return true
  const msg = err instanceof Error ? err.message : String(err)
  return /failed to fetch|network|cors|load failed/i.test(msg)
}

/**
 * JSONP puts the request into the URL. Only public, read-only actions are
 * allowed to fall back to it; credentials, PINs and payment data must use POST.
 */
export function canUseJsonp(req: UnifiedRequest): boolean {
  if (req.adminToken) return false
  if (req.module !== 'groupbuy') return false
  return (
    req.action === 'publicRevision' ||
    req.action === 'publicBootstrap' ||
    req.action === 'listPublicGroups'
  )
}

const APP_DATA_MUTATIONS = new Set([
  'saveAppData',
  'saveBankJournal',
  'deleteBankJournalRows',
  'restoreBankJournalRows',
  'syncPortalLookupCustomers',
  'confirmPaymentReport',
  'deletePaymentReport',
  'revertPaymentReport',
  'updatePaymentReportLineFlags',
  'supplementPaymentReport',
  'importDataPack',
  'changeLookupPin',
])

type AppDataCache = { revision: string; data: GroupBuyAppData }

let appDataCache: AppDataCache | null = null
let endedDataCache: AppDataCache | null = null
let allDataCache: AppDataCache | null = null
let lastDataRevision: string | null = null
const appDataFlights = new Map<string, Promise<GroupBuyAppData>>()
let publicGroupsCache: { at: number; data: unknown } | null = null
let mutationFlight = false
/** 後端還沒更新到支援「已結束的團回標頭」時為 true。 */
let legacyBackend = false
/**
 * 最近一次讀取團務資料失敗時為 true。
 * 畫面上的清單此時可能是空的或不完整；在重新讀到資料之前不送出儲存，
 * 以免把沒讀到的畫面當成「現在的資料」寫回去（2026-12-15 整批團務消失的原因）。
 */
let appDataReadFailed = false

export { backendSupportsScopedSave }

function payloadRecord(payload: unknown): Record<string, unknown> | null {
  if (!payload || typeof payload !== 'object') return null
  return payload as Record<string, unknown>
}

function groupScopeOf(payload: unknown): 'active' | 'ended' | 'all' {
  const scope = String(payloadRecord(payload)?.groupScope || '')
  if (scope === 'ended' || scope === 'all') return scope
  return 'active'
}

function cacheFor(scope: 'active' | 'ended' | 'all'): AppDataCache | null {
  if (scope === 'ended') return endedDataCache
  if (scope === 'all') return allDataCache
  return appDataCache
}

function storeCache(scope: 'active' | 'ended' | 'all', cache: AppDataCache) {
  if (scope === 'ended') endedDataCache = cache
  else if (scope === 'all') allDataCache = cache
  else appDataCache = cache
}

/** 讓下一次讀取重新向後端要資料。 */
export function invalidateAppData() {
  appDataCache = null
  endedDataCache = null
  allDataCache = null
  appDataFlights.clear()
  publicGroupsCache = null
}

/**
 * 把背景同步的結果併進一般讀取的快取。
 * 「全部」與「已結束」兩份快取直接丟掉，下次要用時重讀，不留一份沒跟上的舊資料給整份儲存用。
 */
export function mergeCachedSlice(slice: SheetSlice) {
  if (slice.dataRevision != null) {
    lastDataRevision = String(slice.dataRevision)
    noteAppliedRevision(lastDataRevision)
  }
  endedDataCache = null
  allDataCache = null
  publicGroupsCache = null
  if (!appDataCache) return
  const data = appDataCache.data
  if (slice.groups || slice.missingGroupIds || slice.missingOrderIds) {
    data.groups = mergeSliceGroups(data.groups || [], slice)
  }
  if (slice.paymentReports) data.paymentReports = slice.paymentReports as GroupBuyAppData['paymentReports']
  if (slice.bankJournal) data.bankJournal = slice.bankJournal as GroupBuyAppData['bankJournal']
  if (slice.consolidationShipments) {
    data.consolidationShipments = slice.consolidationShipments as GroupBuyAppData['consolidationShipments']
  }
  appDataCache = { revision: lastDataRevision || appDataCache.revision, data }
}

export function createGasHttpClient(options?: {
  url: string
  send: <T>(url: string, req: UnifiedRequest) => Promise<T>
  allowJsonp: boolean
}): UnifiedClient {
  const url = options?.url || gasWebAppUrl()
  const send = options?.send || postCall
  return {
    async call<T>(req: UnifiedRequest): Promise<T> {
      if (!url) throw new Error('尚未設定 VITE_GAS_URL')
      const readApp = req.module === 'groupbuy' && req.action === 'getAppData'
      let bodyReq = attachAdminToken(req)
      if (readApp) {
        const pl = payloadRecord(bodyReq.payload) || {}
        if (pl.groupScope !== 'active' && pl.groupScope !== 'ended' && pl.groupScope !== 'all') {
          bodyReq = { ...bodyReq, payload: { ...pl, groupScope: 'active' } }
        }
        const asked = payloadRecord(bodyReq.payload) || {}
        if (asked.groupScope === 'active') {
          // 新後端：已結束的團也回標頭，管理畫面才不會整團看不到。
          // 舊後端不認得這個參數，會把已結束的團整個略過，所以改成讀全部。
          bodyReq = {
            ...bodyReq,
            payload: legacyBackend ? { ...asked, groupScope: 'all' } : { ...asked, endedHeaders: true },
          }
        }
      }
      const scope = groupScopeOf(bodyReq.payload)
      const fresh = Boolean(payloadRecord(bodyReq.payload)?.fresh)
      const publicList = req.module === 'groupbuy' && req.action === 'listPublicGroups'
      const mutate = req.module === 'groupbuy' && APP_DATA_MUTATIONS.has(req.action)
      const cached = cacheFor(scope)

      if (readApp && !fresh && cached) return cached.data as T
      if (readApp && !fresh && appDataFlights.has(scope)) return appDataFlights.get(scope) as Promise<T>
      if (publicList && publicGroupsCache && Date.now() - publicGroupsCache.at < 60_000) {
        return publicGroupsCache.data as T
      }
      if (mutate && mutationFlight) {
        throw new Error('上一筆儲存還沒完成，請稍候再按')
      }
      if (mutate && req.action === 'saveAppData' && appDataReadFailed) {
        throw new Error('資料沒有讀取成功，為避免蓋掉試算表上的資料，請重新整理頁面後再儲存')
      }

      if (mutate) {
        // 整份儲存若是從剛讀回來的資料組出來的，呼叫端會自己帶那份資料的版本。
        const own = payloadRecord(bodyReq.payload)?.dataRevision
        const revision = own != null && String(own) !== '' ? String(own) : lastDataRevision || appDataCache?.revision || ''
        if (!revision) throw new Error('缺少資料版本，請重新載入後再儲存')
        bodyReq = {
          ...bodyReq,
          payload: { ...(payloadRecord(bodyReq.payload) || {}), dataRevision: revision },
        }
      }
      if (mutate) mutationFlight = true

      const run = (async () => {
        try {
          let data: T
          try {
            data = await send<T>(url, bodyReq)
          } catch (err) {
            if (options?.allowJsonp === false || !canUseJsonp(bodyReq) || !shouldTryJsonp(err)) throw err
            data = await jsonpCall<T>(url, bodyReq)
          }
          if (readApp && scope === 'active' && !legacyBackend && Number((data as GroupBuyAppData).apiLevel || 0) < 2) {
            // 後端還是舊版：它剛才沒有回傳已結束的團。記下來，改讀全部再回傳。
            legacyBackend = true
            noteBackendLevel(0)
            data = await send<T>(url, {
              ...bodyReq,
              payload: { ...(payloadRecord(bodyReq.payload) || {}), groupScope: 'all', endedHeaders: undefined },
            })
          }
          if (readApp) {
            const packed = data as GroupBuyAppData
            if (Number(packed.apiLevel || 0) >= 2) {
              legacyBackend = false
              noteBackendLevel(packed.apiLevel)
            }
            const incomingRevision = String(packed.dataRevision ?? '0')
            const knownRevision = lastDataRevision
            const stale =
              knownRevision != null &&
              Number.isFinite(Number(incomingRevision)) &&
              Number.isFinite(Number(knownRevision)) &&
              Number(incomingRevision) < Number(knownRevision)
            if (stale) {
              const known = cacheFor(scope)
              if (known) return known.data as T
              const retry = await send<T>(url, bodyReq)
              const retryPacked = retry as GroupBuyAppData
              const retryRevision = String(retryPacked.dataRevision ?? '0')
              if (Number(retryRevision) < Number(knownRevision || '0')) {
                throw new Error('伺服器回傳的資料版本較舊，請重新載入')
              }
              lastDataRevision = retryRevision
              noteAppliedRevision(lastDataRevision)
              storeCache(scope, { revision: lastDataRevision, data: retryPacked })
              return retry
            }
            lastDataRevision = incomingRevision
            noteAppliedRevision(lastDataRevision)
            storeCache(scope, { revision: lastDataRevision, data: packed })
            appDataReadFailed = false
          }
          if (publicList) publicGroupsCache = { at: Date.now(), data }
          if (mutate) {
            const saved = data as { dataRevision?: string }
            if (saved && saved.dataRevision != null) {
              lastDataRevision = String(saved.dataRevision)
              // 背景同步的進度只在「剛好接著上一版」時才往前。
              // 中間如果夾著別的畫面的變更，留給下一次同步把那幾版補回來，不能直接跳過。
              noteOwnSave(lastDataRevision)
            }
            invalidateAppData()
          }
          return data
        } catch (err) {
          if (readApp) appDataReadFailed = true
          throw err
        } finally {
          if (mutate) mutationFlight = false
          if (readApp) appDataFlights.delete(scope)
        }
      })()

      if (readApp && !fresh) appDataFlights.set(scope, run as Promise<GroupBuyAppData>)
      return run
    },
  }
}
