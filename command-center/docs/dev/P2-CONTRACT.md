# 第二階段開發契約（F3–F7，ADR-0022 – ADR-0026）

整合者維護。Owner 2026-12-26 的原話：

> 全部開工 平行開幹

範圍：ADR 已核准、還沒實作的五項功能 —— F7 帳號與權限管理（ADR-0026）、F3 AI 開專案與起草規格（ADR-0022）、F6 Notion 歸檔（ADR-0025）、F4 AD 登入（ADR-0023）、F5 匯入既有專案（ADR-0024）。
**要做到什麼以各 ADR 為準**（§2 決定、§3 驗收）；這份只講「誰改哪些檔、彼此怎麼接、每包要交哪些驗收條件」。兩者衝突時以 ADR 為準並在回報寫出來。
以下凡標「建議」的是整合者的判斷，不是 owner 的指示。

不在這次範圍：ADR-0023 §2.5 群組對應角色、§2.6 Planka OIDC；ADR-0024 §2.3 既有待辦匯入；真實公司 AD 與真實 Notion 的人工 smoke（要 owner 在場）。

## 1. 工作方式（每個工作包都一樣）
1. 必讀：這份契約、你那一包的 ADR 全文、`docs/adr/PHASE2-SUMMARY.md`、`AGENTS.md`（repo 根目錄）。
2. **只改自己擁有的檔案（§2）**。需要動別的檔案時不要改，在回報寫出要改什麼、為什麼。
3. TDD：每一條驗收條件先寫測試、確認失敗，把失敗輸出存到 `.cc-dev/RED.txt`；再實作到通過，輸出存 `.cc-dev/GREEN.txt`。不可刪測試、弱化 assert、skip、xfail。測試名稱或註解標上驗收編號（例如 `U7-R3`）。
4. 測試放哪裡：
   - 純邏輯 → `tests/unit/engine/`、`tests/unit/runner/`。對外連線（LDAP、Notion、Planka）一律用可注入的假物件，單元測試不開 socket。
   - 需要資料庫的行為 → `tests/integration_p2/test_<主題>.py`，照 `tests/integration_pm/test_guidance.py` 的寫法（`cc_testkit.stack.Stack`、`engine_as('operator'|'owner'|'viewer')`、`seed_board`、`cc_testkit.dbw.execute` 只用在測試）。**你的環境連不到測試資料庫，整合測試由整合者執行**；照樣要寫，回報標「未執行」。
   - 畫面（第二波）→ `tests/e2e/ui/<案例前綴>-<序號>.spec.ts`，照 `tests/e2e/ui/PM9-010.spec.ts` 的寫法。由整合者執行。
5. 你可以執行的驗證（在 `command-center/` 下）：
   `PYTHONPATH=tools:engine:runner .venv/bin/pytest tests/unit tests/contract -q -p no:cacheprovider`、`.venv/bin/ruff check engine runner tools tests`、`.venv/bin/mypy`、`npx tsc -p web`、`npx playwright test -c tests/web-unit/playwright.config.ts`。
6. 不 commit。完成後把回報寫到 `.cc-dev/REPORT.md`：逐條驗收條件 → 對應的測試與結果（通過／未執行）、改了哪些檔、API 的請求與回傳形狀（第二波畫面包要照這份寫）、需要別的工作包或整合者配合的事、對 ADR 的疑問。
7. 新端點的 OpenAPI 片段寫到 `.cc-dev/openapi.yaml`（照 `contracts/openapi/engine-v1.yaml` 的寫法），由整合者併入。**不要改** `contracts/` 底下任何檔案（凍結契約只能由整合者做向後相容的新增）。
8. 不連外部網路、不讀寫工作目錄以外的檔案、不讀 `.state/`、不輸出任何密碼或 token。不要中途停下來問問題：不確定時照 ADR 做最保守的選擇並寫進回報。
9. 新案例（U7／G7／D7／I7／N7）都是開發回歸，**不進凍結 catalog**（`tests/registry.json`、`acceptance-cases.json` 不要動）。
10. 不要過度設計：ADR 沒要求的選項、設定、抽象層不要加。

