# F1＋F2 開發介面契約（ADR-0020、ADR-0021）

整合者：alarm 的主 session。本文件是四個平行工作包（P1–P4）之間唯一的介面約定；要改介面請在回報裡提出，不要自行改。
凍結驗收（`contracts/` 既有內容、`tests/registry.json`、72 個 catalog 案例及其測試）不可改；只允許**向後相容的新增**（ADR-0007）。

## 0. 範圍調整（整合者依現有程式定案，與 ADR 文字不同處）
- **只有開發階段（dev attempt）可以提問**。狀態機只允許 `NEEDS_ATTENTION → READY|CANCELED`，本次不改狀態機；
  審查／驗證階段的意見照舊用 findings。
- 「這個回答會改變需求」**不轉 `HOLD`**（狀態機不允許）：任務留在 `NEEDS_ATTENTION`，question 維持 `open` 並設
  `spec_change_requested = true`，attention 訊息改為「需要修改規格」。

## 1. 資料（P1；migration `0015_task_questions.py`）
- `engine.task_questions`
  `id uuid pk`、`task_id`、`attempt_id`、`agent_id`、`kind text check in ('single','multi','text')`、`prompt text`（1–1000 字）、
  `options jsonb`（`[{"key":"1","label":"…"}]`；single／multi 2–8 個，key 為 `"1"`…`"8"` 依序；text 為 `[]`）、
  `min_select int`、`max_select int`、`requires_owner bool default false`、`state text check in ('open','answered','canceled')`、
  `spec_change_requested bool default false`、`answer jsonb`（`{"selected":["1","3"],"text":"…"}`）、`answered_by uuid`、`answered_at`、
  `asked_at default engine.now()`、`remind_at`、`reminded bool default false`、`planka_comment_id text`、`version int default 1`。
  partial unique index：每個 `task_id` 最多一筆 `state = 'open'`。
- `engine.attempts.state` 新增值 `needs_input`（若有 check constraint 一併放寬）。
- `engine.attentions` 新增 `kind text not null default 'fault'`（`fault`｜`question`｜`pin_wait`）。
- `engine.projects.list_mapping` 允許多一個鍵 `waiting`（P2 負責寫入與驗證；本 migration 不動既有資料）。

## 2. Python 介面
### 2.1 `cc_engine/domain/questions.py`（P1 實作；integration 分支已有同名 stub）
```python
MAX_PER_TASK = int(os.environ.get("CC_MAX_QUESTIONS_PER_TASK", "5"))
REMIND_S = int(os.environ.get("CC_QUESTION_REMIND_S", "86400"))

def validate_payload(p: dict) -> list[str]            # 純函式；回錯誤清單（空＝合格）
def validate_answer(q: dict, selected: list[str], text: str | None) -> list[str]   # 純函式
def ask(conn, t: dict, att: dict, agent: dict, payload: dict, cid: str) -> dict
    # t 已鎖定且 state == 'RUNNING'；建立 question、attention(kind='question', dedup_key=f"question:{t['id']}")、
    # 轉 NEEDS_ATTENTION、emit 'task.question_asked'。超過 MAX_PER_TASK → 不建立 question，改開 attention
    # (dedup_key=f"question_limit:{t['id']}") 並轉 NEEDS_ATTENTION。回傳 question_json 或 {"limit_exceeded": True}
def answer(conn, user: dict, task_id, question_id, body: dict, key: str, cid: str) -> tuple[int, dict]
    # body = {"selected": [...], "text": str|None, "spec_change": bool, "expected_version": int}
    # 權限：專案 operator／owner；requires_owner → 只有 owner。否則 ApiError 403／404（沿用 access.py 的慣例）。
    # 冪等：service.idempotent(scope=f"answer:{question_id}")。成功：question→answered、attention resolved、
    # 任務 NEEDS_ATTENTION→READY（service.transition）、emit 'task.question_answered'、audit。
    # spec_change=True：不回答，設 spec_change_requested，回 200 {"question":…, "task":{state, version}}。
    # 回傳 (200, {"question": question_json, "task": {"state": …, "version": …}})
def open_question(conn, task_id) -> dict | None
def list_for_task(conn, task_id) -> list[dict]
def clarifications(conn, t: dict) -> list[dict]       # 已回答者；給 envelope 用
def remind_due(conn, cid: str | None = None) -> int   # scheduler 週期呼叫；到期未答 → attention 嚴重度升一級、reminded=true；永不自動回答
def question_json(q: dict) -> dict                    # §3 的 Question
```
### 2.2 `cc_engine/adapters/planka/commands.py`（P2 實作）
```python
@dataclass(frozen=True)
class Command: name: str; args: tuple[str, ...]; text: str | None
def parse(comment_text: str) -> Command | None        # 不是以 "/cc " 開頭 → None；文法不合 → Command("help", …)
def execute(conn, user: dict | None, task: dict, cmd: Command, cid: str) -> str   # 回要貼回卡片的繁中結果訊息；永不 raise 到呼叫端
HELP_TEXT: str
```
指令：`answer <n>`｜`answer <n,n,…>`｜`answer <文字>`、`retry`、`hold`、`ready`、`cancel`、`assign <unix_user 或 agent 短 ID>`、`assign auto`、`help`。
`answer`→`questions.answer`；`retry/hold/ready/cancel`→現有 `service.command`；`assign`→`service.command`（`command="assign"`）。
`user` 由留言作者的 Planka user id 對 `engine.users.planka_user_id` 查得；查不到傳 `None`（回「帳號未對應」）。

