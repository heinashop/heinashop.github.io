/**
 * 由 gas/*.gs 產生 src/business.mjs。
 *
 *   node build-business.mjs          重新產生
 *   node build-business.mjs --check  只檢查是否與 gas/ 一致（測試與 CI 用），不一致時結束碼 1
 *
 * 商業邏輯只改 gas/*.gs。這個檔案與 src/business.mjs 都不要手動改規則，
 * 否則 Apps Script 與 Cloudflare 兩邊的行為又會分開。
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { assertProductionSafe, productionSource, sourceHashes } from '../../scripts/gas-sources.mjs'

/** OnOpen.gs 是試算表選單，Worker 用不到。 */
const FILES = ['Secrets.gs', 'GroupBuy.gs', 'GroupStore.gs', 'HeinaSafety.gs', 'Ledger.gs', 'Preorder.gs', 'SystemHub.gs', 'Storefront.gs', 'Web.gs']

function replaceOnce(source, from, to, label) {
  const first = source.indexOf(from)
  if (first < 0 || source.indexOf(from, first + 1) >= 0) throw new Error(`找不到唯一的替換位置：${label}`)
  return source.slice(0, first) + to + source.slice(first + from.length)
}

/** Worker 與 Apps Script 不同的地方只有這幾處，全部列在這裡。 */
function adapt(name, source) {
  if (name === 'Web.gs') {
    // doGet / doPost / HtmlService 是 Apps Script 的網頁進入點；Worker 自己處理 HTTP。
    const start = source.indexOf('function heinaIsPublicAction_')
    if (start < 0) throw new Error('Web.gs 找不到 heinaIsPublicAction_')
    return source.slice(start)
  }
  if (name === 'Secrets.gs') {
    return replaceOnce(
      source,
      '請到 Apps Script → 專案設定 → 指令碼屬性，新增 HEINA_ADMIN_PASSWORD 後重新部署 Web App。',
      '請在後端設定 HEINA_ADMIN_PASSWORD。',
      'Secrets.gs 管理密碼提示',
    )
  }
  if (name === 'Ledger.gs') {
    // 唯讀驗收模式不建立初始行程。
    return replaceOnce(
      source,
      '  if (!currentTripId) {',
      '  if (!currentTripId && services.writesEnabled !== false) {',
      'Ledger.gs 初始行程',
    )
  }
  return source
}

export function buildBusinessModule() {
  const body = FILES.map((name) => `// ---- ${name} ----\n${adapt(name, productionSource(name))}`).join('\n')
  assertProductionSafe(body, 'Cloudflare business.mjs')
  for (const marker of ['HtmlService', 'ContentService', 'SpreadsheetApp.getUi']) {
    if (body.includes(marker)) throw new Error(`Worker 用不到 Apps Script 的 ${marker}，請確認來源`)
  }
  return (
    '// 由 backend/cloudflare/build-business.mjs 從 gas/*.gs 產生。不要直接修改這個檔案。\n' +
    '// 要改商業邏輯請改 gas/*.gs，再執行 npm run build:business。\n' +
    'export function createBusiness(services) {\n' +
    'const { SpreadsheetApp, PropertiesService, CacheService, LockService, Utilities, Session } = services;\n' +
    body +
    '\nreturn { dispatch: req => unifiedApi(JSON.stringify(req)), authorized: req => heinaIsPublicAction_(req.module, req.action) || heinaAdminTokenValid_(req.adminToken) };\n' +
    '}\n'
  )
}

export function buildManifest() {
  return (
    JSON.stringify(
      { note: 'gas/*.gs 的雜湊，產生 business.mjs 時記錄。不含私人資料。', sha256: sourceHashes(FILES) },
      null,
      2,
    ) + '\n'
  )
}

const here = fileURLToPath(new URL('.', import.meta.url))
const businessPath = here + 'src/business.mjs'
const manifestPath = here + 'source-manifest.json'

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const next = buildBusinessModule()
  if (process.argv.includes('--check')) {
    const current = existsSync(businessPath) ? readFileSync(businessPath, 'utf8').replace(/\r\n/g, '\n') : ''
    if (current !== next) {
      console.error('src/business.mjs 與 gas/*.gs 不一致。請在 backend/cloudflare 執行 npm run build:business。')
      process.exit(1)
    }
    console.log('src/business.mjs 與 gas/*.gs 一致。')
  } else {
    writeFileSync(businessPath, next)
    writeFileSync(manifestPath, buildManifest())
    console.log(`已由 ${FILES.length} 個 gas 檔案產生 src/business.mjs。`)
  }
}
