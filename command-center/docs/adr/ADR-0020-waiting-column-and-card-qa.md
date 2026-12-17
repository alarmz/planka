# ADR-0020：看板「等待處理」欄與卡片問答（F1）

狀態：Accepted（owner 2026-12-17：「照建議，核准」；待決事項依本文建議定案｜原提案：owner 2026-12-17：「上面討論到的功能都要做」「開始寫 F1～F7 七份 ADR」）｜日期：2026-12-17｜階段：第二階段

相關：ADR-0014（卡片詳情，第一版；本 ADR 是它「不在第一版」那一段）、ADR-0011（fleet）、SPEC §3.2、§3.4、§5。

## 1. 背景

現在 AI 對人的回饋是單向的：階段留言、執行紀錄、「需要處理」清單。agent 不能提問，人不能在卡片上回答或下指令。
`NEEDS_ATTENTION` 的卡片投影到 Review 欄（`sync.projected_list`），和正常等審查的卡片混在一起。
Owner 的期待：像 Trello 一樣，任何需要人回應的卡片都移到「等待處理」欄，人直接在卡片上和 AI 互動。
Owner 先前已選：等待回答沿用 `NEEDS_ATTENTION`，不加新狀態。

## 2. 決定

### 2.1 看板第六欄 `waiting`
- `list_mapping` 新增選填鍵 `waiting`。有這個鍵時 `NEEDS_ATTENTION` 投影到它；沒有時維持投影到 `review`。
  既有看板與凍結驗收案例（五欄）行為不變。
- `engine-admin bind-board` 接受六鍵；新增 `engine-admin board-add-waiting --project-id … --list-id …` 幫既有看板補欄。
- 人把受管卡片拖出／拖進「等待處理」：沿用現有規則，系統移回並留言說明（卡片位置只反映 Engine 狀態）。

### 2.2 問題資料（新 migration，編號於實作時依序取）
`engine.task_questions`：`id`、`task_id`、`attempt_id`、`agent_id`、`kind`（`single`｜`multi`｜`text`）、`prompt`（≤1,000 字）、
`options` jsonb（`[{key,label}]`，2–8 個，`text` 題型為空）、`min_select`／`max_select`、`requires_owner`、
`state`（`open`｜`answered`｜`canceled`）、`answer` jsonb（`{selected:[key…], text}`）、`answered_by`、`answered_at`、
`asked_at`、`remind_at`、`planka_comment_id`、`version`。同一任務同時最多一筆 `open`（partial unique index）。

### 2.3 agent 怎麼提問
- runner 回報新事件 `kind = question`（`POST /attempts/{id}/events`，JSON Schema 驗證），再以 `outcome = needs_input` 結束 attempt。
- Engine：attempt 記為 `needs_input`（不是失敗，不扣 retry budget）、建立 question、任務進 `NEEDS_ATTENTION`、
  建立 attention（`kind = question`，dedup key `question:<task_id>`）。agent 的 lease 釋放，不佔著等人。
- 每個任務每個規格版本最多 5 個問題（`CC_MAX_QUESTIONS_PER_TASK`）；超過時不再受理，改開一筆「問題過多，請檢查規格」的 attention。
- 格式不合的 question 事件 → 422，attempt 視為一般失敗（照現有失敗分類）。

### 2.4 人怎麼回答
- API：`POST /tasks/{task_id}/questions/{question_id}/answer`，body `{selected, text, expected_version, Idempotency-Key}`。
- 權限：該專案的 operator 或 owner；`requires_owner = true` 的問題只有 owner。server 端逐物件檢查，沒權限 404／403。
- 回答後：question → `answered`、attention 自動 resolved、任務回到提問時那個階段的排隊狀態
  （開發 → `READY`；審查 → `REVIEW_QUEUED`；驗證 → `VALIDATION_QUEUED`），卡片離開「等待處理」。
- 下一次 attempt 的 envelope 多一段 `clarifications`（該任務目前規格版本的全部問答，標明是人回答的資料）；優先派回原 agent（軟性偏好）。
- 逾時：預設 24 小時沒回答（`CC_QUESTION_REMIND_S`）→ attention 升級提醒一次。**系統與 agent 都不會自動選答案。**

