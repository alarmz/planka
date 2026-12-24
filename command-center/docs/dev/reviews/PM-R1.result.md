# PM-R1：工作包 W1（PM-1 跨專案任務查詢 API）獨立審查

審查者：claude-ai01（未參與開發）｜日期：2026-12-24
審查對象：`aeea2615`（測試）、`093ff880`（實作）
讀過的檔案：`engine/cc_engine/domain/task_query.py`、`engine/cc_engine/api/pm_tasks.py`、`tests/unit/engine/test_task_query.py`、`tests/integration_pm/test_task_query.py`，以及它們依賴的 `domain/stages.py`、`api/app.py`（`_user`、`_task_extras`、`_add_pinned_agent_names`、建立任務）、`auth.py`、`domain/access.py`、`domain/service.py`、`domain/fleet.py`、migration 0001／0015／0021、`contracts/openapi/engine-v1.yaml`。

## 結論：`changes_requested`

實作本身小而正確（125 行，SQL 全部參數化，權限用 `project_grants` 內連接，計數與分頁在同一個快照裡）。要求修改的只有兩項，都很小：

1. **M1**：`agent_unix_user` 與 agent 分組的 label 沒有套用既有的「agent 必須屬於該專案才顯示名稱」規則，會顯示出既有 API 刻意隱藏的 agent 名稱。
2. **M2**：PM1-R5「`sort=state` 是流程順序不是字母順序」沒有任何能分辨兩者的測試；現在把實作改成 `order by t.state`，所有測試照樣通過。

## 我執行了什麼

| 檢查 | 結果 |
|---|---|
| `pytest tests/unit/engine/test_task_query.py tests/contract` | 118 通過 |
| `tests/integration_pm/test_task_query.py` | **未執行**（我的環境連不到測試資料庫；整合者表示已通過，以下對整合測試的判斷都來自讀程式） |
| `ruff`、`mypy` | **未執行**（指令被環境的權限設定擋下） |
| 變異測試（把實作改壞看測試會不會失敗） | **未執行**（規則不允許改檔）；第 4 節的判斷是推理得出，M2 的部分可由字串比較直接驗證 |

---

## 1. 逐條驗收條件

| 條件 | 判定 | 依據 |
|---|---|---|
| R1 只回有權限的專案，`total`／`groups` 也不含 C | 符合 | `task_query.py:20` 內連接 `project_grants`（主鍵 `(user_id, project_id)`，不會重複列）；計數與清單共用同一段 `_FILTERED`（`:47-50`、`:63-64`） |
| R2 無權限或不存在的 `project_id` → 空清單、200 | 符合 | 兩種情況都只是 `any()` 比對不到（`task_query.py:25`），走同一條路徑，回應完全相同；格式錯誤的 id 在查資料庫前就回 400（`pm_tasks.py:19-23`），與是否存在無關 |
| R3 `state`／`priority`／`agent_id`／`q`，多個為「且」 | 符合 | `task_query.py:25-32`；`q` 用 `strpos(lower())`，`%`、`_` 不會被當萬用字元 |
| R4 agent 定義（執行中優先於指定；`none`） | 符合 | `task_query.py:22-23` `coalesce(live.agent_id, t.pinned_agent)`；`:29-30`。唯一索引 `attempts_one_active_per_task` 保證最多一筆，不會讓任務重複 |
| R5 `sort=state` 流程順序；`-priority`、`created_at` | 實作符合；**測試不足（M2）** | `task_query.py:61` `array_position(FLOW_ORDER, t.state)`；`pm_tasks.py:42` |
| R6 120 筆三頁、不重複、最後一頁 `null` | 符合 | 排序加 `t.id`（`task_query.py:64`）；`next_cursor` 在 `:72-73` |
| R7 `groups` 加總等於 `total`；四種分組 | 符合（label 見 M1） | `total` 就是各組 `count` 的和（`task_query.py:58`），結構上必然相等；`count` 為 0 的組不會出現（`group by`） |
| R8 不合法參數回 400 與可讀訊息 | 符合 | `pm_tasks.py:32-45`；另外擋了 `sort`、`group_by`、NUL 字元、非 UUID 的 id |
| R9 未登入 401 | 符合 | `pm_tasks.py:31`，在所有驗證之前 |
| R10 回傳符合 schema | 符合 | `test_task_query.py:65-88`（見 m3 對強度的說明） |
| R11 2,000 筆的人工量測 | 不在 W1 範圍 | 契約 §2 明列除外；`docs/` 下目前找不到量測記錄，見「待確認」 |

## 2. 權限與資料外洩

### M1（major）`agent_unix_user` 與 agent 分組 label 繞過「agent 屬於該專案」的既有規則