已經定好、**不要改**的東西：`api/p2.py`（路由掛載）、既有 migration 0001–0023、`contracts/`、`pyproject.toml`／`uv.lock`（`ldap3==2.9.1`、`cryptography==46.0.3` 已加好）、`web/`（第一波不碰畫面）。

## 2. 第一波：後端（五包平行）

每包的 migration 檔名與 `down_revision` 已排好（鏈：0023 → 0024 → 0025 → 0026 → 0027 → 0028）。你的工作樹裡看不到別包的 migration，這是正常的；照下表寫 `revision`／`down_revision` 即可，整合者合併後執行。Migration 照 `0022_pm_project_guidance.py` 的寫法（含對 `cc_engine_ro` 的 grant／revoke：帶密碼雜湊、密文、token 的欄位不可給唯讀角色）。

| 包 | 功能 | Migration | 擁有的檔案 |
|---|---|---|---|
| E7 | F7 帳號與權限（ADR-0026） | `0024_p2_users.py`（down `0023_pm_transition_index`） | `domain/users.py`、`api/p2_users.py`、`auth.py`、`admin.py`（只改 `grant`／`revoke` 接受新角色、`ensure-user`）、`api/app.py`（只改 `_user`、`/me`、登入與新增 `POST /auth/change-password`）、`tests/unit/engine/test_users.py`、`tests/integration_p2/test_users.py` |
| E3 | F3 規劃 agent（ADR-0022） | `0025_p2_planning.py`（down `0024_p2_users`） | `domain/planning.py`、`domain/board_factory.py`、`api/p2_proposals.py`、`domain/specs.py`（只加作者欄位與 `author_kind`）、`domain/runner_gateway.py`（只加規劃 attempt 的領取、指示與結束）、`scheduler/`（只加規劃工作的排程）、`runner/cc_runner/`（規劃能力：新檔 `plan.py`，`worker.py`／`live.py` 只加分派到它的部分）、`admin.py`（只改 `register-agent` 接受 `plan`）、`tests/unit/engine/test_planning.py`、`tests/unit/engine/test_board_factory.py`、`tests/unit/runner/test_plan.py`、`tests/integration_p2/test_planning.py` |
| E5 | F5 匯入精靈（ADR-0024） | `0026_p2_imports.py`（down `0025_p2_planning`） | `domain/imports.py`、`api/p2_imports.py`、`scripts/import-repo.sh`、`tests/unit/engine/test_imports.py`、`tests/integration_p2/test_imports.py` |
| E6 | F6 Notion 歸檔（ADR-0025） | `0027_p2_notion.py`（down `0026_p2_imports`） | `domain/secretbox.py`、`domain/notion.py`、`domain/notion_docs.py`、`api/p2_notion.py`、`workers.py`（只加 `notion_archiver`）、`tools/cc_testkit/fake_notion.py`、`tests/unit/engine/test_secretbox.py`、`tests/unit/engine/test_notion.py`、`tests/unit/engine/test_notion_docs.py`、`tests/integration_p2/test_notion.py` |
| E4 | F4 AD 登入（ADR-0023 §2.1–2.4） | `0028_p2_ad.py`（down `0027_p2_notion`） | `domain/ad.py`、`domain/ad_login.py`、`api/p2_auth.py`、`deploy/s1/ldap/`（測試用 LDAP：compose overlay、假帳號、自簽 CA 的產生腳本）、`scripts/ldap-up.sh`、`tests/unit/engine/test_ad.py`、`tests/unit/engine/test_ad_login.py`、`tests/integration_p2/test_ad_login.py` |

`admin.py` 有三包會碰（E7、E3 各改不同的子指令）：只改表中寫明的子指令，不要重排或重構其他部分。

## 3. 接口（已放好樁，簽名不要改）

