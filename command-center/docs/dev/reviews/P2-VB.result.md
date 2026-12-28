# P2-VB 後端修正複查

2026-12-26 · codex-alarmchang · HEAD `78322ee0`

第一輪沒有已確立的 blocker。13 個 major 中，11 個已解決，E3 M3、M4 部分解決。建議先修正下列跨包與安全問題。E3 Q1 原為條件式疑慮，新建及舊版 boardUser 的角色路徑均已改，沒有證據支持將它列為 blocker。

核對第一輪審查、修正單、三份回報、測試與實作提交 E3 `1234d933 / cd0ee9b8`、E6 `24947f38 / 68a722f7`、E7 `64c02241 / 7c2f7eeb`，並沿目前呼叫端、SQL 和部署檔追查。下文短路徑以 `engine/cc_engine/` 為根，migration 編號指 `db/migrations/versions/` 下同號檔。測試判斷來自比對斷言與還原前程式。工作樹的 .venv 是指向目錄外的連結，依唯讀範圍未使用，未執行 pytest、資料庫升降版、外部服務或實際回退。整合者提供的 68/69 不是本次執行結果。

## 確認需要修改

### 1. major · E3 拒絕草稿後，E5 匯入第七步無法繼續

`domain/planning.py:195-201,272-273`、`domain/imports.py:342-354,375-386,768-771,797-805`。匯入選 AI 起草後，owner 可拒絕該提案。E5 只把 failed 當可重試終態，rejected 會落到 requested 或 planning。再選 AI 直接返回，沿用永遠不會完成的舊請求，改選自己寫則回 409。即使遲到的 finish 抵達也不會解除。將 rejected 映射為可重選的終態，提示已終止，分別測拒絕後產生新 request_id 和改選 self，涵蓋仍有 recovery_pending 的情況。

### 2. major · E3 放寬掃描後，具明確格式的 Notion 金鑰可進入規劃內容

`domain/planning.py:17-24,43-47,86-100,252-256`、`domain/attachments.py:22-23`、`domain/ci_log.py:14-28`、`runner/cc_runner/plan.py:103-115,187-193`、`runner/cc_runner/normalize.py:20-35`。構想中若有 API key 標籤，後面接 E6 已辨識的 Notion 格式，原本通用賦值規則會拒絕。移除後兩端高信心清單都沒有這兩種前綴，構想會落庫、經 instructions 送給模型，模型回傳同類值也能存為草稿。應讓兩端納入 `domain/notion_docs.py:17-18` 的 Notion 格式，保留一般規格文字，測入口、既有留言、模型中間訊息及最終文件，斷言拒絕且不回顯內容。

### 3. major · AD 停用後，已開啟的事件串流可持續收到專案事件

`api/app.py:120-129,863-890`、`auth.py:69-75`、`domain/ad_login.py:135-153`。登入後只保持 /events 連線，目錄停用帳號，無其他 HTTP 請求。只有 start 經過 AD 重查，poll 每次只查本地 session 與授權，目錄停用不會改本地 disabled。超過重查週期仍可收到事件，直到 TTL 或其他請求觸發撤銷。共用具到期判斷的 AD 重查，在讀取下一批事件前執行，確認停用時提交撤銷並關閉串流，目錄離線沿用既有 TTL 政策。補單一長連線跨過重查週期的測試。

### 4. major · Planka bootstrap 不能保證執行身分是指定的 projectOwner

`admin.py:133-152`、`domain/board_factory.py:49-61,73-77`、`tests/unit/engine/test_bootstrap_planka.py:84-88`。已有同名 admin 時會保留並可替它簽發金鑰。另一條路是環境保留了另一個有效帳號的金鑰，me 成功即沿用，卻把服務身分 ID 寫成查到的同名使用者。此時建板、改成員可能以管理員或錯誤身分執行，舊 boardUser 的升級也無法修正實際呼叫者。錯配金鑰沿用是既有問題，這次角色修正仍依賴它。應核對 me 的 ID 與角色，錯配就換成指定帳號的金鑰，遇既有 admin 或其他非預期角色則停止並提示人工處理，避免自動降權。測試要驗證拒用，不只驗證未 PATCH 成 admin。

