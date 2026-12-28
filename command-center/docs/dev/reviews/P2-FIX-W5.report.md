# FIX-W5 回報：匯入既有專案精靈（W5）審查後修正

依 `docs/dev/tickets/p2/FIX-W5.md`、`docs/dev/reviews/P2-RW5.result.md`、`docs/dev/P2-WEB-CONTRACT.md` §1。沒有 commit。

## 驗證結果（我能跑的）
- `npx tsc -p web`：通過，沒有錯誤。
- `npx playwright test -c tests/web-unit/playwright.config.ts`：**244 passed**（全部 web-unit；`p2-import.spec.ts` 52 例，其中 20 例是這次新增、5 例是這次改的）。
- RED：`.cc-dev/RED.txt`（實作前 23 例失敗，都是缺函式或舊行為）；GREEN：`.cc-dev/GREEN.txt`。
- e2e（`tests/e2e/ui/I7-*.spec.ts`）：**未執行**（我的環境連不到測試 stack，由整合者執行）。

## 改了哪些檔
- `web/src/p2-import.tsx`
- `tests/web-unit/p2-import.spec.ts`
- `tests/e2e/ui/I7-101.spec.ts`、`I7-102.spec.ts`、`I7-103.spec.ts`、`I7-104.spec.ts`（補強）；新增 `tests/e2e/ui/I7-105.spec.ts`、`I7-106.spec.ts`
- e2e 型別檢查：`npx tsc -p tsconfig.json`（根 tsconfig 涵蓋 `tests/**/*.ts`）通過。

沒有動 `web/src/p2-import.css`、`App.tsx`、`common.tsx`、`api.ts`、後端與 contracts。

## 逐項：審查問題 → 修正 → 測試