- 位置：`engine/cc_engine/domain/task_query.py:23`（`left join engine.agents a on a.id = coalesce(live.agent_id, t.pinned_agent)`）、`:39`（分組 label）、`:63`、`:67`（輸出）。
- 既有規則：`api/app.py:158-160` 的 `_add_pinned_agent_names` 只在 agent 透過 `engine.agent_projects` 屬於該任務的專案時才回 `pinned_agent_unix_user`，否則是 `null`。W1 的 join 沒有這個條件。
- 失敗情境 A（實際會發生）：agent X 原本服務專案 A，後來從 `agent_projects` 移除，但 A 裡還有任務指定給 X。`GET /projects/A/tasks` 與 `GET /tasks/{id}` 回 `pinned_agent_unix_user: null`；`GET /tasks` 的同一筆卻回 `agent_unix_user: "<X 的帳號>"`，`group_by=agent` 的 label 也是。同一個回應裡兩個欄位互相矛盾。
- 失敗情境 B（刻意探測）：`POST /projects/{id}/tasks` 對 `pinned_agent` 只驗 UUID 格式（`api/app.py:331-332`，`service.py:113-117` 直接寫入，資料表也沒有外鍵）。專案 A 的 operator 建一筆任務指定任意 agent 的 UUID，再 `GET /tasks?project_id=A&group_by=agent`，就能讀到不屬於自己專案的 agent 的 `unix_user`。需要先知道 UUID，所以影響有限，但這正是既有程式刻意擋掉的路徑。
- 建議修法：join 加上專案條件，例如
  `left join engine.agents a on a.id = coalesce(live.agent_id, t.pinned_agent) and exists (select 1 from engine.agent_projects ap where ap.agent_id = a.id and ap.project_id = t.project_id)`。
  這樣不屬於專案的 agent 一律算 `none`，篩選、分組、輸出三處同時一致。補一個整合測試：把任務的 `pinned_agent` 直接寫成另一個專案的 agent，斷言 `agent_unix_user` 為 `null`、分組 key 為 `none`。
- 嚴重度說明：洩漏的只是帳號名稱且情境 B 需要 UUID，整合者若認為屬於 minor 我不反對；我列 major 是因為它違反 README「權限」一節與既有 ADR-0021 的做法，而且修法只有一行。

### 其他權限檢查（沒有發現問題）

- 清單、`total`、`groups` 三者都來自同一段含 grant 內連接的 SQL，沒有第二條繞過 grant 的計數路徑。
- `agent_id`、`milestone_id` 篩選只會縮小「已經有權限的任務」，給別的專案的 id 只會得到空結果，無法用來探測。里程碑另外限制 `m.project_id = t.project_id`（`task_query.py:24`）。
- 錯誤訊息只提到參數名稱，不帶任何資料庫內容。
- 這個端點是唯讀的（`pm_tasks.py:30` 還把交易設成 `read only`），不涉及核准，四眼原則沒有被碰到。`session_user`（`auth.py:46-51`）只有 select，不會在唯讀交易裡失敗。

## 3. 正確性

沒有 blocker。確認過、沒有問題的部分：

- **SQL 注入**：所有使用者輸入都走具名參數；`sort` 與 `group_by` 先經白名單（`pm_tasks.py:42-45`）才用來選擇 `sql.Identifier`／預先寫好的片段（`task_query.py:35-41`、`:61-62`）。
- **交易與一致性**：計數與清單在同一個 repeatable read 快照（`pm_tasks.py:30`），`total` 與 `items` 不會互相矛盾。
- **邊界值**：`limit` 用 `re.fullmatch("[0-9]{1,3}")`，擋掉 `+5`、空白、全形數字、空字串；`cursor` 限 `p` 加最多 18 位數，轉成 offset 不會超過 bigint；超出範圍的 cursor 回空頁與 `next_cursor: null`；空資料時 `total` 為 0、`groups` 為 `[]`。
- **索引**：`live` 的條件 `('leased','running')` 被部分唯一索引的條件涵蓋，可用該索引。

### m1（minor）指定給「不存在的 agent」的任務被算成 `none`
- 位置：`task_query.py:23`、`:30`。
- 情境：`pinned_agent` 沒有外鍵，建立任務時也不檢查是否存在。這種任務的 `pinned_agent` 有值，但 `agent_id` 是 `null`、落在 `agent_id=none` 與「未指定」群組。
- 建議：採用 M1 的修法後這會變成一致且合理的行為（「這個專案裡沒有可辨識的 agent」＝`none`），只需在測試或註解裡寫明即可，不必另外處理。

## 4. 測試

### M2（major）PM1-R5 的 `sort=state` 測試分不出流程順序與字母順序
- 位置：`tests/integration_pm/test_task_query.py:75-84`。
- 情境：測試資料只有 `DRAFT`、`READY`、`RUNNING` 三種狀態，字母順序正好也是 `DRAFT < READY < RUNNING`。把 `task_query.py:61` 改成直接 `order by t.state`，第 82、85、86、89 行的斷言全部照樣通過。工作單 R5 明寫「流程順序，不是字母順序」，這正是這條要防的錯誤。
- 單元測試 `test_task_query.py:91-99` 標了 `PM1-R5`，但它檢查的是 `groups` 在 Python 端的排序（`task_query.py:53`），資料列是替身給的，不會執行 `order by`。
- 建議修法：在 `test_filters_and_order` 的資料裡加一筆字母順序與流程順序相反的狀態，例如 `DONE`（字母最前、流程在後）或 `HOLD`（流程在 `READY` 前、字母在 `DRAFT` 後），並斷言 `sort=state` 得到流程順序、`sort=-state` 得到相反順序。

