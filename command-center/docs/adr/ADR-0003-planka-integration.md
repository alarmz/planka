# ADR-0003 Planka 整合方式（Adapter capability report）

狀態：Proposed｜日期：2026-12-11｜Workstream：W4

## Phase 0 實測事實（Planka 2.3.1 原始碼與執行中的隔離 instance）
- REST API：`/api/projects|boards|lists|cards|comments|attachments|webhooks` 等；swagger 產生器在 `server/generate-swagger.js`。
- 認證：`POST /api/access-tokens` 回傳 bearer token；第一次登入回 403 + `pendingToken`，需 `accept-terms`。每個使用者可建立 **API key**（`users/create-api-key`）→ Service Identity 用專用 Planka 使用者的 API key，不共用管理員 token。
- 附件下載 `/attachments/:id/download/:file` 用 **session cookie** 認證（不接受 bearer header）。
- Webhook：原生支援（`webhooks` 模型；events/excludedEvents；可限 project/board/user scope）。外送認證是**靜態 `Authorization: Bearer <accessToken>`，沒有 HMAC 簽章也沒有 timestamp** → 無法防重放。
- 授權：PLANKA Community License v1.1（Fair Use），允許組織內部使用與修改；樹中沒有 `.pe.` Pro/EE 檔案；修改需保留 notices 並標示已修改。注意「非 main branch 內容不在授權範圍」條款 → 我們只使用 upstream tag 2.3.1 的 image 與 master 衍生程式碼。**法務確認待 Owner（D-01）。**

## 決策
1. Engine 不讀寫 Planka DB；只走 REST API + webhook + 定期 reconcile（預設 60s，對帳 managed cards 的 list/position/name）。
2. Webhook 端點驗證 bearer（constant-time），寫 inbox（unique source+event digest）後**一律回查 Planka API 取得權威狀態**，不信 payload；webhook 遺失由 reconcile 補齊。
3. List 對應以 list ID（BoardBinding.list_mapping），不用名稱。
4. 「拖到 Done 被拒」：Planka 無 pre-move hook，只能事後偵測 → Engine 收到事件後把卡片移回投影位置並留言說明（C1-005）；需驗證無 echo loop（Engine 自己的寫入以 actor = service user 過濾）。
5. 最小前端修改（顯示 AI 狀態徽章 / 連到 Command Center）延到 S3，另立 ADR；V1 先用卡片描述連結 + 自訂欄位。

## 風險
- 事後回滾拖曳會讓使用者短暫看到卡片在 Done → UI 需顯示「已拒絕」原因（C1-005 驗收點）。
- 無簽章 webhook：網路面限制只允許 Planka container → Engine 內網；token 輪替流程待定。