### 3.1 共同做法
- 路由寫在自己的 `api/p2_*.py` 的 `register(app, cfg, api)` 裡。共用工具在函式內 `from cc_engine.api import app as base` 取得：`base._user(conn, request)`、`base._grant(conn, user, project_id, need)`、`base._uuid`、`base._shape`、`base._bad`；交易用 `from cc_engine.db.conn import tx`。錯誤用 `cc_engine.domain.errors` 的 `ApiError`、`not_found()`、`conflict()`。
- 全域角色：`users.has_role(conn, user, role)`（已可用）。角色字串：`fleet_admin`、`repo_admin`、`user_admin`、`project_creator`。
- 寫入都要寫 audit：`service.audit(conn, f"user:{u['username']}", "<動作>", "<物件>:<id>", "ok", request.state.cid)`。audit 不可含密碼、一次性密碼、token、Notion key。
- 樂觀鎖：有 `version` 的資源改動要帶 `expected_version`，過期回 409；建立類端點接受 `Idempotency-Key`（照 `api/app.py` 的 `create_task`）。
- agent token（runner 的 Bearer）不可打到任何本契約的使用者端點：一律 401／403。

### 3.2 E7 提供
- Migration 0024（**欄位名固定，E4 依賴**）：`engine.users` 加 `auth_source text not null default 'local'`（`local`｜`ad`）、`display_name text`、`email text`、`external_id text unique`、`last_login_at timestamptz`、`must_change_password boolean not null default false`、`version integer not null default 1`；`password_hash` 改為可 NULL。`engine.user_roles` 的 check 加上 `user_admin`、`project_creator`。新表 `engine.default_grants`（`id`、`user_id`、`role`（`owner`｜`operator`｜`viewer`）、`created_by`、`created_at`，`unique(user_id)`）。
- `users.apply_default_grants(conn, project_id) -> int`：新專案套用預設授權，可重複呼叫。**凡是建立專案的程式都要呼叫它**（E3 的 `board_factory.create_project`；E7 自己把 `admin.py` 的 `bind-board` 接上）。
- `users.revoke_sessions(conn, user_id)`（已可用）。
- `must_change_password`：登入成功但除了 `/me`、`POST /auth/change-password`、`POST /auth/logout` 以外的端點一律 403 `password_change_required`；`/me` 多回 `must_change_password`、`display_name`、`auth_source`。
- `auth.login` 保持現有簽名。**AD 的分支不要寫**：整合者會在合併後把 `ad_login.login` 接進去。`auth.login` 對 `auth_source = 'ad'` 的帳號一律回 `None`（不做 scrypt）。

### 3.3 E4 提供（不碰 `auth.py`、`api/app.py`）
- `ad.settings_from_env(env=os.environ) -> AdSettings | None`（`CC_AD_*`；未設定回 `None`）。查詢帳號密碼從 `$CC_SECRETS_DIR/ad/bind_password` 讀，檔案 world-readable 時拒用。
- `ad.normalize(username) -> str`、`ad.escape_filter(value) -> str`（RFC 4515）。
- `ad.authenticate(settings, username, password, connect=...) -> AdIdentity | None`；AD 連不上丟 `ad.AdUnavailable`。`connect` 是可注入的連線工廠（單元測試給假的）。只用 LDAPS、驗證憑證與主機名，沒有略過驗證的參數。空密碼直接回 `None`、不連線。
- `ad_login.login(conn, settings, username, password, connect=...) -> dict | None`：回傳 `engine.users` 的列（第一次登入自動建立、無任何角色與授權；以 `external_id` 認人；同名本機帳號優先 → 回 `None`；被本機停用 → `None`）。
- `ad_login.recheck(conn, settings, user, connect=...) -> bool`：距上次檢查超過 `CC_AD_RECHECK_S`（預設 900）才查；查不到或已停用 → 撤銷 session 並回 `False`；AD 連不上 → 回 `True`（續用）。Migration 0028 加 `engine.users.ad_checked_at`。
- `GET /settings/auth`、`POST /settings/auth/test`（限 `user_admin`）。
- 測試用 LDAP：建議 OpenLDAP 加上 AD 用到的屬性（`sAMAccountName`、`userAccountControl`、`objectGUID`），LDAPS、憑證由腳本產生的測試 CA 簽發。映像檔與 CA 由整合者在有網路的環境拉取與執行；你只寫設定與腳本。

