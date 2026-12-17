# ADR-0025：Notion 歸檔與 API key 設定（F6）

狀態：Accepted（owner 2026-12-17：「照建議，核准」；待決事項依本文建議定案｜原提案：owner 2026-12-17：「還要有地方可以輸入notion api key 讓某些文件可以上notion 歸檔」）｜日期：2026-12-17｜階段：第二階段

相關：SPEC §1（V1 非目標含「外部商業 SaaS」）、§3.4（外送前可預覽及拒絕）、§11（稽核、秘密）、ADR-0019 §2.2（secret 不經瀏覽器）。

## 1. 背景

Owner 要把部分文件歸檔到 Notion，並要一個可以輸入 Notion API key 的地方。兩件事需要明講：
- **Notion 是外部 SaaS**，SPEC 把它列在 V1 非目標。這是 owner 明確要求的範圍擴充，資料會離開公司網路。
- ADR-0019 規定 secret 不經瀏覽器。Owner 這次明確要「可以輸入」，所以本 ADR 為 Notion key 開一個**只能寫入**的例外。

2026-12-17 檢查：owner 提供的 key 有效（Notion 回應為整合機器人）。它能讀寫哪些頁面，取決於在 Notion 裡把哪些頁面分享給這個整合。
key 已存在 `.state/notion.env`（0600，未進版控），不寫在任何文件裡。

## 2. 決定

### 2.1 key 的輸入與保存
- `/settings/integrations`（限 `repo_admin`＝SPEC 的系統配置 Admin）：Notion 區塊有「輸入／更換 key」「測試連線」「移除」。
- API：`PUT /integrations/notion/credential`（只收不回）。沒有任何端點、log、稽核、事件會回傳或記錄 key；
  畫面只顯示「已設定／未設定／無效」、最後 4 碼、設定者與時間。輸入欄不回填、`autocomplete=off`。
- 保存：`engine.integration_secrets`（新 migration，編號於實作時依序取）存 AES-256-GCM 密文；加密金鑰是伺服器上的檔案
  `$CC_SECRETS_DIR/master.key`（不在資料庫、不在備份的同一份檔案裡）。資料庫外流拿不到 key。
- 更換／移除寫 audit（誰、何時；不含值）。請求一律同源 TLS、`SameSite=Strict` session＋更換前重新輸入自己的密碼確認。
- 也支援以檔案提供（`$CC_SECRETS_DIR/notion/token`），給不想經瀏覽器的環境；兩者並存時以檔案為準並在畫面註明。

### 2.2 對外連線
- 只連 `https://api.notion.com`（寫死，不可設定）→ 沒有 SSRF 面。走 broker 以外的獨立 worker（`notion_archiver`），驗證 TLS。
- 遵守 Notion 限制：約每秒 3 次請求、429 依 `Retry-After` 退避、每次最多 100 個區塊、每段文字 2,000 字（自動分段）。

### 2.3 歸檔目的地
- 每個專案設定一個 Notion 上層頁面或資料庫（專案的「Notion」區塊，owner 設定）。選單來源是「已分享給這個整合的頁面」
  （Notion search API）；沒有分享的頁面選不到，畫面說明要先在 Notion 邀請整合。
- 目的地是資料庫時，寫入欄位：標題、類型、專案、版本、狀態、Command Center 連結、歸檔時間。

### 2.4 可歸檔的文件
| 類型 | 內容 | 預設自動 |
|---|---|---|
| 核准的規格版本 | Markdown 全文、需求 ID、任務拆分、核准者與時間 | 關 |
| 任務完成摘要 | 任務說明、MR 與合併 commit 連結、審查與驗證結論、問答紀錄 | 關 |
| 測試執行報告 | 各案例結果表、verdict、證據的 Command Center 連結 | 關 |
| ADR | `docs/adr` 的 Markdown（由管理員手動挑選） | 手動 |

- **不外送**：token、密碼、`.state` 內容、原始 log、影片／trace／截圖等證據檔、附件本體、原始碼 diff。證據只放連結（要登入 Command Center 才看得到）。
- 外送前跑現有的 secret 掃描；命中則拒絕歸檔並顯示原因。
- 每種類型第一次歸檔前顯示預覽（實際要送出的內容），owner 確認後才送（SPEC §3.4「可預覽及拒絕外送」）。

### 2.5 觸發與冪等
- 手動：規格頁、任務頁、測試執行頁的「歸檔到 Notion」按鈕（該專案 owner／operator）。
- 自動：專案層級開關，事件為「規格核准」「任務完成」「測試執行匯入」。預設全關。
- `engine.notion_archives`：`doc_kind`、`doc_id`、`doc_digest`、`notion_page_id`、`state`（`pending`｜`done`｜`failed`）、`attempts`、`last_error`。
  同一文件重複歸檔 → 更新同一個 Notion 頁面；內容 digest 沒變則不送。
- 失敗不影響主流程：背景重試（指數退避，最多 8 次），之後標 `failed` 並在總覽開一筆 attention；可手動重送。
- 歸檔成功後，原頁面顯示 Notion 連結與時間。

### 2.6 停用
- 移除 key 或關閉專案設定 → 不再送出；已在 Notion 的頁面不會被刪除（刪除要在 Notion 做）。

## 3. 驗收（N7-*，開發回歸；對 Notion 的呼叫用本機假 Notion 服務，不打真實 API）

| 案例 | 內容 |
|---|---|
| N7-001 | `repo_admin` 輸入 key → 顯示已設定與後 4 碼；頁面原始碼、API 回應、log、audit、資料庫明文欄位都找不到 key；非管理員 403 |
| N7-002 | 規格核准後手動歸檔 → 假 Notion 收到正確結構；原頁顯示連結；再按一次更新同一頁、digest 沒變不送 |
| N7-003 | 內容含疑似秘密 → 拒絕並說明；證據檔與附件本體不在送出的內容裡 |
| N7-004 | Notion 回 429／5xx／逾時 → 退避重試；主流程（核准、合併）不受影響；超過次數開 attention；手動重送成功 |
| N7-005 | 超過 100 區塊／2,000 字的規格正確分段；目的地頁面未分享給整合 → 清楚的錯誤訊息 |
| N7-006 | 自動歸檔開關、預覽確認、移除 key 後不再送出 |

真實 Notion 只做一次 owner 在場的人工 smoke（建一頁測試頁，確認後手動刪除）。

凍結案例影響：無。

## 4. 風險
- **資料離開公司**：規格與任務摘要可能含商業資訊。預設全部關閉、逐專案開、第一次要預覽確認。
- **key 已貼在對話紀錄裡**：建議設定完成後在 Notion 重新產生一把，從設定頁更換。
- 瀏覽器輸入 secret 是新的攻擊面：只寫不讀、需要重新驗證身分、全程稽核。

## 5. 待 owner 決定（2026-12-17 已依建議定案）
1. 要歸檔哪些類型（2.4 四種是否都要）、哪些要自動。
2. Notion 上的目的地：哪個 workspace、頁面或資料庫（需要先在 Notion 把它分享給這個整合）。
3. 可設定 key 的角色：建議沿用 `repo_admin`；或併入 ADR-0026 的 `user_admin`。
