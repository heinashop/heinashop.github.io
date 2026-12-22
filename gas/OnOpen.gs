/** 試算表開啟時：建立選單（可手動執行初始化） */
function onOpen() {
  SpreadsheetApp.getUi()
    .createMenu('Heina Suite')
    .addItem('初始化分頁（團購／記帳／預購）', 'heinaSuiteSetupSheets')
    .addToUi();
}

function heinaSuiteSetupSheets() {
  gb_initSheets_();
  ld_ensureSheets_();
  po_ensureSheets_(SpreadsheetApp.getActiveSpreadsheet());
  shub_ensureSheets_();
  SpreadsheetApp.getUi().alert('已檢查並建立缺少的分頁與表頭（若已存在則保留）。');
}