| # | 等級 | 修正 | web-unit 測試（全部通過） | e2e（未執行） |
|---|---|---|---|---|
| 1 | major | 開始匯入改用 `createStarter`：一次開始＝一把 Idempotency-Key。結果不明（離線、5xx、回應無法解析）時保留同一把鍵，並重新讀取匯入清單與 target，顯示 `import-start-pending`「再按一次同一列會沿用同一次請求，不會重複建立」；成功、明確被拒（4xx）、改選別的 target 才換鍵。後端 `POST /imports` 本來就以 `import-start:{user}`＋鍵重放（`api/p2_imports.py` `start_import`）。順便：404 的說法改成「找不到這個 repo target」（原本誤說找不到匯入）。 | `FIX-W5-1 開始匯入：伺服器已建立但回應遺失…`（假伺服器第一次提交成功但回應丟失，核對兩次的鍵相同、只有一筆匯入）、`FIX-W5-1 …5xx 也是結果不明…`、`FIX-W5-1 FIX-W5-9 …改選別的 target 會換鍵…`、`FIX-W5-1 開始匯入的錯誤：404 說的是 repo target` | — |
| 2 | major | 第 5 步待辦時多一個「不新增，完成這一步」（`import-grants-keep`，要確認）→ `PUT /grants {grants: []}`；第 6 步待辦時 fleet 管理員多一個「不新增，完成這一步」（`import-agents-keep`，要確認，確認文字列出仍缺的能力）→ `PUT /agents {agent_ids: []}`；缺能力的警告保留。`grantProblem([])` 改為合法（原測試鎖了比 API 嚴的限制，審查要求一併修正）。**後端已確認接受空清單並把步驟記為完成**：`domain/imports.py` `_grant_list` 對 `[]` 回空清單、`set_grants` 仍 `_record(..., "grants", {"count": 0})`；`set_agents` 對 `[]` 通過 `known == set(ids)` 並 `_record(..., "agents", {"count": 0})`。不需要整合者改後端。 | `FIX-W5-2 第 5 步待辦…`、`FIX-W5-2 第 6 步待辦…`（含畫面上有兩個按鈕、`data-missing` 仍在）、`W5-3 FIX-W5-2 授權：空清單可以送…`、`W5-3 授權：只增不減…`、`W5-3 I7-004 Agent…`（動作清單加上 keep） | I7-106（第 5 步 keep；fleet 管理員第 6 步 keep，缺能力警告仍在） |
| 3 | major | 拿掉 `usePoll(15000)`＋`setInterval(reload, 5000)` 的組合，改成單一的 `createPoller`：上一個請求結束後才排下一次（AI 起草中 5 秒，其他 15 秒）；慢回應照樣套用、不會重疊；動作完成時的 `reload()` 若遇到請求進行中，就在它結束後立刻再讀一次；401／403／404 停止；暫時錯誤沿用上次間隔；離頁（卸載）後的回應不套用。已有資料時的暫時錯誤顯示 `import-poll-warning`。 | `FIX-W5-3 自動更新的間隔…`、`FIX-W5-3 慢回應（比間隔還久）照樣套用…`、`FIX-W5-3 被拒（403／404）停止…卸載後的回應不套用` | — |
| 4 | major | `ownerState(imp, me)`：用第 5 步回傳的 `grants` 判斷目前帳號是不是專案 owner。不是 owner 或無法判斷（`/me` 失敗、沒有 grants）時，第 4、5、7 步的寫入操作全部隱藏；發起人看到 `import-not-owner` 說明。第 2 步評估與第 6 步（fleet_admin）不受影響。`/me` 讀不到時顯示 `import-me-error`。 | `FIX-W5-4 目前帳號是不是專案 owner…`、`FIX-W5-4 不是專案 owner 的發起人…`、`FIX-W5-4 被降成 viewer 的發起人重開頁面…` | I7-103 新增「授權錯誤與失去 owner」「非發起人 repo_admin 唯讀」 |
| 5 | major | 看板確認文字（新建與既有兩條路）都寫明「若使用者管理員設了預設授權，那些帳號也會自動取得這個專案的權限」。「綁定 repo」改為先讀 `GET /projects/{id}/repository`，再顯示確認（`import-repository-confirm`），文字寫明目前的綁定（沒有／本機／另一個 GitLab project 與連線／同一個）與會被換成什麼；讀不到時明說無法讀取並講可能的取代後果。 | `FIX-W5-5 看板確認…`、`FIX-W5-5 綁 repo 確認…` | I7-101（看板確認含「預設授權」、第 4 步走確認）、I7-105（既有看板）、I7-106（綁 repo 確認：取消不送、確認才綁） |
| 6 | major | 「請 AI 起草」送出前先取快照並清空補充說明（`sendSpecAi`），所以 422 `secret_detected` 後欄位與 state 都沒有原文；錯誤訊息明講「疑似含有敏感資訊，系統沒有送出也沒有保存，欄位已清空，請移除後重新填寫」，不回顯內容。 | `FIX-W5-6 補充說明送出前就清空欄位…` | I7-104 新增「敏感補充說明 → 欄位清空」 |
| 7 | minor | 評估回 200 但 `complete: false` 時不再顯示「評估完成」，改成面板錯誤「這次評估沒有完成：原因」（`assessOutcome`）；測試工具分成偵測到／確定沒有／無法判斷三種說法（`toolText`，`data-state`）。會讓頁面重新讀取的錯誤（403／404／409，例如 `assessment_superseded`）改顯示在步驟清單上方的頁面層級 `import-flash`，步驟切換、面板卸載也不會消失（要按「知道了」或下一個動作才清掉）。 | `FIX-W5-7 評估回 200 但沒有完成…`、`FIX-W5-7 測試工具…`、`FIX-W5-7 會重新讀取的錯誤…頁面層級…`、`FIX-W5-7 評估沒有完成、工具無法判斷時…` | — |
| 8 | minor | user_admin 的帳號建議改為依輸入搜尋（`GET /users?q=…&page=n`，300ms debounce），有 `next_page` 時可「列出更多帳號」；`import-grant-people` 以 `data-state` 分載入中／找不到／失敗（可重試）／有建議；非 user_admin 照舊手動輸入。 | `FIX-W5-8 帳號候選依輸入搜尋…` | — |
| 9 | minor | 開始請求完成前離開頁面：`createStarter.cancel()` 在卸載時呼叫，慢回應不再導頁；回清單時清單本來就重新讀取。 | `FIX-W5-1 FIX-W5-9 …離開頁面後慢回應不導頁` | — |
| 測試缺口 | minor×3、major×1 | 見下方「e2e」。 | | |

審查「請求逐筆核對」裡順手修的：`GET /imports/targets` 403／404 改用 `Denied`（契約要求）；`/me` 失敗時的提示（見 #4）；`POST /imports` 404 的說法（見 #1）。

