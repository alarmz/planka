# PM 系列開發契約（ADR-0028）

整合者維護。工作單（`docs/dev/tickets/pm/PM-*.md`）講「要做到什麼」；這份講「誰改哪些檔、彼此怎麼接」。兩者衝突時以工作單的驗收條件為準並在回報寫出來。

## 1. 工作方式（每個工作包都一樣）
1. 必讀：`docs/dev/tickets/pm/README.md`、你的工作單、`docs/adr/ADR-0028-pm-views.md`、這份契約。
2. **只改自己擁有的檔案（§2）**。需要動別的檔案時不要改，在回報寫出要改什麼、為什麼。
3. TDD：每一條驗收條件先寫測試、確認失敗，把失敗輸出存到 `.cc-dev/RED.txt`；再實作到通過，輸出存 `.cc-dev/GREEN.txt`。不可刪測試、弱化 assert、skip、xfail。測試名稱或註解標上 requirement 編號（例如 `PM1-R3`）。
4. 測試放哪裡：
   - 純邏輯 → 單元測試 `tests/unit/engine/`、`tests/unit/runner/`。
   - 需要資料庫的行為 → `tests/integration_pm/test_<你的主題>.py`，照 `tests/integration_f1f2/test_assign.py` 的寫法（`cc_testkit.stack.Stack`、`engine_as('operator'|'owner'|'viewer')`、`seed_board`、`cc_testkit.fleet` 的 runner 輔助）。需要「某一列發生在指定時間」時用 `cc_testkit.dbw.execute(sql, **params)` 直接改測試資料庫的時間欄位（只能用在測試）。**你的環境連不到測試資料庫，整合測試由整合者執行**；照樣要寫，回報標「未執行」。
   - web 純函式 → `tests/web-unit/<名稱>.spec.ts`（`npx playwright test -c tests/web-unit/playwright.config.ts`，不開瀏覽器，你可以執行）。
   - 畫面 → `tests/e2e/ui/PM<單號>-<序號>.spec.ts`，照 `tests/e2e/ui/UI-003.spec.ts` 的寫法（檔頭 Given／When／Then、`case_id` annotation）。**由整合者執行**，回報標「未執行」。
5. 你可以執行的驗證（在 `command-center/` 下）：
   `PYTHONPATH=tools:engine:runner .venv/bin/pytest tests/unit tests/contract -q -p no:cacheprovider`、`.venv/bin/ruff check engine runner tools tests`、`.venv/bin/mypy`、`npx tsc -p web`、上面的 web-unit。
6. 不 commit。完成後把回報寫到 `.cc-dev/REPORT.md`：逐條驗收條件 → 對應的測試與結果（通過／未執行）、改了哪些檔、需要別的工作包或整合者配合的事、對工作單的疑問。
7. 不連外部網路、不讀寫工作目錄以外的檔案、不輸出任何密碼或 token。不要中途停下來問問題：不確定時照工作單與 ADR 做最保守的選擇並寫進回報。
8. 已經定好、**不要改**的東西：四個 migration（0019–0022，資料表已定）、`contracts/openapi/engine-v1.yaml`（路徑已登記；要改請寫在回報）、`api/pm.py`、`domain/stages.py`、`web/src/stages.ts`、`web/src/route.ts`、`web/src/App.tsx`、`web/src/common.tsx`、`web/src/api.ts`、`web/src/styles.css`。

## 2. 工作包與檔案擁有權