### 2.3 `cc_engine/domain/fleet.py`（P3）
```python
def eligible_agents(conn, t: dict) -> list[dict]      # 可被指定的 agent：agent_projects 含該專案、capability 含 t['capability']、state 不在 ('disabled','draining')
def assign_errors(conn, t: dict, agent_id) -> list[str]   # 空＝可指定
def pin_wait_due(conn, cid: str | None = None) -> int     # READY 且 pinned_agent 無法接手超過 CC_PIN_WAIT_S(預設 900) → attention(kind='pin_wait', dedup_key=f"pin_wait:{task_id}")
```

建立任務時刻意保留 `pinned_agent` 不做資格檢查的行為，以相容凍結案例 F2-002。指定的 agent 沒有該專案 ACL 時，任務仍可建立，排程時顯示 `pinned_agent_unavailable`。後續透過 `assign` 指定時仍須檢查資格。

## 3. HTTP API（皆為新增；路徑前綴 `/api/v1`）
| 方法／路徑 | 擁有者 | 請求 | 回應 |
|---|---|---|---|
| `GET /tasks/{id}/questions` | P1 | — | `{"items":[Question]}`（新到舊） |
| `POST /tasks/{id}/questions/{qid}/answer` | P1 | header `Idempotency-Key`；body 見 2.1 | 200 `{"question":Question,"task":{"state","version"}}`；422 驗證失敗；409 已回答或版本不符；403／404 權限 |
| `GET /tasks/{id}/eligible-agents` | P3 | — | `{"items":[{"id","unix_user","state","busy":bool,"capabilities":[…]}],"pinned_agent":uuid|null}` |
| `POST /tasks/{id}/commands`（既有） | P3 | `command:"assign"` 的 `agent_id` 可為 `null`（取消指定） | 既有格式；不合格 422 `validation_failed`，`details.reasons:[…]` |

`Question`：`{"id","task_id","attempt_id","agent_id","agent_unix_user","kind","prompt","options":[{"key","label"}],"min_select","max_select",
"requires_owner","state","spec_change_requested","answer":{"selected":[…],"text":…}|null,"answered_by_username":str|null,"asked_at","answered_at","version","can_answer":bool}`
（`can_answer` 依呼叫者權限計算。）

既有回應的新增欄位（選填，向後相容）：
- Task：`open_question_id: uuid|null`（P1）、`pinned_agent_unix_user: str|null`（P3）。
- Attention：`kind`（P1）。Attempt `state` 多一個值 `needs_input`（P1）。
- `contracts/openapi/engine-v1.yaml`、`contracts/schemas/*.json` 的對應新增由 **P1** 統一修改（含 valid fixture）；P2–P4 不碰 `contracts/`。

## 4. Runner（P1）
- 提問方式（provider 無關）：provider 在工作目錄寫 `.cc/question.json`（內容＝question payload：`kind, prompt, options, min_select, max_select, requires_owner`）後以 exit 0 結束。
- runner：行程結束後若該檔存在 → 讀取、從工作樹移除（不得進 commit／candidate）、送出事件 `kind:"question"`（`data`＝payload），
  再呼叫 finish 並帶 `"outcome":"needs_input"`；此時不產生 candidate、不推 Git。
- Engine `finish`：`outcome == "needs_input"` 且 attempt 為 dev、exit 0、有合格的 question 事件 → attempt.state=`needs_input`、呼叫 `questions.ask`。
  payload 不合格 → attempt `failed`／`evidence_missing`，走現有失敗流程。`needs_input` 的 attempt **不計入** retry budget（`fleet.after_failure` 的 `used` 計數要排除）。
- envelope 新增選填 `clarifications: [{"question_id","kind","prompt","options","selected","text","answered_by","answered_at"}]`；
  runner 把它寫成工作目錄的 `.cc/clarifications.json`（同樣不得進 commit）。
- fake provider 新增 scenario：`ask_single`、`ask_multi`、`ask_text`、`ask_invalid`、`ask_then_success`（沒有 clarifications 時提問，有則成功）。

## 5. Planka 投影與卡片（P2）
- `projected_list(state, lists)`：`NEEDS_ATTENTION` 在 mapping 有 `waiting` 時回 `waiting`，否則 `review`（五欄看板行為不變）。
- `engine-admin bind-board --list-mapping` 接受五鍵或六鍵；新增 `engine-admin board-add-waiting --project-id … --list-id …`。
- 問題留言（outbox 事件 `task.question_asked` 觸發）：題目、編號選項、回答方式、任務頁連結；結尾 `cc-question:<id>`；重送不重複；
  送出後把 Planka comment id 寫回 `task_questions.planka_comment_id`。`task.question_answered` → 留言「已回答：…（由 <username>）」。