### 關於「修正被還原就會失敗」
每一項的判斷都抽成純函式並有 web-unit 測試；還原任一修正（例如把 `grantProblem([])` 改回錯誤、把 owner 判斷拿掉、把清空移回送出之後、把未完成評估當成完成）對應的測試會失敗。限制：元件層的「接線」（例如詳情頁是否真的用 `createPoller` 而不是 `setInterval`、列表頁是否真的用 `createStarter`）在不開瀏覽器的 web-unit 測不到；這部分只能靠程式審查與 e2e。

## API 形狀（這次用到、沒有新增端點）
- `POST /imports`，header `Idempotency-Key`（結果不明時重用），body `{repo_target_id}` → 201 full view。
- `PUT /imports/{id}/grants` body `{grants: []}` → 200 full view，第 5 步 `done`。
- `PUT /imports/{id}/agents` body `{agent_ids: []}` → 200，第 6 步 `done`（需 fleet_admin，否則 403 `details.code = needs_fleet_admin`）。
- `GET /projects/{id}/repository` → `{project_id, repo_binding: 'local'|'gitlab'|null, locked, can_change, target: {id, connection_name, project_path, gitlab_project_id, check_ok, web_url}|null}`（第 4 步確認前讀；需專案 viewer 以上）。
- `GET /users?q=<text>&page=<n>` → `{items: [{username, disabled, …}], next_page: number|null}`（限 user_admin）。
- `PUT /imports/{id}/spec` 422 `secret_detected`（`domain/planning.py`）。

## 整合者補充的處理
- 第 2 項：照建議做了「不新增，完成這一步」，並確認後端接受空清單（見上表 #2），**不需要改後端**。
- 只有 fleet_admin 的人找不到第 6 步：沒有做清單入口；第 6 步畫面原本就有可複製的網址（`import-share-url`＋「複製網址」），這次沒有改。
- 第 5 項：確認文字寫明目前綁定與會被換成什麼（見上表 #5）。

## e2e（未執行）
全部**未執行**。整合者先前改過的部分（前置條件、`consoleGuard.allow(...)`、狀態相依的斷言）都保留；新寫的會故意製造 4xx 的地方都用 `consoleGuard.allow` 宣告了。沒有刪測試、弱化斷言或 skip。

| 檔案 | 補了什麼（對應審查「測試有效性」） |
|---|---|
| I7-101 | 評估項目必須剛好六項、逐列比對；`import-test-tool` 的 `data-tool` 等於 API 值；看板確認含「預設授權」、取消不建立任何東西（API `project_id` 仍為 null）；六欄真的存在（Engine `list_mapping` 六個 key、各對應看板上不同且存在的 list，用 Planka service user 的 API key 讀）；第 4 步走新的確認（「目前沒有綁定」＋`cc-sandbox/app2`）；第 5 步確認用鍵盤（Enter）；完成頁點「任務頁」→ 網址帶 `project_id`、有專案篩選 chip。 |
| I7-102 | 原例：六項名稱與 `data-tool`。新例「缺 CI／main 未保護」：用 sandbox GitLab 的 `cc-sandbox/i7-weak`（只有 README），斷言 `main_protected`、`has_ci`、`has_test_command` 都 fail 並顯示 API 的後果、`import-first-task` 含「補 CI」。 |
| I7-103 | 新例一：不存在的帳號 → 400，`import-grants-error` 是中文、含帳號名、不是英文原文，步驟仍是待辦；用 `engine-admin` 把發起人降成專案 viewer 後重新整理 → `import-not-owner`，第 4、5、7 步展開後沒有任何寫入控制項。新例二：不是發起人的 repo_admin 看到 `import-readonly`，第 2、3、4、5、7 步沒有寫入控制項。 |
| I7-104（審查 major） | 原例保留。新例一：**實際驅動一個 `plan` agent**（以 agent token 直接打 runner API：`POST /runner/claim`、`/attempts/{id}/events`、`/attempts/{id}/finish`），依序斷言 已請求 → 規劃中 → 等待回答（`import-spec-proposal` 連到 `/proposals/{id}`，經 API 回答）→ 三次失敗 → 失敗（「再請 AI 起草一次」「改成我自己寫」）→ 重試產生新 `request_id` → 成功 → 第 7 步完成、`import-spec-drafted`，API 查到 `author_kind = agent`、`author_agent_id` 是那個 agent 的草稿版本。新例二：補充說明含 `AKIA…`（執行時組出 AWS 文件的範例 key）→ 422，`import-spec-error` 含「敏感」、欄位清空、沒有記錄；接著三次失敗後「改成我自己寫」：取消不送、確認後完成且 `data-mode=self`。 |
| I7-105（新） | 既有看板：list 重複 → 表單錯誤、沒有確認；確認文字含看板 id 與「預設授權」、取消不綁；`board_not_available` → `import-flash`；補 Planka 編輯者成員後鍵盤確認成功、`list_mapping` 等於填的六欄；另一筆匯入綁同一個看板 → `import-flash`「已經是另一個專案的看板」、仍只有一個綁定。 |
| I7-106（新） | 綁 repo 確認文字；取消後 API 第 4 步仍是待辦；確認才綁。`import-grants-keep` → 第 5 步完成、授權不變。持有 fleet_admin 的 operator 打開轉交網址 → `import-agents-keep` → 第 6 步完成、沒有指派 agent，`import-agents-missing` 仍顯示 `dev,review,validation`。 |