### 5. minor · E6 重建頁面時可回傳新頁搭配舊成功時間

`domain/notion.py:231-240,249-253,262-275,349-351,385-388`。已成功歸檔的長文件改版後，舊頁 404，checkpoint 先清 ID 再寫入新 ID。若第二批區塊永久失敗，狀態會回新頁 URL 與舊頁的 archived_at，使用者可能把未完成的新頁當成已有完整歸檔。清除頁面 ID 時一併清除該頁的成功時間，或分開保存上次成功版本與正在寫入的頁面。補跨批次失敗後查狀態的測試。

### 6. minor · 可覆寫的 secrets 掛載目錄與產檔目錄不一致

`scripts/lib.sh:27-28,49-52,74-81`、`scripts/ldap-up.sh:23,52-57`、`scripts/env-up.sh:10-12`、`deploy/s1/compose.yml:106-108`。ccs1 指定非預設 CC_SECRETS_HOST_DIR 時，主金鑰和掛載跟著改，GitLab 與 LDAP 仍寫到 STATE_DIR 下的預設目錄。容器會缺檔或讀到自訂目錄的舊檔。兩個產檔流程應共用已解析的掛載根目錄，測試非預設目錄下三種服務共存。

## 第一輪 major 逐項判定與測試回退效果

### E3 規劃

|項目|判定及程式證據|只還原實作時的測試效果|
|---|---|---|
|M1|已解決。`runner/cc_runner/plan.py:137-149,178-197` 獨立執行緒每 60 秒送無內容事件，結束先等待退出。`domain/runner_gateway.py:203-205,234-235,446-449` 接受並刷新進度，總時限仍生效。|會失敗。`tests/unit/runner/test_plan.py:134-154` 等至少兩次送出且逐筆比對欄位。但覆寫週期且 mock send，改壞正式秒數或 Engine 更新仍可能通過。|
|M2|已解決。`runner/cc_runner/plan.py:19-30,45-99,204-207` 移除讀取白名單，辨識常見明確寫入，保留沙箱和工作區檢查。|`tests/unit/runner/test_plan.py:98-109,168-182,202-214` 正常讀取回到白名單會失敗，單看寫入拒絕案例不足以區分舊版。|
|M3|部分解決。一般文字可通過，`domain/runner_gateway.py:113-126` 與 `domain/planning.py:229-256,303-317` 保留失敗原因、終止並釋放租約。高信心格式仍缺第 2 項。|`tests/unit/engine/test_planning.py:43-50,88-105`、`tests/integration_p2/test_planning.py:141-170,306-333` 會抓回原誤判與重試，未涵蓋 Notion 格式。|
|M4|部分解決。`api/p2_proposals.py:70-78`、`domain/planning.py:129-131,174-201,225,272-273` 五種狀態、可見性、身分、版本、取消、audit、名額和遲到結果均有處理。E5 未接終態，見第 1 項。|`tests/unit/engine/test_planning.py:54-85`、`tests/integration_p2/test_planning.py:171-198,285-302` 會抓拒絕、名額及遲到結果回退，未走匯入。|
|M5|已解決。`runner/cc_runner/live.py:159-160` 提示獨立建議與人工受理，`runner/cc_runner/worker.py:399`、`runner/cc_runner/plan.py:119-134` 解析並送出，`domain/planning.py:132-139` 只建 pending。|`tests/unit/runner/test_plan.py:86-91` 會抓提示消失，35-49 測轉送。直接 POST 的整合案例無法證明模型會主動建議。|

### E3 minor

