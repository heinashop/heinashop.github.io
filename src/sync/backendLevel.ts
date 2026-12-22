/**
 * 後端支援的操作等級，由每次讀取的回應更新。
 * 2 以上：所有團務寫入都走局部更新（建團、刪團、任何團欄位），不會動到沒點名的團。
 * 小於 2（還沒更新的後端）：前端退回舊的整份儲存，並改成每次都讀完整清單。
 */
let level = 0

export function noteBackendLevel(value: unknown) {
  const n = Number(value)
  level = Number.isFinite(n) && n > 0 ? n : 0
}

export function backendLevel() {
  return level
}

export function backendSupportsScopedSave() {
  return level >= 2
}