整合者執行前要知道的：
- **I7-102 的新例會在 sandbox GitLab 建一個永久的 project `cc-sandbox/i7-weak`**（用 root token，第一次執行時建立，之後重用），並登記一個新的 repo target 跑測試連線；之後其他套件的 target 清單會多這一筆。假設 sandbox GitLab 支援 `initialize_with_readme`＋`default_branch=main`。不想要的話可以先只跑其他案例。
- **I7-104 的規劃 agent**：新註冊的 agent 一開始是 idle、heartbeat 是新的，排程器可能立刻把工作租給它，所以等斷言完「已請求」才註冊；重試後接受 `requested` 或 `planning`。G7 等套件留下的、沒有專案的規劃提案會被任何 plan agent 先領走，所以測試會先以 project_creator 身分經 API 拒絕它們。這依賴 `workers: 1`。
- 協定細節的來源：`api/app.py:552-602`、`domain/runner_gateway.py:43-75,200-205,281-284`、`domain/planning.py:22-47,263-299`、`runner/cc_runner/plan.py:208-218`；成功的草稿內容沿用 `tests/integration_p2/test_imports.py` 的 `PLAN_DOC`。
- 我改掉了 agent 原本在 I7-103 寫的一個斷言（「400 後頁面會重讀，看得到背後新加的授權」）：畫面刻意不在 400 後重讀（web-unit 的 `reloadAfter` 測試鎖定這一點），那個斷言只會在 15 秒輪詢剛好落在 10 秒窗內時通過，會時好時壞。403／404／409 的重讀改由 web-unit 的 `errorPlace` 與降權後的情境涵蓋。
- 沒有涵蓋：匯入清單跨頁分類與去重（要建超過一頁的匯入）、評估競爭、網路重試、離頁。這些的邏輯在 web-unit 的 `createStarter`／`createPoller` 測試裡。

## 保守的選擇與疑問
- 完成頁是否還要每 15 秒重讀：審查列為待確認、工作單沒有指定。我維持原行為（繼續 15 秒），只把起草中的 5 秒與一般的 15 秒合併成同一個不重疊的輪詢器。若要完成後停止，改 `pollInterval` 在 `complete` 時回 0 即可。
- 「請 AI 起草」送出前就清空補充說明：網路失敗時使用者要重打，這是為了避免敏感內容留在畫面而刻意的取捨。
- owner 判斷用第 5 步回傳的 `grants`（後端只在 full view 回）。無法判斷時一律隱藏寫入操作（後端本來也會擋）。
- 會重新讀取的錯誤一律放到頁面層級（不只評估），因為任何重讀都可能讓目前展開的步驟換掉。
- 審查「其他」段落建議把 busy 狀態提升到詳情層（收合再展開可再送一次評估）：沒有列入編號問題，後端以序號淘汰舊結果，這次沒有做。
- `web/src/App.tsx:128` 匯入入口未依角色隱藏：屬整合者維護的檔案，我沒有改；建議只對有 `project_creator` 或 `repo_admin` 的人顯示。
