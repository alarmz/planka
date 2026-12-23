# PM-6：Insights（AI 開發數據）

## 目的
用系統已經記錄的事件回答三個管理問題：
1. **工作卡在哪裡？**（各階段花多久）
2. **哪個 agent／模型做得好？**（一次通過率、失敗原因）
3. **流程順不順？**（重試、CI 失敗、從建立到完成多久）

## 資料來源（都已存在，不新增記錄點）
- `engine.outbox` 的 `task.transitioned`（`from`、`to`、時間）→ 各狀態停留時間、lead time。
- `engine.attempts`（`stage_kind`、`agent_id`、`state`、`failure_class`、`verdict`、起訖時間）→ agent 表現、重試。
- `engine.ci_pipelines` → CI 失敗率。
- `engine.approvals`（`created_at`、`decided_at`）與 `engine.task_questions` → 等人的時間。
- 時間一律取這些資料列上的時間欄位（資料庫的牆上時間）。測試用 fixture 直接寫入指定時間的資料列（見 README「時間相關的測試」），不用測試時鐘。

## API
`GET /insights?project_id=…(可重複)&days=7|30|90` →
```json
{ "range": { "from": "...", "to": "..." },
  "summary": { "done": 12, "lead_time_median_s": 5400, "first_pass_rate": 0.67, "avg_dev_attempts": 1.4, "ci_failure_rate": 0.2 },
  "stages": [{ "stage": "開發", "median_s": 900, "samples": 14 }],
  "agents": [{ "agent_id": "…", "unix_user": "codex-ai01", "provider": "codex",
               "dev": { "attempts": 9, "succeeded": 7 }, "review": { "attempts": 6, "accept": 5 },
               "validation": { "attempts": 4, "pass": 4 },
               "failures": { "provider_429": 1, "evidence_missing": 1 } }],
  "waiting_on_people": { "approval_median_s": 3600, "merge_approval_median_s": 1200, "question_answer_median_s": 600 } }
```

### 定義（寫進 API 文件與畫面上的說明）
- 範圍：在期間內**變成完成**的任務（summary、stages）；在期間內**結束**的 attempt（agents）。
- **Lead time**：任務建立 → 完成。
- **各階段時間**：用 PM-3 的六個階段，把任務在該階段所有狀態的停留時間加總（含來回重做）。「復原中」的時間算在**它前一個狀態所屬的階段**（它可能發生在開發、審查或驗證）。「需處理」「取消中」的時間不算在任何階段。
- **一次通過**：任務完成時，`state = 'succeeded'` 的 dev attempt **恰好一次**，而且沒有任何 `changes_requested` 或 `fail` 的 verdict。因基礎設施而失敗重跑的 attempt（429、lease 遺失等）與 `needs_input` 不影響；CI 失敗退回重做會多一次成功的 dev attempt，所以不算一次通過。
- **平均開發次數**：完成的任務平均有幾次 `succeeded` 的 dev attempt。
- **CI 失敗率**：期間內結束的 pipeline 中 `failed` 的比例；沒有 pipeline 時為 `null`。
- **等人的時間**：待核准 → 核准、等待合併 → 核准合併、提問 → 回答的中位數。
- 樣本數為 0 的數字回 `null`，畫面顯示「—」，不顯示 0 或 100%。

## 畫面（`/insights`，選單在「測試中心」之前）
- 上方：專案篩選（多選）、期間（7／30／90 天）。都在網址。
- **第一排：5 個數字方塊**（完成任務數、Lead time 中位數、一次通過率、平均開發次數、CI 失敗率）。每個方塊有一行小字說明定義。
- **第二排：各階段時間**。六個階段各一條水平長條（用 CSS 寬度，不用圖表函式庫），長度代表中位數，旁邊寫「中位數 15 分・14 筆」。最長的那一條用警示色，一眼看出瓶頸。
- **第三排：等人的時間**。三個小方塊（核准、核准合併、回答提問）。
- **第四排：Agent 表**。每個 agent 一列：provider、開發（成功／次數）、審查（通過／次數）、驗證（通過／次數）、最常見的失敗原因。依開發次數由多到少排列。只顯示次數，不算百分比（資料量小的時候百分比會誤導）。
- 時間一律用人看得懂的單位（「15 分」「2 小時 10 分」「3 天」），不顯示秒數。
- 「完成任務數」方塊可以點，進任務頁並帶上專案與「完成」的篩選。Agent 列不做連結（任務查詢的 agent 是「目前的 agent」，查不到已完成的任務）。

## 實作重點（建議）
- `engine/cc_engine/domain/insights.py`；每個指標一個函式，各自可用固定資料單元測試。
- 即時計算，不做彙總表。若 90 天查詢超過 1 秒再考慮快取（不在這張單）。

## 驗收條件
1. 〔整〕用 fixture 寫入一個已知時間軸的任務（開發 10 分、審查 5 分、等待合併 20 分）：`stages` 與 `lead_time_median_s` 等於預期值。
2. 〔整〕任務 A 一次通過、任務 B 被審查退回一次後完成：`first_pass_rate` 為 0.5、`avg_dev_attempts` 為 1.5。
3. 〔整〕`needs_input` 與因 429 失敗後重跑的 attempt 不影響一次通過；CI 失敗退回重做的任務不算一次通過。
4. 〔整〕來回重做的任務，其「開發」階段時間是兩段相加；審查中進入「復原中」的時間算在「審查與驗證」。
5. 〔整〕`ci_failure_rate`：3 個 pipeline 中 1 個失敗 → 約 0.33；沒有 pipeline → `null`。
6. 〔整〕期間外完成的任務不計入；`days` 只接受 7、30、90，其他回 400。
7. 〔整〕沒有權限的專案的任務、attempt、pipeline 都不計入；看不到的 agent 不出現在 `agents`。
8. 〔整〕沒有任何完成任務時，所有比率與時間為 `null`，`done` 為 0，狀態碼 200。
9. 〔畫〕頁面顯示五個數字方塊、六條階段長條、agent 表；切換期間後數字改變且網址更新。
10. 〔畫〕沒有資料時顯示「這段期間沒有完成的任務」，數字顯示「—」。
11. 〔畫〕最長的階段長條有警示色，並且有文字「最久」（不只靠顏色）。
12. 〔畫〕點「完成任務數」進任務頁，篩選是目前選的專案與狀態「完成」。
14. 〔整〕`waiting_on_people` 三個數字各一個案例（核准、核准合併、回答提問），值等於 fixture 寫入的時間差。
13. 〔單〕時間格式函式：59 秒 →「不到 1 分」、900 秒 →「15 分」、7,800 秒 →「2 小時 10 分」、3 天以上以天為單位。

## 不做
自訂圖表、趨勢線、burn-up、P90、可排序的表格、每個 agent 的一次通過率、匯出 CSV、Dashboards、成本（token 用量目前沒有記錄）。
