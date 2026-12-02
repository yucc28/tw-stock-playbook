# 部署、Google 登入與資產同步指南

**重點摘要**

* 本專案採「GitHub Pages 公開靜態前端 ＋ Firebase Auth 單人白名單 ＋ Firestore 雲端同步」架構，任何個人財務數字皆不寫入 Git 倉庫。
* Firebase 專案 `tw-stock-playbook-yucc` 與 Web App 組態已建立並寫入 `firebase-config.js`。

## 1. Firebase Console 一次性啟用（約 2 分鐘）

請開啟 [tw-stock-playbook-yucc 控制台](https://console.firebase.google.com/project/tw-stock-playbook-yucc/overview) 完成以下三項設定：

1. **啟用 Google 登入**：左側 `Build > Authentication > Sign-in method`，新增 `Google` 登入提供者並啟用。
2. **加入授權網域**：於 `Authentication > Settings > Authorized domains`，確認加入 `yucc28.github.io`（供 GitHub Pages 網域執行 Google 登入彈窗）。
3. **建立 Firestore 資料庫並部署安全規則**：於左側 `Build > Firestore Database` 建立資料庫（區域建議選 `asia-east1` 台灣），建立完成後於本機執行：
   `cmd /c npx.cmd -y firebase-tools@latest deploy --only firestore:rules --project tw-stock-playbook-yucc`

## 2. 從 Google 試算表更新個人資產紀錄

當你在 Google 試算表更新了持倉、還款或現金流後，於本機執行：

`python c:\Antigravity\tw-stock-playbook\sync_assets.py`

此指令會讀取最新試算表並產生本機檔 `local_assets_seed.json`（已被 `.gitignore` 排除，不會被推上 GitHub）。接著開啟網站登入 Google 後，在「資產與風控」頁籤點擊「更新匯入 JSON」即可將最新數字寫入雲端 Firestore。

## 3. GitHub Pages 上架

1. 於 GitHub（帳號 `yucc28`）建立公開倉庫 `tw-stock-playbook`。
2. 於 `c:\Antigravity\tw-stock-playbook` 執行：
   `git push -u origin main`
3. 至 GitHub 倉庫 `Settings > Pages`，Source 選擇 `Deploy from a branch`，Branch 選 `main` 與 `/ (root)`，儲存後數分鐘即可於 `https://yucc28.github.io/tw-stock-playbook/` 使用。