### 第一波（平行）
| 包 | 工作單 | 擁有的檔案 |
|---|---|---|
| W1 | PM-1 | `engine/cc_engine/domain/task_query.py`、`api/pm_tasks.py`、`tests/unit/engine/test_task_query.py`、`tests/integration_pm/test_task_query.py` |
| W2 | PM-5（後端） | `domain/my_inbox.py`、`api/pm_inbox.py`、`tests/unit/engine/test_my_inbox.py`、`tests/integration_pm/test_inbox.py` |
| W3 | PM-9（後端＋runner） | `domain/guidance.py`、`api/pm_guidance.py`、`domain/runner_gateway.py`（只改 claim 記錄 revision 與 `instructions` 回傳 `guidance`）、`api/app.py`（只改 `attempt_json` 加 `guidance_revision`）、`runner/cc_runner/live.py`（只改 `prompt`）、`tests/unit/engine/test_guidance.py`、`tests/unit/runner/test_live_guidance.py`、`tests/integration_pm/test_guidance.py` |
| W4 | PM-7（後端） | `domain/milestones.py`（CRUD、健康度）、`api/pm_milestones.py`、`domain/overview.py`（只加 dashboard 的新欄位）、`domain/service.py`（只在 `task_json` 加 `milestone_id`）、`tests/unit/engine/test_milestones.py`、`tests/integration_pm/test_milestones.py` |
| W5 | PM-2 | `web/src/tasks.tsx`、`web/src/viewstate.ts`、`web/src/controls.tsx`（新的共用小元件：篩選選單、chip、下拉）、`web/src/pm-tasks.css`、`web/src/overview.tsx`（只把專案的狀態數字改成連結）、`tests/web-unit/viewstate.spec.ts`、`tests/e2e/ui/PM2-*.spec.ts` |
| W6 | PM-6 | `domain/insights.py`、`api/pm_insights.py`、`web/src/insights.tsx`、`web/src/duration.ts`、`web/src/pm-insights.css`、`tests/unit/engine/test_insights.py`、`tests/integration_pm/test_insights.py`、`tests/web-unit/duration.spec.ts`、`tests/e2e/ui/PM6-*.spec.ts` |
| W7 | PM-4（後端）＋PM-5（畫面） | `domain/views.py`、`api/pm_views.py`、`tests/unit/engine/test_views.py`、`tests/integration_pm/test_views.py`；`web/src/inbox.tsx`、`web/src/pm-inbox.css`、`tests/e2e/ui/PM5-*.spec.ts` |
| W8 | PM-9（畫面）＋PM-7（里程碑頁） | `web/src/guidance.tsx`、`web/src/milestones.tsx`、`web/src/pm-project.css`、`tests/e2e/ui/PM9-*.spec.ts`、`tests/e2e/ui/PM7-*.spec.ts` |

### 各包負責的驗收條件（第一波）
| 包 | 驗收條件 |
|---|---|
| W1 | PM-1 全部（R11 人工量測除外） |
| W2 | PM-5 的 R1–R9 |
| W3 | PM-9 的 R1–R9、R15、R16 |
| W4 | PM-7 的 R1–R7，以及 R12 的整合測試部分（`group_by=milestone` 由 W1 實作，W4 只提供資料） |
| W5 | PM-2 全部 |
| W6 | PM-6 全部（R12 連到任務頁：只要連結的網址正確） |
| W7 | PM-4 的 R5、R6、R10、R11；PM-5 的 R10–R14 |
| W8 | PM-9 的 R10–R12；PM-7 的 R9、R11、R13 在里程碑頁上的部分 |

畫面包（W5–W8）開發時後端可能還沒完成：照工作單與本契約的回傳形狀寫，畫面測試由整合者在整合後執行。

### 第二波（第一波整合後）
PM-3 看板、PM-4 的畫面（view 側欄）、PM-7 在總覽與任務頁上的顯示、PM-9 在 attempt 清單上的版本顯示、PM-8。第一波的畫面包請**輸出小元件**讓第二波接上，不要自己去改 `App.tsx`／`overview.tsx`：
- W8：`milestones.tsx` 匯出 `HealthBadge({ health, reasons })`、`NextMilestone({ m })`、`MilestoneSelect({ taskId, projectId, value, canEdit, onChange })`。
- W5：`tasks.tsx` 的清單列做成可匯出的 `TaskRow`，`controls.tsx` 的元件都要匯出。

## 3. 接口

