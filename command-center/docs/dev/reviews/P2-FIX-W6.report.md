# FIX-W6 修正回報

已完成 W6 範圍，未 commit。Git 根目錄及 command-center 均找不到 AGENTS.md，依 FIX-W6、兩份 P2 契約、W6、ADR-0025、PHASE2-SUMMARY、RW6 審查與 E6 交接及路由處理。沒有讀 .state 或連外。既有未追蹤 .venv 未動。

## 驗證與檔案

- web/src/p2-notion.tsx、web/src/p2-notion.css、tests/web-unit/p2-notion.spec.ts、tests/e2e/ui/N7-001.spec.ts。
- .cc-dev/RED.txt 保留五輪 web-unit 失敗，.cc-dev/GREEN.txt 保留逐輪通過、npx --offline tsc -p web 及全套 web-unit 結果。W6 17 項、全套 234 項通過。git diff --check 通過。
- e2e 未執行，沒有瀏覽器 RED/GREEN。下表「單」均為 web-unit 通過，「端」均為 N7-001.spec.ts 已寫、未執行。資料庫整合與真實 Notion smoke 未執行。

| 工單與審查 | 行為及測試 | 結果 |
|---|---|---|
| W6-1～4 M1 | canSendSecret 測 HTTPS、HTTP 本機三個精確主機名、內網與相似名稱。CredentialPanel 在不安全網址不建立表單，沒有輸入、儲存或移除入口。保留狀態、後四碼、假服務與測試連線 | 單 M1、N7-001，端設定與移除 |
| W6-6～7 m1 | Problem 對 task、run 404 只顯示專屬說明，spec 維持 Denied | 單 m1，端未連結 run |
| W6-7 m2 | archiveFailure 對 -1、0 顯示連線說明，覆蓋其他失敗原因與缺漏的錯誤碼 | 單 m2 |
| W6-7～8 m3 | 同專案每 30 秒共用計時器與進行中的設定請求，卸載清理。文件 pending 5 秒，其餘 60 秒以便看見自動歸檔，送出立即重讀。暫時錯誤保留舊資料及對話框，沿用 PollWarnings，權限錯誤停止 | 單 m3 共用讀取、間隔、舊設定，端用瀏覽器時鐘觸發兩個 502 驗證同一預覽仍在 |
| W6-7 m4 T1 | ArchiveView 未啟用、無資料或首次讀設定失敗都無輸出 | 單 m3 m4 |
| W6-4 m5 T1 | file_credential 離開移除模式、重讀來源，檔案來源可測試且無移除入口 | 單 m5、N7-001，端模擬 DELETE 409 與 GET file |
| W6-2、5、8 m6 | validation_failed 只在憑證操作說明金鑰格式，secret_detected 分設定與文件，保留規則與行號 | 單 m6、N7-003，端文件拒絕 |
| W6-2、9 m7 T1 | 實際渲染 Problem，密碼、本機帳號、TLS、一般拒絕各有斷言 | 單 m7，端真實錯誤密碼及欄位清空 |
| W6-2、5、8 m8 | 401 提醒重新登入 | 單 m8 |
| W6-7 m9 | 移除規格表格選擇器，僅限制自身內容對欄寬的影響 | 單 m9 逐選擇器，端 1024px 橫向捲動 |
| W6-5 T1 | 空目的地顯示中文及後端 hint，再重新載入。另一寫入者先 PUT，舊版本 409 後驗證新勾選值 | 單 N7-005,006 請求與錯誤，端空清單模擬、真實衝突 |
| W6-6 T1 | 專案 Notion 頁輸入執行 UUID，查狀態後預覽。測真實不存在的 UUID，再用指定 run 路徑模擬成功預覽與取消，避免依賴主機簽署報告。保留 ADR 清單與預覽 | 端 |
| W6-8～9 T1 | owner 帶摘要，已確認的 spec 由 operator 預覽並送 {}，viewer 看得到連結但無按鈕。重送與首次都開預覽 | 單 archiveBody、archiveAction，端三角色 |
| 審查 §6 N7-002 | 保留建頁次數，另等 2.5 秒跨過 1 秒 worker 週期，比對 /calls 全部筆數含 PATCH。case_id 收斂到 001～003，004～006 的局部 UI 斷言保留，退避、百區塊及停送等由 E6 驗證 | 端 |

## API

沿用 /api/v1 與同源 session，未新增端點。錯誤使用 status 與 {code,message,details,correlation_id}。

- G = /integrations/notion。GET G、PUT G/credential {key,password}、DELETE G/credential {password}、POST G/test 無 body，回 {status,source,last4,configured_by,configured_at,fake}。
- P = /projects/{projectId}/notion。GET P、PUT P {expected_version,enabled,destination,kind,auto} 回 {version,enabled,destination,kind,auto,confirmed}。GET P/destinations 回 {items:[{id,kind,title}],hint}。GET P/adrs 回 {items:[檔名]}。GET /me 取 roles、auth_source，GET /dashboard?project_id=… 取 projects 內的 id、role。
- D = P/{spec|task|run|adr}/{docId}。POST D/preview 無 body 回 {digest,parent,properties,batches}。POST D/archive 用新 Idempotency-Key，owner 送 {confirm:digest}，已授權的 operator 送 {}。與 GET D 同回 {state,attempts,last_error,doc_digest,url,archived_at} 或 {state:null}。

## 整合者與限制

1. App.tsx 不屬 W6。請只在 t.state === 'DONE' 掛載任務 ArchiveButton。現有 props 無任務狀態，整合前未完成任務仍可點預覽，404 已只顯示完成條件。
2. 請用 HTTPS 或 HTTP localhost、127.0.0.1、[::1] 開畫面。後端 DELETE 目前沒有 TLS 檢查，建議 E6 補強，並給密碼及本機帳號錯誤獨立 code，目前兩者仍依賴 forbidden 的原訊息。
3. 在獨立假 Notion stack 串行跑 e2e，啟動 worker，保留整合者前置清理、權限授予與 consoleGuard，新增預期錯誤宣告。沿用共用 owner 的 repo_admin 授予，測後請還原 stack，避免影響其他案例。無法在本機確認 1024px 表格、焦點歸還與實際輪詢時序。
4. ADR §2.5 的測試執行入口依 W6 指定範圍設於專案 Notion 頁。沒有新增 ADR 待決問題。