### m2（minor）單元測試標註的 requirement 比實際涵蓋的多
- 位置：`tests/unit/engine/test_task_query.py:62`（標 R1、R2）、`:91`（標 R3、R4、R5、R7）。
- 情境：這些測試用 `MagicMock` 取代資料庫，篩選、權限、agent 定義全在 SQL 裡，所以把 `_FILTERED` 的任何條件拿掉它們都不會失敗。R1–R4、R6、R7 真正的保護來自整合測試（那邊寫得紮實：R4 的「指定給 X、由 Y 執行」、R1 的 `total`／`groups` 不含 C、R6 的 120 筆逐頁比對都有分辨力）。
- 建議：把單元測試的標註縮到它真的在驗的東西（R8、R9、R10，以及狀態分組的 label 與順序），避免之後有人看標註以為 R3–R5 有單元層級的保護。不影響合併。

### m3（minor）R10 的 schema 驗證偏弱，但有補上明確斷言
- 位置：`tests/unit/engine/test_task_query.py:65-88`。
- `Task` schema 只要求 5 個欄位、允許額外屬性，所以「通過 schema」本身擋不住漏掉 `project_name`／`agent_id` 等新欄位；測試在第 80-82 行另外逐一斷言了這些鍵，實際上有保護。記錄在此，不需修改。

### 各條件的測試會不會在實作寫錯時失敗（推理）

| 條件 | 有分辨力的測試 | 判斷 |
|---|---|---|
| R1、R2 | `integration: test_visibility` | 會失敗（拿掉 grant join → `total` 變 3） |
| R3 | `integration: test_filters_and_order`、`test_effective_agent` | 會失敗 |
| R4 | `integration: test_effective_agent` | 會失敗（含 X／Y 對調、`none`） |
| R5 | `-priority`、`created_at` 會失敗；**`sort=state` 不會（M2）** | 不足 |
| R6 | `integration: test_pages` | 會失敗 |
| R7 | `test_visibility`（project）、`test_filters_and_order`（priority）、`test_effective_agent`（agent）、`test_pages`（state） | 會失敗 |
| R8 | 單元 12 例＋整合 6 例 | 會失敗 |
| R9 | 單元＋整合 | 會失敗 |
| R10 | 單元 `test_schema` | 會失敗 |

沒有恆真的測試，沒有 skip／xfail。

## 5. 超出工作單或漏做

- **沒有 overdesign**：沒有新套件、新索引、新資料表；兩個檔案共 125 行，與工作單「規模：小」相符。
- **沒有漏做**工作單列出的參數或回傳欄位。`milestone_id` 的篩選與分組已經可用（工作單只要求「先接受參數」），屬於契約 §2 明講由 W1 實作的部分，不算超出。
- 游標是位移式（`p<offset>`）。工作單只要求「資料沒變時不重複不漏」並明講資料變動時可能跳列，所以符合；不建議為此改成 keyset。

## 待確認（沒有把握，請整合者判斷）

1. **預設排序方向**：`sort` 預設 `updated_at` 是由舊到新（`task_query.py:62`），照工作單字面（`-` 才是反向）沒有錯。但不帶 `sort` 的呼叫者會先看到最久沒動的任務。請確認 PM-2／PM-8 的呼叫都明確帶 `-updated_at`，或這就是要的預設。
2. **等待回答的任務算誰的**：agent 提問後 attempt 的狀態是 `needs_input`（migration 0015），不在 `('leased','running')` 內，這種任務會退回指定的 agent 或 `none`。工作單的建議寫的就是這兩個狀態，所以實作沒有違反；但使用者用 agent 篩選「誰手上有事」時，正在等回答的任務會從該 agent 底下消失。`recovery_pending` 同理。需不需要納入請 owner 或整合者決定。
3. **R11 人工量測**：`docs/` 下找不到 2,000 筆的查詢時間記錄。這不屬於 W1，但 PM-1 的完成定義包含它，請整合者確認由誰補。提醒量測時留意：計數與清單各做一次完整的篩選，`q` 是對標題逐列 `strpos`，兩者都不走索引。
4. **`ruff`／`mypy`** 我沒能執行，請以整合者的結果為準。

## 要求修改的項目（合併前）

| 編號 | 嚴重度 | 位置 | 要做的事 |
|---|---|---|---|
| M1 | major | `engine/cc_engine/domain/task_query.py:23` | agent 的 join 加上 `agent_projects` 的專案條件，並補一個整合測試 |
| M2 | major | `tests/integration_pm/test_task_query.py:75-84` | 測試資料加入字母順序與流程順序相反的狀態，並驗 `-state` |

m1–m3 可以不處理或順手處理。

**結論：`changes_requested`**