### 3.1 後端共同做法
- 路由寫在自己的 `api/pm_*.py` 的 `register(app, cfg, api)` 裡。共用工具在函式內 `from cc_engine.api import app as base` 取得：`base._user(conn, request)`（登入者，含 `id`、`username`）、`base._grant(conn, user, project_id, need)`（`need`：`viewer`／`operator`／`owner`，不足或無權限會丟出 404／403）、`base._uuid`、`base._shape`（驗 body）、`base._bad`（400）、`base.tx(cfg.db_dsn)`。錯誤用 `cc_engine.domain.errors` 的 `ApiError`、`not_found()`、`conflict()`。
- 專案權限：`engine.project_grants(project_id, user_id, role)`，`role` 是 `owner`／`operator`／`viewer`。系統角色在 `engine.user_roles`（`fleet_admin`、`repo_admin`）。
- 寫入都要寫 audit：`service.audit(conn, f"user:{u['username']}", "<動作>", "<物件>:<id>", "ok", request.state.cid)`（`cc_engine.domain.service`）。
- 回傳的時間用 `service.iso()`。
- 路徑與方法以 `contracts/openapi/engine-v1.yaml` 的 PM 區塊為準；請求與回傳內容以工作單為準，下面只補工作單沒寫明的地方。

### 3.2 補充的內容定義
- **PM-1 `GET /tasks`**：重複參數用 FastAPI 的 `list[str] = Query(None)`。`items` 每筆 ＝ `service.task_json(row)` 經 `base._task_extras` 後，再加 `project_name`、`agent_id`、`agent_unix_user`、`milestone_id`。`group_by=milestone` 用 `engine.milestones.name` 當 `label`，沒有里程碑的 key 是 `none`、label「沒有里程碑」。`group_by=agent` 的 label 是 `unix_user`，沒有的 key `none`、label「未指定」。狀態的 label 與排序用 `domain/stages.py`（label 的中文在 `task_query.py` 內自己定義一份對照，與 `web/src/common.tsx` 的 `STATE_LABEL` 相同）。
- **PM-4 `/views`**：`POST` body `{ name, query, project_id? }` → 201 與該 view；`PATCH` body `{ name?, query? }`；`DELETE` → 204。`query` 允許的鍵：`project_id state priority agent_id milestone_id q sort group layout collapsed`。view 的 JSON：`{ id, name, project_id, project_name, query, can_edit, updated_at }`。
- **PM-5 `GET /me/inbox`**：`type` 篩選的四個值對應：`question`；`approval`（核准規格、核准任務、核准合併）；`release`；`attention`。每個 item 的 `type` 是細分的六種：`question`、`spec_approval`、`task_approval`、`merge_approval`、`release`、`attention`。`link` 是 web 路徑（例如 `/tasks/<id>`、`/specs/<spec_id>`）。`POST /me/inbox/read` body `{ keys: string[], read: boolean }`；`{ "all": true, "read": true }` 表示全部標為已讀。
- **PM-6 `GET /insights`**：如工作單（已拿掉 `p90_s` 與 agent 的 `first_pass`）。`stages[].stage` 用 `stages.py` 的 key，另帶 `label`。
- **PM-7**：`GET /projects/{id}/milestones` → `{ health, health_reasons, status_note, status_note_by, status_note_at, can_edit, can_edit_note, items: [{ id, name, target_date, done, total, overdue, overdue_days }] }`。`POST` body `{ name, target_date? }`；`PATCH` body `{ name?, target_date? }`；`PUT /tasks/{id}/milestone` body `{ milestone_id: string | null }` → Task；`PUT /projects/{id}/status-note` body `{ note }`。`/dashboard` 每個專案加 `health`、`health_reasons`、`status_note`、`next_milestone`。
- **PM-9**：如工作單。`GET /projects/{id}/guidance` 另帶 `can_edit`。`PUT` body `{ content, base_revision }`（還沒有任何版本時 `base_revision` 為 0）。
  `domain/guidance.py` 提供 `current(conn, project_id) -> dict | None`（`{content, revision, ...}`）與 `at(conn, project_id, revision) -> dict | None`，W3 自己在 `runner_gateway` 使用。

