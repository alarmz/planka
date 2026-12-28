# FIX-E6｜Notion 歸檔後端

已完成工單的程式與測試，未 commit。已讀 FIX-E6、P2-RE6.result、P2-CONTRACT、ADR-0025、PHASE2-SUMMARY。工作樹及 Git 清單均無根目錄 AGENTS.md，依工單與契約執行。未讀 .state、未呼叫真實 Notion。

## 驗證

- .cc-dev/RED.txt、GREEN.txt 記錄各輪失敗與通過。E6 三個單元測試檔合計 50 通過。Ruff 全庫通過，mypy 130 個來源檔通過，git diff --check 通過。
- 依契約資料庫整合測試、migration 升降版、真實 Notion smoke 均未執行。表中的「整」均指已寫、未執行，交整合者。未驗證實際部署的代理信任鏈與容器掛載。
- 一般 pytest 執行在既有 TestClient 等待跨執行緒通知時逾時，見 suite.txt、http.txt。重跑透過行程內 asyncio policy 每 50 ms 喚醒事件迴圈，未修改測試、斷言或專案設定。受影響兩檔共 50 通過，見 http-retry.txt。

- 全庫重跑見 full.txt，1647 通過，3 項警告，2 項既有 tests/unit/test_netproxy.py 在 echo_server 建立 loopback socket 時被沙箱拒絕（PermissionError），未通過。未提升權限。兩輪測試產生的 28 份 work/ 暫存檔已移到 .cc-dev/pytest-work/。

## 驗收對照

| N7 | 修正與證據 | 結果 |
|---|---|---|
| R1 | M2、待確認 3，test_real_tls 測真實模式、ASGI scheme、偽造標頭、本機、DELETE、AD。test_credentials 測權限與重新驗證 | 單通過，整未執行 |
| R2 | M6，test_credentials 搜回應、audit 與全表，另用 position 比對 ciphertext 原始位元組，has_any_column_privilege 確認唯讀角色無任一欄 SELECT | 整未執行 |
| R3 | M1，test_authenticated_encryption 測 0640、other、缺檔、錯 key、竄改 | 單通過 |
| R4 | M1、m6、m11，test_file_precedence、test_file_rejection_tracks_only_that_file。test_credentials 要求假服務比對檔案憑證摘要，移除檔案後資料庫憑證必須無法通過同一驗證。DELETE 409 | 單通過，整未執行 |
| R5 | M4、m9，test_database_schema、test_invalid_search、test_bad_search_title、test_bad_identity_is_not_a_success_or_retryable_server_failure。configure、test_database_schema_and_delivery 測角色、欄位與無副作用 | 單通過，整未執行 |
| R6 | M4、M5、待確認 6，test_delivery_checkpoint_and_replace、test_refresh_preserves_other_authors_blocks、test_recreate_removed_page、test_invalid_property_is_not_an_archived_page、test_no_relative_links_when_public_url_missing。test_preview_update_and_auto、test_database_schema_and_delivery | 單通過，整未執行 |
| R7 | 待確認 1，test_unicode_batches、test_unicode_metadata，依 UTF-16 單位切分，同時限制 code point，維持順序與批次上限 | 單通過 |
| R8 | M3、m3，test_adr_directory、test_existing_adr_is_exportable、test_scan_reasons_and_prose、test_summary_whitelist_and_scan、test_adr_choices_and_metadata_scan。另逐份檢查目前 28 份 ADR 通過。test_consent_by_kind_and_events | 單通過，整未執行 |
| R9 | m4、m5，test_backoff、test_terminal_errors。test_permanent_failures、test_failure_then_resend 驗一次失敗、401 無效、8 次上限、重送及同鍵 attention 解除 | 單通過，整未執行 |
| R10 | m7，test_database_preview_uses_uuid_and_stable_digest。test_preview_update_and_auto 驗直接歸檔不用舊時間，test_consent_by_kind_and_events、test_database_schema_and_delivery 比對送出內容 | 單通過，整未執行 |
| R11 | m1、m2，test_preview_update_and_auto 測無匹配事件也推游標、設定變更保留 since、重啟重設、停用與移除。test_consent_by_kind_and_events 測各事件 | 整未執行 |
| R12 | configure 的未分享 409 與 test_permanent_failures | 整未執行 |
| R13 | test_rate_and_endpoint | 單通過 |

m11 另有 test_agent_denied_every_route 覆蓋全部 11 個方法與路徑組合（整未執行）。test_registered_routes 保留路由斷言並移除不相符標號。test_fake_binding 驗預設與可調綁定位址及埠（單通過）。

## 修改檔案