|項目|判定及依據|
|---|---|
|m1|已解決。`runner/cc_runner/plan.py:152-158,198-203`、`runner/cc_runner/worker.py:296-302` 有程序時取停止結果，逾時回 false。`tests/unit/runner/test_plan.py:184-190` 會抓固定 true。|
|m2|已解決。`domain/runner_gateway.py:376-382,418-423` 過期開通知、回報後解除，拒絕不會偽造停止。整合測試 `tests/integration_p2/test_planning.py:285-302` 驗開啟與終態。|
|m3|已解決。`domain/planning.py:303-308` 新專案通知不帶 agent 或 project，`domain/fleet.py:258-267` 僅管理員可見。提案原因由 `domain/planning.py:150-161` 提供。單元測試驗參數，未驗完整 ACL。|
|m4|已解決（修正單的可重試情境）。`domain/board_factory.py:20-64,69-85` 用同鍵鎖、獨立交易保存標記及兩個 ID，按暫名尋回、按欄名補齊，加入已連結者並確認服務 editor。`domain/planning.py:174-180,220-224` 建立時不鎖提案列。`tests/unit/engine/test_board_factory.py:93-145` 會抓重建，未模擬遠端延遲可見。|
|m5|已解決（靜態）。`0025_p2_planning.py:57-69` 先清通知、事件、租約和規劃 attempt，再恢復非空與階段限制。`tests/unit/engine/test_planning.py:121-139` 會抓清理回退，只執行 SQLite 清理子集。|
|m6|未解決，修正單明訂保留。`domain/runner_gateway.py:63-72,94-99` 入口 A 只有 target 時仍無快照，規劃看不到既有程式。若日後開放，先驗 target 存取權再發唯讀快照。|
|m7|已解決。見 M3。`runner/cc_runner/plan.py:167-172` 收到終態不啟動 provider 或二次 finish，`tests/unit/runner/test_plan.py:193-199` 會抓回退。|
|m8|已解決。`domain/planning.py:174-176` 先檢視可見性，不可見統一 404。`tests/unit/engine/test_planning.py:67-74` 驗證。|
|m9|部分解決。`runner/cc_runner/plan.py:45-99` 依單移除白名單，仍不限制絕對讀取路徑或所有子程序。若沙箱允許讀取其他目錄，遙測無法阻止讀取。若要求隔離，應在啟動環境限制可讀掛載並驗證。|

### E6 Notion

|項目|判定及程式證據|只還原實作時的測試效果|
|---|---|---|
|M1|已解決。`domain/secretbox.py:10-18`、`domain/notion.py:36-53` 只拒絕 other 權限，主金鑰另驗一般檔與長度。預設掛載見下。|`tests/unit/engine/test_secretbox.py:7-18`、`tests/unit/engine/test_notion.py:43-60` 的群組可讀案例會失敗。|
|M2|已解決。`api/p2_notion.py:78-97` 非本機已設網址 PUT 查 ASGI scheme，未設與 HTTP loopback 放行，DELETE 仍驗本機密碼。|`tests/unit/engine/test_notion.py:137-166` 真實模式回退會失敗，以無效 body 區隔 TLS 分支，未實測代理信任。|
|M3|已解決。`domain/notion_docs.py:26-34,100-105` 兩條路共用目錄解析與 503。`.dockerignore:7`、`deploy/s1/engine/Dockerfile:21`、`deploy/s1/compose.yml:93` 包含並指向同一路徑。|`tests/unit/engine/test_notion_docs.py:68-81` 會抓忽略環境或缺目錄，單獨刪 COPY 不會使該單測失敗。|
|M4|已解決。`api/p2_notion.py:155-169,183-205`、`domain/notion.py:206-220` 啟用前依型別找 title，核對六欄並以 409 列缺項。`domain/notion_docs.py:156-165` 用實際欄名。|`tests/unit/engine/test_notion.py:209-227` 及 `tests/integration_p2/test_notion.py:257-281` 會抓漏驗、錯欄名與拒絕後誤寫。|
|M5|已解決（頁面更新）。`domain/notion.py:113-121,267-275` 處理 PATCH 404、封存訊息及回應旗標，先清 ID 再建立。重建失敗的時間欄見第 5 項。|`tests/unit/engine/test_notion.py:191-206,268-278` 會抓漏清、未建立及一般 400 被誤轉。|
|M6|已解決。`tests/integration_p2/test_notion.py:59-64` 直接查 bytea 原始位元組和唯讀角色任一欄 SELECT。`api/p2_notion.py:103-110` 寫入密文。|明文直存時位置非零，開放任一欄時權限為真，均無法符合斷言。只還原測試本身不會使正確實作失敗，原 JSON 搜尋無法取代這項檢查。|