### 3.4 E3 提供
- `board_factory.create_project(conn, cfg, *, name, key, owner_id, operator_id, actor, cid) -> project_id`：用 Planka service user 建六欄看板（含「等待處理」，沿用 ADR-0020 的欄位定義）並綁成專案；同一個 `key` 重呼叫回同一個專案、不重複建立。Planka 的呼叫要可注入。
- `planning.request_spec_draft(conn, *, project_id, user, note, cid) -> request_id`（ADR-0022 入口 B；E5 第 7 步會呼叫）。
- Migration 0025：`engine.project_proposals`；`engine.spec_revisions` 加 `author_kind`（`user`｜`agent`，預設 `user`）、`author_agent_id`。
- 規劃 attempt 怎麼接上現有的 attempt／lease 機制由你決定，原則：沿用現有 claim／heartbeat／finish 與時間、重試上限；workspace 唯讀；沒有 Git broker 權限。做最小的改動並在回報說明。

### 3.5 E5 使用
- 讀 repo target 與檢查結果：`cc_engine.domain.repos`、`repo_check`（唯讀使用，不要改）。
- 第 3 步建看板：`board_factory.create_project(...)`，`key = f"import:{import_id}"`。第 7 步：`planning.request_spec_draft(...)`。這兩個在你的工作樹裡是樁（會丟 `NotImplementedError`）：單元測試用 monkeypatch 換掉；整合測試照真的寫。
- 第 5 步授權直接寫 `engine.project_grants`；第 6 步寫 `engine.agent_projects`，要 `fleet_admin`（`cc_engine.domain.fleet` 有現成的判斷）。
- `scripts/import-repo.sh`：照 `scripts/live-runners.sh` 的開頭（`lib.sh`、`guard_not_production`），只能對 sandbox GitLab 使用。

### 3.6 E6 的測試接縫
- Notion 的網址在程式裡是常數 `https://api.notion.com`。**建議**：只有同時設了 `CC_ALLOW_FAKE_NOTION=1` 與 `CC_NOTION_API_BASE` 時才改連假服務，而且 `GET /integrations/notion` 要回 `fake: true`（畫面會標示「測試用假 Notion」）。除此之外沒有任何設定可以改網址。
- `tools/cc_testkit/fake_notion.py`：本機假 Notion（標準函式庫的 HTTP server 即可），記錄收到的請求，可指定回 429／5xx／逾時。
- 自動歸檔的觸發：讀 `engine.outbox` 的事件（規格核准、任務完成、測試執行匯入），不要去改那些流程本身的程式。
- 金鑰檔 `$CC_SECRETS_DIR/master.key`：不存在時 `PUT /integrations/notion/credential` 回清楚的錯誤（不自動產生）；產生方式寫在回報，由整合者放進 `scripts/env-up.sh`。

## 4. 各包的驗收條件

每條都要有測試。〔單〕單元、〔整〕整合（你寫、整合者跑）。

### E7（U7）
1. 〔整〕`user_admin` 建本機帳號（密碼少於 12 字元回 400）、給專案 operator → 該帳號登入看得到那個專案。
2. 〔整〕停用帳號 → 既有 session 立即失效、不能登入；重新啟用後可登入。
3. 〔整〕重設密碼 → 回應只出現一次一次性密碼；舊 session 失效；用一次性密碼登入後，在換密碼之前其他端點一律 403 `password_change_required`；換完恢復正常。
4. 〔整〕非 `user_admin` 打每一個管理端點都是 403；agent token 是 401／403。
5. 〔整〕專案 owner 能管自己專案的成員，管別的專案回 404／403；不能把自己從唯一的 owner 移除。
6. 〔整〕不能移除最後一位 `user_admin`；不能改自己的全域角色；不能停用自己。
7. 〔整〕移除角色或專案授權 → 該使用者的 session 立即失效。
8. 〔整〕預設授權：建規則後新建的專案自動授權；`apply_default_grants` 重複呼叫不重複；「套用到全部既有專案」只寫一筆彙總 audit。
9. 〔整〕AD 帳號（`auth_source = 'ad'`）：重設密碼回 409；可以停用。
10. 〔整〕使用者列表：搜尋、每頁 50、回傳來源、狀態、全域角色、專案授權數、最後登入；不回任何雜湊。
11. 〔單／整〕每個動作一筆 audit，含操作者、對象、前後值；audit 與 log 都沒有密碼或一次性密碼。
12. 〔單〕`expected_version` 過期回 409、資料不變。