- inbox `commentCreate`：`data.item.{id,text,cardId,userId}`；dedup 用 comment id。忽略 service user 的留言與非 `/cc ` 開頭的留言。
  以卡片描述的 `cc-task:<task_id>` 標記找任務（未受管卡片忽略）。執行 `commands.execute`，把回傳文字貼回同一張卡（結尾 `cc-reply:<comment id>`，重送不重複）。

## 6. Web（P4）
- `web/src/api.ts`：新增型別 `Question`、`EligibleAgents`；Task／Attention 的新增欄位。
- 新檔 `web/src/questions.tsx`：`QuestionPanel`（`data-testid="question-panel"`；選項 `question-option`（input）；補充說明 `question-text`；
  「這個回答會改變需求」`question-spec-change`；送出 `question-submit`；錯誤訊息 `question-error`）、`QuestionHistory`（`question-history`、每列 `question-row`）。
  單選用 radio、多選用 checkbox、文字題只有 textarea。`can_answer=false` 時唯讀並說明原因。
- 任務頁：有 open 問題時 `QuestionPanel` 顯示在「操作」上方；執行紀錄下方顯示 `QuestionHistory`。attempt 狀態 `needs_input` 顯示「等待回答」。
- 任務頁「操作」區：指定 agent 下拉 `assign-select`（選項 `自動派工` ＋ eligible agents）、按鈕 `assign-apply`；任務資訊顯示 `assigned-agent`。
  已派工後唯讀並說明。
- 總覽「需要處理」：新增「類別」欄（`attention-kind`：`等你回答`／`系統異常`／`指定的 agent 無法接手`）與篩選 `attention-kind-filter`。
- 專案頁任務列：`open_question_id` 不為空時顯示標記 `task-question-mark`（文字「待回答」）。
- 文案一律繁體中文；不得出現橫向捲動（1024px）；沿用現有樣式類別。

## 7. 工作方式（每個工作包都一樣）
1. 只改自己擁有的檔案（各 ticket 有清單）；需要動別人的檔案時在回報裡寫出要改什麼，不要直接改。
2. TDD：先寫測試、確認失敗，把失敗輸出存到 `.cc-dev/RED.txt`；再實作到通過，輸出存 `.cc-dev/GREEN.txt`。
   不可刪測試、弱化 assert、skip、xfail。
3. 純邏輯（驗證、解析、資格判斷、文字產生）寫成純函式＋單元測試（`tests/unit/engine/`）。需要資料庫的行為寫整合測試放
   `tests/integration_f1f2/`（照 `tests/integration/` 的寫法）；你的沙箱連不到測試環境，**整合測試由整合者執行**，請在回報標明「未執行」。
4. 驗證指令（在 `command-center/` 下）：
   `PYTHONPATH=tools:engine:runner .venv/bin/pytest tests/unit -q -p no:cacheprovider`、`.venv/bin/ruff check engine runner tools tests`、
   `.venv/bin/mypy`、web 另加 `npx tsc -p web --noEmit`。
5. 你不能 commit（沙箱不允許寫 `.git`）。完成後把回報寫到 `.cc-dev/REPORT.md`：改了哪些檔、測試結果、未執行的測試、
   對契約的疑問或需要別的工作包配合的地方。整合者會替你 commit（先測試、後實作，兩個 commit）。
6. 不得連外部網路、不得讀寫工作目錄以外的檔案、不得輸出任何密碼或 token。

## 8. 複審後補充（2026-12-21，R5–R8）

- **Engine 的上限比 schema 嚴**（R5-N4）：`contracts/` 的 runner-event 與 OpenAPI 沒有收緊（ADR-0007 只允許向後相容的新增），
  實際由 Engine 驗證：option `label` 1–200 字；question payload 只接受 `kind / prompt / options / min_select / max_select / requires_owner`，
  多帶欄位回 422；回答與需求變更說明的 `text` 最多 2000 字。runner 讀 `.cc/question.json` 最多 64 KiB。
- **取消問題的事件**：`service.transition` 離開 `NEEDS_ATTENTION`（到 `READY` 或 `CANCELED`）前呼叫 `questions.cancel_open`，
  `task.question_canceled` 帶該請求的 correlation id；migration 0016 的 trigger 是其他寫入路徑的保底，兩者不會重複發事件。
- **reconcile 的說明留言**：reconcile 把卡片移回時不留言，唯一例外是卡片在 Done 而任務未完成（一定是人拖的），照 FR-C1-005 留言說明。
- **留言 webhook 的預先過濾**：payload 的文字不是 `/cc` 指令、或作者是服務帳號時，不向 Planka 查詢就略過；會執行的指令一律以 Planka 回傳的作者與文字為準。
- **需求變更說明**：重複送出 `spec_change: true` 而不帶 `text` 時保留原說明。