### 3.3 畫面共同做法
- 頁面元件的名稱與 props 已在空殼檔裡定好（`TasksPage`、`InboxPage`、`InboxBadge`、`InsightsPage`、`MilestonesPage`、`GuidancePage`），`App.tsx` 已經接好路由與選單，**不要改名**。
- 取資料用 `api<T>()`、`post()`、`put()`（`web/src/api.ts`）與 `usePoll`（`web/src/common.tsx`）。`api.ts` 沒有的方法（PATCH、DELETE）用 `api(path, { method: 'PATCH', body: JSON.stringify(...) })`。
- 型別宣告放在自己的檔案裡，不要改 `api.ts`。
- 樣式放在自己的 css 檔並在自己的 tsx 檔 `import './pm-xxx.css'`；顏色只用 `styles.css` 的變數；狀態用現有 `.pill.st-<STATE>`。
- 網址狀態用 `useSearch()`（`route.ts`）；導覽用傳進來的 `go(path)`（可帶 query string）。
- 專案頁籤：`<Crumb projectId={...} go={go} trail={[{ label: '…' }]} tab="milestones" />`（空殼檔已示範）。
- 相對時間：W5 在 `controls.tsx` 匯出 `ago(ts: string | null): string`（「剛剛」「3 分鐘前」「2 小時前」「昨天」「3 天前」，超過 7 天用日期）；其他包在第一波先各自用 `fmt()`，第二波統一。
- README 的 UX 規則每一條都適用：三種狀態（載入、空白、錯誤）、鍵盤可操作、`data-testid`、1024px 不橫向捲動。

## 4. 第二波（第一波修正合併之後）

工作方式同 §1。第二波的畫面測試一樣由整合者執行。

| 包 | 工作單 | 擁有的檔案 |
|---|---|---|
| X1 | PM-3 看板；PM-7 在任務頁清單上的里程碑（R12 的畫面部分）；把 X2、X4 的元件掛進任務頁 | `web/src/tasks.tsx`、`web/src/viewstate.ts`、`web/src/controls.tsx`、`web/src/pm-tasks.css`、新檔 `web/src/board.tsx`、`web/src/pm-board.css`、`tests/web-unit/viewstate.spec.ts`、新檔 `tests/web-unit/board.spec.ts`、`tests/e2e/ui/PM3-*.spec.ts`、`tests/e2e/ui/PM7-1*.spec.ts`（清單的里程碑篩選與分組） |
| X2 | PM-4 的畫面（R1–R4、R7–R9、R12、R13） | `web/src/views.tsx`、`web/src/pm-views.css`、`tests/web-unit/views.spec.ts`、`tests/e2e/ui/PM4-*.spec.ts` |
| X3 | PM-7 在總覽與任務頁的顯示（R8、R10、R14）；PM-9 的 R13（attempt 顯示指引版本） | `web/src/overview.tsx`（專案表：健康度標記、下一個里程碑欄、依健康度排序）、`web/src/App.tsx`（**只改** `TaskPage` 的資訊區與 attempt 清單）、`tests/e2e/ui/PM7-2*.spec.ts`、`tests/e2e/ui/PM9-1*.spec.ts` |
| X4 | PM-8 全部 | `web/src/palette.tsx`、`web/src/peek.tsx`、新檔 `web/src/hotkeys.ts`、`web/src/pm-palette.css`、`tests/web-unit/hotkeys.spec.ts`、`tests/e2e/ui/PM8-*.spec.ts` |