### E3（G7）
1. 〔整〕具 `project_creator` 或任一專案 owner 的人送出構想 → 提案 `planning`；其他人 403。
2. 〔整〕規劃 agent（`plan` 能力）領到規劃工作、交回名稱＋規格草稿＋任務提案 → 提案 `awaiting_owner`。沒有 `plan` 能力的 agent 領不到。
3. 〔整〕交回的提案 schema 錯或有循環依賴 → 退回重做；第 3 次仍不合格 → 開一筆 attention，提案標示失敗。
4. 〔整〕指定的 owner 按「建立專案」→ 看板、專案、草稿規格版本（`author_kind = agent`）、提案人 operator、核准者 owner 都建立；重按不重複建立。不是指定 owner 的人按 → 403。
5. 〔整〕owner 退回並附意見 → 提案回到 `planning`，下一次規劃的指示裡有那段意見。
6. 〔整〕agent token 打核准規格、materialize、建立專案、受理提案端點 → 401／403。
7. 〔整〕agent 起草的版本未經 owner 核准：materialize 被拒、不會派工。
8. 〔整〕既有專案「請 AI 起草」→ 新草稿版本標示 agent 作者；已核准的舊版本與進行中的任務不變；討論串的人類留言出現在規劃指示裡。
9. 〔整〕agent 主動提出的構想進佇列但要人「受理」才開始規劃；每個 agent 未決提案超過 2 個時新的被拒。
10. 〔單〕規劃 attempt 的 runner 設定：workspace 唯讀、沒有 push 的指令；嘗試寫檔被擋並記錄。
11. 〔單〕規劃輸出含疑似秘密 → 不存檔、回報原因。
12. 〔單〕`board_factory.create_project`：六欄範本含「等待處理」、同 key 不重複建立、呼叫 `users.apply_default_grants`。
13. 〔整〕提案列表只回自己提的、自己是指定 owner 的、或自己有 `project_creator` 的。

### E5（I7）
1. 〔整〕`project_creator` 或 `repo_admin` 可開始匯入；viewer／一般 operator 403。
2. 〔整〕第 1 步只能選檢查通過的 repo target；未通過的回 409 並說明。
3. 〔單／整〕第 2 步評估逐項回報（有 `main`、`main` 受保護、有 CI 設定、有測試指令、repo 大小、未合併 MR 數）；不合格不擋下一步，每項帶後果說明；沒有 CI 時建議第一個任務是補 CI。
4. 〔整〕第 3 步建看板並綁成專案；重跑不重複建立。也可選既有看板。
5. 〔整〕第 4 步綁 repo，結果與專案 Repository 頁的綁定相同。
6. 〔整〕第 5 步授權生效（被指定的人登入看得到專案）。
7. 〔整〕第 6 步沒有 `fleet_admin` → 403，該步狀態為「請管理員完成」，其他步驟仍可做；缺 dev／review／validation 任一種能力時回傳提示。
8. 〔整〕第 7 步「請 AI 起草」呼叫 `planning.request_spec_draft`；「我自己寫」直接標完成。
9. 〔整〕任一步重跑、或中途重新讀取 → 狀態正確接續；每步回傳 完成／待辦／被擋的原因。
10. 〔整〕匯入清單只回自己開始的（`repo_admin` 看全部）。
11. 〔單〕`import-repo.sh` 在非 sandbox 環境拒絕執行。

