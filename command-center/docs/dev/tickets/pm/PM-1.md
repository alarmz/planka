# PM-1：跨專案任務查詢 API

## 目的
現在只能一個專案一個專案拿任務（`GET /projects/{id}/tasks`，最多 200 筆，不能篩選）。任務頁、看板、儲存的 view、Cmd+K 都需要「跨專案、可篩選、可排序、可分頁」的查詢。這張單只做 API。

## 範圍
新增 `GET /api/v1/tasks`。現有的 `/projects/{id}/tasks` 不動。

### 查詢參數
| 參數 | 說明 |
|---|---|
| `project_id` | 可重複；只看這些專案 |
| `state` | 可重複；值必須在現有的 18 種狀態內 |
| `priority` | 可重複；0–4 |
| `agent_id` | 可重複；`none` 表示沒有。任務的 agent ＝ 目前執行中的 attempt 的 agent；沒有的話是指定的 agent（`pinned_agent`）；都沒有就是 `none`。**每個任務只算一個 agent**（篩選與分組用同一個定義） |
| `milestone_id` | 可重複；`none` 表示沒有里程碑（PM-7 完成後才有資料，先接受參數） |
| `q` | 標題包含這段文字（不分大小寫，1–100 字） |
| `sort` | `updated_at`（預設）、`created_at`、`priority`、`state`；前面加 `-` 為反向。`state` 依流程順序排，不是字母順序 |
| `group_by` | `state`、`project`、`agent`、`priority`、`milestone`；只影響回傳的 `groups`，不改變 `items` 的排序 |
| `limit` | 1–200，預設 50 |
| `cursor` | 上一頁回傳的 `next_cursor` |

### 回傳
```json
{ "items": [Task...], "next_cursor": "…或 null", "total": 132,
  "groups": [{ "key": "RUNNING", "label": "執行中", "count": 4 }] }
```
- `Task` 沿用現有形狀（含 `open_question_id`、`pinned_agent_unix_user`），**新增** `project_name`、`agent_id`、`agent_unix_user`（上面定義的那一個）、`milestone_id`（先固定 `null`）。`created_at` 已經有。
- `total` 與 `groups` 是整個篩選結果的數字，不是這一頁的。
- `groups` 只在有 `group_by` 時出現；`count` 為 0 的群組不回傳。
- 同一組參數、資料沒變時，翻頁不重複、不漏（排序加上 `id` 當第二鍵）。資料在翻頁之間改變時可能跳列，所以畫面（PM-2）更新時是用 `limit=已載入數` 一次重抓，不是逐頁重抓。

## 實作重點（建議）
- 新檔 `engine/cc_engine/domain/task_query.py`：組 SQL（參數化，不拼字串）、回傳 `items／total／groups`。
- 權限：`join engine.project_grants`，與現有 `/projects` 相同。
- `current_agent`：`engine.attempts` 裡該任務 `state in ('leased','running')` 的那一筆。
- `(project_id, state)` 索引已存在（migration 0014），不需要新的；不做全文檢索。
- contracts：`engine-v1.yaml` 新增路徑與 schema（向後相容）。

## 驗收條件
1. 〔整〕使用者在 A、B 兩個專案有權限、C 沒有：回傳只有 A、B 的任務；`total` 與 `groups` 也不含 C。
2. 〔整〕`project_id` 指定 C（無權限）或不存在的 id：回傳空清單、`total` 0，狀態碼 200（不洩漏是否存在）。
3. 〔整〕`state=RUNNING&state=READY` 只回這兩種狀態；`priority`、`agent_id`、`q` 各有一個案例；多個參數同時給時是「且」的關係。
4. 〔整〕`agent_id` 同時找得到「正在執行的」與「被指定但還沒開始的」任務；任務被指定給 X 但正由 Y 執行時只算在 Y；`agent_id=none` 找到兩者都沒有的任務。
5. 〔整〕`sort=state` 的順序是流程順序（草稿 → … → 完成），`-priority`、`created_at` 各驗一次。
6. 〔整〕建立 120 筆任務、`limit=50`：三頁合起來剛好 120 筆、沒有重複；最後一頁 `next_cursor` 為 `null`。
7. 〔整〕`group_by=state`：`groups` 的 `count` 加總等於 `total`；`project`、`agent`、`priority` 各驗一次（`milestone` 在 PM-7 驗）。
8. 〔整〕不合法的參數（未知狀態、`priority=9`、`limit=0`、壞掉的 `cursor`、`q` 超過 100 字）回 400 與可讀的訊息。
9. 〔整〕未登入回 401。
10. 〔單〕contract 測試：回傳符合 `engine-v1.yaml` 的 schema。
11. 〔人工量測，記錄在驗收文件〕2,000 筆任務時查詢時間；超過 300 ms 要說明原因。不放進自動測試（CI 上時間不穩定）。

## 不做
全文檢索、依多個欄位排序、把查詢條件存在伺服器（那是 PM-4）。