### 4.1 元件接口（空殼檔已放好，名稱與 props 不要改）
- **`views.tsx`（X2 實作，X1 掛載）**
  - `ViewSidebar({ go }: { go: (p: string) => void })`：任務頁左側的 view 清單（內建／我的／專案共用）。自己用 `useSearch()` 讀目前網址判斷哪一個是目前的 view。
  - `ViewActions({ go })`：工具列右側的「儲存檢視／更新檢視／另存新檢視」與名稱旁的「已修改」。
  - **網址規則**：網址永遠帶完整的畫面條件，`view=<id>` 只是標示來源。點 view → `go('/tasks?view=<id>&<該 view 存的 query>')`。網址只有 `view=<id>`（別人貼的短連結）時，`ViewSidebar` 讀到該 view 後用 `navigate(url, true)`（replace）補上完整條件；view 不存在時顯示「這個檢視已不存在」並改成 `/tasks`。所以 `tasks.tsx` 不需要知道 view 的內容，`viewstate.ts` 只要保留並忽略 `view` 這個鍵。
  - 內建 view 的 id 用 `builtin-active`、`builtin-attention`、`builtin-hold`、`builtin-merge`、`builtin-done`。
  - 「已修改」＝目前網址的條件（去掉 `view`、排序鍵後比較）與該 view 存的 `query` 不同；比較寫成純函式放在 `views.tsx` 匯出並有 web-unit 測試。
- **`peek.tsx`（X4 實作，X1 掛載）**：`PeekPanel({ taskId, onClose, go }: { taskId: string; onClose: () => void; go: (p: string) => void })`。唯讀；`Esc` 與 `Space` 由面板自己處理並呼叫 `onClose`。
- **`board.tsx`（X1）**：`Board({ items, go, onPeek })`，由 `tasks.tsx` 在 `layout=board` 時顯示。
- **`tasks.tsx`（X1）的掛載點**：頁面最外層 `<div className="tasks-layout">`：左 `<ViewSidebar go={go} />`、中間是原本的內容（工具列右側加 `<ViewActions go={go} />`）、右 `<PeekPanel … />`（有選到任務時）。清單列與看板卡片：`Enter` 開啟任務、`Space` 或列尾的「預覽」按鈕開預覽（呼叫掛載的 `PeekPanel`）。
- **`palette.tsx`（X4）**：`Palette({ go })` 已掛在外殼。`Ctrl/Cmd+K` 開啟；外殼右上角的「搜尋 Ctrl K」按鈕由 X4 以 `PaletteButton()` 匯出，整合者掛進 `App.tsx`。`?` 的快捷鍵說明也在這個檔。
- **`milestones.tsx` 既有匯出（X3、X1 使用，不要改它）**：`HealthBadge`、`NextMilestone`、`MilestoneSelect`、`HEALTH_LABEL`。需要改動時寫在回報。

### 4.2 第二波補充（整合者）
- **使用者原話**（2026-12-24）：「根據tickets 裡面要做的功能開工 最好能夠利用wroktree 平行開工使用 … 盡量使用本系統上面使用者的claude and codex 帳號」；寫工作單時的要求：「使用者界面要漂亮要符合UX 要府何人類使用 … 但是不要overdesign 專注於專案管理 和好用」。
- 第一波的審查修正已合併；`GET /projects` 現在有分頁（`?cursor=`、回 `next_cursor`），`web/src/duration.ts` 的 `readAllProjects` 可以直接用。
- **X3 多一項**（PM-R7 第 5 項）：從收件匣開啟提問時要定位到任務頁的提問面板。目前由 `inbox.tsx` 在導頁後找面板並捲動，新分頁開啟或直接貼網址不會定位。請讓任務頁在網址帶有定位資訊時（沿用 `inbox.tsx` 現在產生的連結格式；它沒有帶時用 `#questions`，並在回報寫明讓整合者改 `inbox.tsx`），於提問面板掛載時捲動定位一次。
- X1 不要改 `milestones.tsx`、`views.tsx`、`peek.tsx`；X2、X4 的元件在你開發時還是空殼（回傳 `null`），照 §4.1 的 props 掛上即可，e2e 只測你自己的部分。
- 快捷鍵（PM-8）：輸入框、textarea、select、contenteditable 有焦點時，單鍵快捷鍵一律不觸發；判斷寫成 `hotkeys.ts` 的純函式，X1 的清單／看板鍵盤操作也用它。X1 開發時 `hotkeys.ts` 還不存在：整合者已放一個最小版本（`isTyping(target)`），X4 可以擴充但不要改這個函式的名稱與意義。
- 不做的事（避免 overdesign）：看板拖曳、泳道、自訂欄位、view 的排序拖曳、命令面板的最近項目。