### E6（N7）
1. 〔整〕`repo_admin` 輸入 key（要重新輸入自己的密碼）→ 狀態「已設定」與後 4 碼；非 `repo_admin` 403；密碼錯 403。
2. 〔整〕API 回應、audit、`engine` 資料庫任何明文欄位都找不到 key（測試用一個可辨識的假 key 全文搜尋）。
3. 〔單〕`secretbox`：AES-256-GCM 來回正確；密文被改或金鑰不同 → 解密失敗；金鑰檔不存在或權限過寬 → 拒用。
4. 〔整〕`$CC_SECRETS_DIR/notion/token` 檔案與資料庫並存時以檔案為準，狀態回傳註明來源。
5. 〔整〕專案 owner 設定目的地（選單來自假 Notion 的 search）；operator 設定回 403。
6. 〔整〕規格核准後手動歸檔 → 假 Notion 收到正確結構；原文件查得到 Notion 連結與時間；再歸檔一次更新同一頁；digest 沒變不送出。
7. 〔單〕超過 100 區塊分批、每段超過 2,000 字自動分段，順序不變、內容不少。
8. 〔單〕內容含疑似秘密 → 拒絕並說明；任務摘要與測試報告只含連結，不含證據檔、附件本體、原始 log、diff。
9. 〔單／整〕429 依 `Retry-After`、5xx 與逾時指數退避，最多 8 次；超過 → `failed` 並開 attention；手動重送成功。主流程（核准、合併）不受影響。
10. 〔整〕每種類型第一次歸檔要先取預覽並確認，未確認回 409；預覽內容等於實際送出的內容。
11. 〔整〕自動歸檔開關預設全關；打開後對應事件觸發歸檔；移除 key 或關閉後不再送出。
12. 〔整〕目的地頁面沒有分享給整合 → 清楚的錯誤訊息。
13. 〔單〕對外每秒不超過 3 次請求。

### E4（D7）
1. 〔單〕`normalize`：`alice`、`alice@corp.example`、`CORP\alice` → `alice`。
2. 〔單〕`escape_filter`：`*`、`(`、`)`、`\`、NUL 都被跳脫；含這些字元的帳號查不到別人。
3. 〔單〕空密碼直接拒絕，連線工廠沒有被呼叫。
4. 〔單〕搜尋結果 0 筆或多於 1 筆 → 失敗；使用者 bind 失敗 → 失敗；已停用（`userAccountControl` 停用位元）→ 失敗。四種失敗對呼叫端無法區分。
5. 〔單〕連線設定：只有 LDAPS、`CERT_REQUIRED`、檢查主機名；沒有任何參數可以關掉。逾時 10 秒。
6. 〔單〕AD 連不上 → `AdUnavailable`（登入端會顯示「AD 目前無法連線」）。
7. 〔單〕`ad_login.login`：第一次登入自動建立、沒有任何角色與授權；之後登入更新顯示名稱與 Email；AD 改名後（同 `objectGUID`）仍是同一列。
8. 〔單〕同名本機帳號存在 → AD 不接手；被本機停用的 AD 帳號 → 失敗。
9. 〔單〕`recheck`：未到週期不查；查不到或停用 → session 被撤銷；AD 連不上 → 續用。
10. 〔單〕密碼不出現在回傳值、例外訊息、log。
11. 〔整〕`/settings/auth` 限 `user_admin`；回傳是否啟用、主機、憑證到期日、密碼檔狀態（已設定／缺少／權限錯誤）；任何欄位都沒有密碼。
12. 〔整〕`POST /settings/auth/test` 逐項回 TLS、查詢帳號 bind、搜尋指定帳號的 pass／fail。
13. 〔整〕對測試 LDAP：D7-001 – D7-005 的登入情境（整合者接好 `auth.login` 之後執行）。憑證不被信任或主機名不符 → 拒絕連線。

## 5. 第二波：畫面（第一波整合後另行發布）
`/settings/users` 與專案成員、提案頁與規格作者標示、`/settings/integrations` 與各頁的歸檔按鈕、`/settings/auth` 與登入頁訊息、`/projects/import` 精靈。接口照第一波各包回報的 API 形狀。
