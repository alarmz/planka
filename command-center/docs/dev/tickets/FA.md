# FA：問題領域與 runner 的審查修正（帳號 codex-ai01）

## 使用者原話（2026-12-17）
> 好，開始開發 F1＋F2 請多加利用 claude-ai01 claude-ai02 codex-alarmcahng codex-ai01 codex-ai02 claude-mis codex-mis claude-alarmchang 這八個帳號平行開發 先用codex 系列的

Claude 系列帳號已完成獨立審查（`docs/dev/reviews/R1–R4.result.md`）。這張工作單是把審查發現交回開發者修正。

## 規則
- 照 `docs/dev/F1F2-CONTRACT.md` §7（TDD：每一項先寫出會失敗的測試、存 `.cc-dev/RED.txt`，修到通過存 `.cc-dev/GREEN.txt`；不 commit；回報寫 `.cc-dev/REPORT.md`）。`.cc-dev/` 內上一輪的檔案請直接覆蓋。
- 每一項先讀審查原文與程式，**確認問題真的存在**再修；若你判斷審查有誤，不要改，在回報寫出理由與證據。
- 只改下面列的檔案。需要動別的檔案時寫在回報。不得刪測試、弱化 assert、skip、xfail（整合測試裡把錯誤行為寫成預期的地方，依本單指示更正）。
- 以下各項的修法是整合者的「建議」；與 ADR-0020／0021 或使用者原話衝突時以後者為準並回報。

## 可改的檔案
`engine/cc_engine/domain/questions.py`、`domain/runner_gateway.py`、`domain/pipeline.py`（只改 dev attempt 計數）、`domain/fleet.py`（只改 `after_failure` 計數、`condition_active` 的 question 分支、attention ack/resolve 對 question 類別的權限）、
`api/app.py`（只改 materialize 回傳與 answer 路由）、`runner/cc_runner/worker.py`、`contracts/`（向後相容新增）、新 migration `0016_question_limits.py`（若需要）、
`tests/unit/**`（新增）、`tests/integration_f1f2/test_questions_api.py`

## 要修的項目
1. **R1-B1**：`validate_payload` 拒絕 prompt／label 內的 NUL、其他控制字元（換行與 tab 除外）、單獨 surrogate；拒絕未知鍵。Engine 寫入 question 事件時只保留已知欄位。
   runner：`json.loads` 用 `parse_constant` 拒絕 NaN／Infinity；送 question 事件遇 5xx 只重試有限次（建議 5 次），之後放棄提問、以 `failure_class: evidence_missing` 正常 finish。
2. **R1-M1**：runner 讀 `.cc/question.json` 前先看大小（上限 64 KiB，超過視為無效提問）、必須是一般檔案（不跟隨 symlink）；接住 `RecursionError`、`MemoryError`；
   `validate_payload` 限制每個 label 1–200 字。
3. **R1-M2**：`pipeline._dev_attempts` 排除 `needs_input`，與 `after_failure` 共用同一個計數函式；補整合測試（兩次提問＋一次成功後審查退回，不得因 budget 進 NEEDS_ATTENTION）。
4. **R1-M3**：為 `prepare_question_files`、`take_question`、`send_question` 與 git 保留路徑檢查寫單元測試（`tmp_path`、假 gateway），涵蓋 1、2 的每個情境。
5. **R1-m1**：question／question_limit 的 attention 不帶 `agent_id`（讓專案 operator／owner 可以 ack）；`ask` 改用 `fleet.raise_attention(..., kind="question")`（整合者已加這個參數），移除事後 update。
6. **R1-m2**：`condition_active` 對 `kind = 'question'`：任務還有 open 的 question 時回 True（不能手動 resolve）。
7. **R1-m3／R4-m1**：`validate_answer` 限制 `text` ≤ 2000 字（與卡片留言一致）。
8. **R1-m4**：問題被取消（任務取消、人工 retry、規格版本改變）時發出 outbox 事件 `task.question_canceled`（payload：`task_id`、`question_id`、`reason`），
   由應用層在狀態轉移處做；trigger 保留當保底。contracts 補事件 schema 與 fixture。
9. **R4-m2**：`spec_change=true` 時把使用者填的 `text`（≤2000 字）存下來：寫進 audit，並放進 attention 訊息「需要修改規格：<前 200 字>」；Question JSON 新增選填 `spec_change_note`。
10. **R3-m4**：`materialize` 回傳的 Task 也走 `_task_extras`。
11. **R1 待確認 1**：確認 `remind_due` 發的 `attention.raised` 事件其 aggregate_id／version 的用法與現有事件消費端相容；不相容就改成相容的寫法並補測試。