另核對 `domain/notion.py:295-326,375-397` 的游標上界、終態及成功解除通知，`api/p2_notion.py:195-205,265-279` 的 since 與確認時間。相同內容且已完成時 `domain/notion.py:246-255` 不再送出，M5 的保護發生在有實際更新時。建頁回應遺失仍可能重複，屬票單明列保留限制。

### E7 使用者與權限

|項目|判定及程式證據|只還原實作時的測試效果|
|---|---|---|
|M1|已解決（新請求）。`api/p2_users.py:27-33,57-81` 先移除密碼才算冪等摘要，雜湊只用於帳號寫入，audit 再排除 Email。既有摘要不會被自動清除。|`tests/unit/engine/test_users.py:163-172` 直接比對非密碼欄位摘要，`tests/integration_p2/test_users.py:225-237` 同鍵更換密碼驗回放，舊實作會失敗。|
|M2|已解決。`api/p2_users.py:19-25,123-152,154-165` 先驗管理者或該專案 owner，等值查帳號、左連接該專案授權，只傳指定五欄，未加入者 role 為空。|`tests/integration_p2/test_users.py:117-151` 以查得 ID 和版本加入，再讀新角色，驗不完全相符及跨專案拒絕。還原查詢會失敗。|

鎖後重驗與登入重讀見 `api/p2_users.py:90-96,106-108,118-120,161-165`、`auth.py:55-66`。最後 owner 排除已停用者見 `domain/users.py:105-116`。目前 `tests/unit/engine/test_users.py:193-220` 模擬鎖後失權與密碼驗證期間資料改變，會抓移除重查，沒有模擬兩條 PostgreSQL 連線。唯一管理員 CLI 測試 `tests/integration_p2/test_users.py:208-219` 有驗退出碼與角色留存。

## 整合與 migration

- AD 接線 `44850623 / 1f527e9e`。本機名稱優先、拒絕 NUL、AD 別名共用限流，目錄不可用回 503 並另記 audit。一般請求在獨立交易重查以保留撤銷。見 `auth.py:46-66`、`api/app.py:114-132,289-313`、`domain/ad_login.py:94-100,135-153`。測試 `tests/unit/engine/test_auth_ad.py:99-156,187-200` 會抓一般請求與限流回退，長連線見第 3 項。
- Planka `1edce2bb`。`admin.py:135-140` 新帳號及舊 boardUser 走 projectOwner，`tests/unit/engine/test_bootstrap_planka.py:70-81` 會抓兩條路徑回退。身分核對見第 4 項。
- 部署 `11944fa9 / 7eaf1892 / 9b42d635 / 73724560`。`scripts/lib.sh:20-29,42-46,69-82` 同一個參數陣列疊加 GitLab、LDAP 和假 Notion，限定 ccs1，TRIAL 分目錄。LDAP 用 on 標記，假 Notion 用 env 檔。`scripts/env-up.sh:8-12` 只首次產生主金鑰，`deploy/s1/compose.yml:92-93,106-108` 唯讀掛載並加入主機群組。自訂路徑見第 6 項。
- `0024_p2_users.py:29-47` 升版撤表權後僅開放安全欄，降版先撤欄權、清新角色並停用不相容帳號。`0025_p2_planning.py:10-24,44-53,57-69` journal 不開放，提案只開放摘要欄，降版清理見 m5。`0027_p2_notion.py:11-24,60-61,75-79` 撤憑證及預覽讀權，開放設定與歸檔，降版先移除 trigger 和函式再刪表。未見本次新增 SQL 將使用者文字拼入查詢。

## 待確認

- **major（若有舊版資料庫）**。`0025_p2_planning.py:10-24`、`0027_p2_notion.py:19-25` 直接修改原 revision。已套用舊號碼的資料庫跑 upgrade head 不會重建 journal、擴充狀態或補 title_column。確認各環境版本與實際 schema，若需保留舊資料，補向前 migration 並以含資料的 PostgreSQL 實跑升降版。
- **minor（部署條件）**。`api/p2_notion.py:82-85` 信任 ASGI scheme，`deploy/s1/compose.yml:89` 是 loopback 測試設定。正式 HTTPS 代理的來源白名單無法從這份堆疊確認。部署驗證應同時涵蓋可信代理轉送與直接偽造標頭。

## 結論

changes_requested