- engine/cc_engine/domain/secretbox.py、notion.py、notion_docs.py 分別處理金鑰權限、Notion 傳輸與佇列、文件投影與掃描。
- engine/cc_engine/api/p2_notion.py 處理憑證、目的地驗證、時間與錯誤。engine/cc_engine/db/migrations/versions/0027_p2_notion.py 加入 notion_settings.title_column，維持 0027 接 0026。
- tools/cc_testkit/fake_notion.py 支援資料庫結構、測試身分回應、憑證比對與綁定位址。tests/unit/engine/ 下 test_secretbox.py、test_notion.py、test_notion_docs.py，以及 tests/integration_p2/test_notion.py。
- 未修改 contracts、catalog、部署、worker 或其它工作包。OpenAPI 變動片段在 .cc-dev/openapi.yaml，沿用既有 schema。

## 畫面接口

以下相對於 /api/v1。所有端點需使用者 session。錯誤沿用 {code,message,details,correlation_id}。

- G = /integrations/notion。GET G、PUT G/credential {key,password}、DELETE G/credential {password}、POST G/test 無 body，回 {status,source,last4,configured_by,configured_at,fake}。status 為 configured、unset、invalid，source 為 database、file、none。限 repo_admin，寫入及移除需本機帳號密碼。PUT 在未設公開網址或 HTTP localhost、127.0.0.1 以外要求 HTTPS，信任 ASGI scheme。DELETE 免 TLS 檢查，有檔案回 409 file_credential。
- P = /projects/{projectId}/notion。GET P 或 owner PUT P {expected_version,enabled,destination,kind,auto} 回 {version,enabled,destination,kind,auto,confirmed}。kind 為 page 或 database。GET P/destinations 回 {items:[{id,kind,title}],hint}。啟用資料庫會讀結構，依 title 型別找名稱，類型、專案、版本、狀態需 rich_text，Command Center 需 url，歸檔時間需 date。409 database_schema 在 message 及 details.required 列出欄位與型別，不改遠端。停用不依賴外部服務。回應形狀錯誤回 502 notion_unavailable。
- GET P/adrs 回 {items:[檔名]}。D = P/{kind}/{docId}，kind 為 spec、task、run、adr。ADR 另需 repo_admin。目錄不存在時清單、預覽和歸檔回 503 adr_directory_unavailable。
- POST D/preview 回 {digest,parent,properties,batches}。POST D/archive 帶 Idempotency-Key 與 {} 或 {confirm: digest}。首次需 owner 確認，重送使用新冪等鍵。只有帶 confirm 才沿用預覽時間。缺公開網址時省略 Command Center 與證據連結。疑似秘密回 422 secret_detected，details.rule、details.line 為規則與從 1 起算的外送文字或 metadata 行號，不回命中值。單純提及 .state 路徑允許，未開放讀取其內容。
- GET D 與歸檔回 {state,attempts,last_error,doc_digest,url,archived_at}，無記錄回 {state:null}。更新頁面 404 或封存先清 page id 再新建。只有 429、5xx、逾時退避，其餘立即失敗。401 標示無效。

## 整合與已知限制

- 整合者負責 s1 掛載 CC_SECRETS_DIR、映像複製 docs/adr 並設定 CC_ADR_DIR、設定受信任代理來源。env-up.sh 僅首次用安全亂數產生 32 個原始位元組，例如在限制 umask 且禁止覆寫的環境以 openssl rand 32 寫入 master.key，指定容器可讀群組及 0640，不輸出內容、不覆寫既有檔案。master.key 與 notion/token 拒絕所有 other 權限。
- 若舊 0027 已套用，需整合者為既有環境補 ALTER TABLE engine.notion_settings ADD COLUMN IF NOT EXISTS title_column text，並重新儲存資料庫目的地以驗證欄位。未新增跨包 migration。
- 測試 stack 用 python -m cc_testkit.fake_notion，CC_FAKE_NOTION_HOST、CC_FAKE_NOTION_PORT 預設 127.0.0.1、9900。僅在隔離網段提供。engine 需 CC_ALLOW_FAKE_NOTION=1 與可達的 CC_NOTION_API_BASE，測試程序亦需可達的 base 與共用 secrets。串行執行整合測試。假服務 /control 可設 reset、properties、require_sha256、failures，不記錄 Authorization。
- m8 維持 test_run_links trigger。m10 建頁成功但回應遺失或 checkpoint 前中斷，重試仍可能重複建頁。依指示不處理更換成不同整合後舊區塊累積。檔案憑證沒有資料庫列，401 狀態按指紋存於當前程序，重啟後需再測連線。資料庫憑證的狀態持久保存。
- ADR 疑問沿用審查待決的任務說明來源，現有 tasks 無獨立說明欄，維持原投影。未做環境 log 全文掃描。真實 Notion 人工驗證須 owner 在場。