### 2.5 回答不能繞過規格核准
- 回答是「澄清」，不改已核准的規格、依賴、驗收條件（SPEC §3.4：核准後 immutable）。
- 回答畫面有「這個回答會改變需求」選項：勾選後任務進 `HOLD`、question 保持 `open`，並提示建立新的規格版本重新核准。
- agent 提示詞明訂：答案與規格衝突時以規格為準並再次提問。

### 2.6 卡片留言互動
- 問題以留言貼在卡片（題目、編號選項、回答方式、任務頁連結；結尾 `cc-question:<id>`，重送不重複）。
- Planka webhook 增訂留言建立事件，進現有 inbox（dedup key = Planka comment id）。只處理以 `/cc ` 開頭的留言，其餘忽略。
- 留言作者用現有的 Planka↔Engine 帳號對應（`link-planka-user`）換成 Engine 使用者，再走和 API **同一套**權限與版本檢查。
  沒對應或沒權限：回一則留言說明，不執行。service user 自己的留言一律忽略（避免自我觸發）。
- 第一版指令（嚴格文法，不合就回 `/cc help` 的內容）：

  | 指令 | 作用 |
  |---|---|
  | `/cc answer 2`、`/cc answer 1,3`、`/cc answer 文字…` | 回答目前的問題 |
  | `/cc retry`、`/cc hold`、`/cc ready`、`/cc cancel` | 等同任務頁的同名操作 |
  | `/cc assign <agent>`、`/cc assign auto` | 見 ADR-0021 |
  | `/cc help` | 列出可用指令 |
- 每個指令處理後回一則結果留言（成功／被拒與原因）。留言內容一律當資料處理，不進 shell、不當成系統指示。

### 2.7 畫面
- 任務頁：有 `open` 問題時在「操作」上方顯示問題卡（單選圓鈕、多選核取方塊、補充說明、送出）。歷次問答列在執行紀錄下方。
- 總覽「需要處理」：新增類別欄，區分「等你回答」和「系統異常」，可篩選。
- 專案頁任務列：有待回答問題的任務加上標記。

## 3. 不做（這一版）
- agent 之間互相提問；一次問多題；在卡片上傳檔案當答案；Planka 介面客製（ADR-0001：不改 Planka 原始碼）。

## 4. 驗收（新開發回歸案例 Q7-*，不在凍結 catalog）

| 案例 | 內容 |
|---|---|
| Q7-001 | agent 提單選題 → 任務 `NEEDS_ATTENTION`、卡片進「等待處理」、卡片有題目留言、總覽出現「等你回答」；operator 在任務頁回答 → 卡片離開、下一個 attempt 的 envelope 帶答案、任務跑到完成 |
| Q7-002 | 多選題與文字題；選項數、`min/max_select` 驗證；重複送出（同 Idempotency-Key）不重複生效 |
| Q7-003 | 卡片留言 `/cc answer`：已對應且有權限 → 生效；未對應、viewer、`requires_owner` 而非 owner → 留言說明且狀態不變；留言重送不重複 |
| Q7-004 | 五欄看板（無 `waiting`）維持投影到 Review；`board-add-waiting` 後改投影到新欄 |
| Q7-005 | 逾時只提醒不自動回答；問題超過上限開 attention；「會改變需求」→ `HOLD` |
| Q7-006 | `/cc retry|hold|ready|cancel` 與 API 同權限、同版本檢查；非 `/cc` 留言被忽略 |

凍結案例影響：無（五欄看板行為不變；`needs_input` 是新 outcome，不改既有 outcome 的判定）。

## 5. 風險
- Planka webhook 是否提供留言事件要在實作第一步用隔離 Planka 驗證；若沒有，退而用 reconcile 輪詢卡片留言（延遲 ≤ 15 秒）。
- 提示注入：留言只走固定文法；答案文字以「人類澄清」資料段落交給 agent，不能改變 agent 的權限或工作目錄。
- agent 濫問拖慢流程：上限 5 題＋總覽統計每個任務的提問數。

## 6. 待 owner 決定（2026-12-17 已依建議定案）
1. 誰能回答：建議 operator 與 owner 都可，`requires_owner` 的題目限 owner。
2. 提醒時間：建議 24 小時；每任務問題上限：建議 5。
3. 既有看板是否全部補上「等待處理」欄（建議：是，由我用 `board-add-waiting` 補）。
