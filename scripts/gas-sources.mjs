/**
 * gas/*.gs 是後端唯一的原始碼。
 * Apps Script 部署包（deploy/apps-script-bundle/Code.gs）與 Cloudflare 後端
 * （backend/cloudflare/src/business.mjs）都由這裡產生，兩邊不會再各改各的。
 *
 * 這個檔只負責：讀檔、拿掉只在測試試算表用的程式、檢查正式版不該出現的內容。
 */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
export const gasDir = resolve(repoRoot, 'gas')

/** 正式版用到的檔案。函式宣告會提升，順序只影響閱讀。 */
export const PRODUCTION_FILES = [
  'Secrets.gs',
  'GroupBuy.gs',
  'GroupStore.gs',
  'HeinaSafety.gs',
  'Ledger.gs',
  'Preorder.gs',
  'OnOpen.gs',
  'SystemHub.gs',
  'Storefront.gs',
  'Web.gs',
]

const FORBIDDEN_TOKENS = [
  'HEINA_TEST_SHEET_ID_',
  'HEINA_TEST_MODE',
  'HEINA_FAIL_STEP',
  'HEINA_UI_',
  'gb_testFailStep_',
  'heinaBindTestGuard',
  'heinaSeedUi_',
  'heinaRunAcceptance_',
  'ld_setSpreadsheetIdForTests_',
  'runLedgerSmokeTest',
  'runSystemHubSmokeTest',
]

const REQUIRED_FUNCTIONS = [
  'unifiedApi',
  'gb_withDocumentLock_',
  'gb_fetchAllData_',
  'gb_fetchSlice_',
  'gb_performSave_',
  'gb_applyMutationsLocked_',
  'gb_applyFullSaveLocked_',
  'gb_flushOrderRows_',
  'gb_rawGroupCheck_',
  'gb_commitPaymentLocked_',
  'gb_submitPaymentReportLocked_',
  'gb_deleteBankJournalRows_',
]

function stripTopLevelFunction(source, name) {
  return source.replace(new RegExp(`^function ${name}\\([^\\n]*\\) \\{[\\s\\S]*?^\\}\\n?`, 'm'), '')
}

/** 測試用的「在這一步故意失敗」區塊，寫法固定是兩格縮排的 if (gb_testFailStep_() === '…') { … }。 */
function stripFailpoints(source) {
  return source.replace(/^  if \(gb_testFailStep_\(\) === '[^']+'\) \{[\s\S]*?^  \}\n/gm, '')
}

export function readGasFile(name) {
  return readFileSync(resolve(gasDir, name), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n')
}

/** 一個檔案的正式版內容（換行統一成 LF）。 */
export function productionSource(name) {
  let source = readGasFile(name)
  if (name === 'HeinaSafety.gs') {
    const start = source.indexOf('function gb_assertWritableSpreadsheet_()')
    const end = source.indexOf('\nfunction gb_demoClearHazard_(')
    if (start < 0 || end < 0) throw new Error('HeinaSafety.gs 找不到正式段落的起訖標記')
    source = stripTopLevelFunction(source.slice(start, end), 'gb_testFailStep_')
  }
  source = stripFailpoints(source)
  if (name === 'Ledger.gs') source = stripTopLevelFunction(source, 'ld_setSpreadsheetIdForTests_')
  if (name === 'SystemHub.gs') source = stripTopLevelFunction(source, 'runSystemHubSmokeTest')
  return source.trim() + '\n'
}

/** 正式版不能帶測試程式，也不能少了核心函式。 */
export function assertProductionSafe(body, label) {
  for (const token of FORBIDDEN_TOKENS) {
    if (body.includes(token)) throw new Error(`${label}：正式版裡還有測試用程式 ${token}`)
  }
  for (const name of REQUIRED_FUNCTIONS) {
    if (!body.includes(`function ${name}(`)) throw new Error(`${label}：缺少必要函式 ${name}`)
  }
  const seen = new Map()
  for (const match of body.matchAll(/^function ([A-Za-z0-9_]+)\(/gm)) {
    seen.set(match[1], (seen.get(match[1]) || 0) + 1)
  }
  const duplicated = [...seen].filter(([, count]) => count > 1).map(([name]) => name)
  if (duplicated.length) throw new Error(`${label}：函式重複定義 ${duplicated.join(', ')}`)
}

export function sourceHashes(files = PRODUCTION_FILES) {
  const out = {}
  for (const name of files) out[name] = createHash('sha256').update(readGasFile(name)).digest('hex')
  return out
}
