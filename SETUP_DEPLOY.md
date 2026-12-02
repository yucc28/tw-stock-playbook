# 部署、Google 登入與試算表自動同步指南

**重點摘要**

* 本專案採「GitHub Pages 公開靜態前端 ＋ Firebase Auth 單人白名單 ＋ Firestore 雲端同步 ＋ Google Sheets API v4 直連擷取」架構，任何個人財務數字與試算表網址皆不寫入 Git 倉庫。
* 線上網址：https://yucc28.github.io/tw-stock-playbook/

## 1. 站內自動擷取 Google 試算表流程

1. 開啟線上網站並點擊右上角 **Google 登入**（授權 `spreadsheets.readonly` 唯讀權限，若出現「未驗證的應用程式」提醒，點選「進階」即可放行自己建立的專案）。
2. 進入 **資產與風控** 頁籤，在「試算表來源設定」貼上你的 Google 試算表網址或 ID（僅儲存在你的 Firestore 個人空間，不進 Git 程式碼）。
3. 之後每次更新 Google 試算表後，只要在網站上點擊 **「一鍵同步 Google 試算表」**（或每次重新登入時自動觸發背景同步），系統就會直接從 Google Sheets 讀取最新數據、重算維持率並存入 Firestore，完全不需再手動執行本機腳本或上傳 JSON 檔。

## 2. 備援同步方式（離線 JSON 匯入）

若在沒有網路 OAuth 的本機環境檢視，仍可執行：

`python c:\Antigravity\tw-stock-playbook\sync_assets.py`

產生 `local_assets_seed.json`（已被 `.gitignore` 排除），再於網站使用次要備援按鈕匯入。
