# FB：Planka 卡片指令的審查修正（帳號 codex-ai02）

## 使用者原話（2026-12-17）
> 好，開始開發 F1＋F2 請多加利用 claude-ai01 claude-ai02 codex-alarmcahng codex-ai01 codex-ai02 claude-mis codex-mis claude-alarmchang 這八個帳號平行開發 先用codex 系列的

Claude 系列帳號已完成獨立審查（`docs/dev/reviews/R1–R4.result.md`）。這張工作單是把審查發現交回開發者修正。

## 規則
- 照 `docs/dev/F1F2-CONTRACT.md` §7（TDD：每一項先寫出會失敗的測試、存 `.cc-dev/RED.txt`，修到通過存 `.cc-dev/GREEN.txt`；不 commit；回報寫 `.cc-dev/REPORT.md`）。`.cc-dev/` 內上一輪的檔案請直接覆蓋。
- 每一項先讀審查原文與程式，**確認問題真的存在**再修；若你判斷審查有誤，不要改，在回報寫出理由與證據。
- 只改下面列的檔案。需要動別的檔案時寫在回報。不得刪測試、弱化 assert、skip、xfail（整合測試裡把錯誤行為寫成預期的地方，依本單指示更正）。
- 以下各項的修法是整合者的「建議」；與 ADR-0020／0021 或使用者原話衝突時以後者為準並回報。

## 可改的檔案
`engine/cc_engine/adapters/planka/commands.py`、`sync.py`、`cardnotes.py`、`client.py`（只在需要新的讀取方法時）、`tests/unit/engine/test_card_commands.py`、`test_waiting_list.py`、`test_card_notes.py`（只新增案例）、`tests/integration_f1f2/test_card_commands.py`

## 要修的項目
1. **R4-M1／R2-2（安全）**：留言指令的作者與文字不得取自 webhook payload。從 Planka 重新讀回該留言（已抓的留言清單裡找 `id == comment_id`；清單若分頁就翻頁或直接查該則），
   用 Planka 回傳的 `text`、`userId` 再 `parse` 與做身分對應；找不到 → 不執行（結果 `comment_missing`）。補單元與整合測試：偽造的 payload（留言不存在、作者或文字與 Planka 不符）不得生效。
2. **R2-1**：`/cc answer` 只接受「問題留言貼出之後才寫的留言」：`int(comment_id) > int(question.planka_comment_id)`；`planka_comment_id` 為空時比對留言 `createdAt` 與 `asked_at`。
   不符回「此留言早於目前待回答的問題，請針對新問題重新回答」。成功的回覆改成「已回答問題：<題目前 40 字> → <答案>」。
3. **R2-3**：只有 webhook 確定是人拖動時才留「已移回」的留言；reconcile／補投影造成的移動不留言（`_restore` 加 `notify` 參數）。
4. **R2-4**：reason 為 `question` 的 NEEDS_ATTENTION 不貼「需要處理：question」（由問題留言負責）；`question_limit` 貼「需要處理：問題過多，請檢查規格」。
5. **R2-5**：欄名顯示用同一個對照表（Backlog／Ready／Running／Review／Done／等待處理），Done 拒絕訊息不得出現 `Waiting`。
6. **R4-m5**：題目、選項、回答文字貼進留言前跳脫 Markdown 連結與圖片語法（`[`、`]`、`(`、`)`、`!`、反引號、`<`、`>`），不得產生可點的連結。
7. **R3-M2（卡片路徑）**：`/cc assign <帳號>` 只在**該任務專案**的 agent 裡找（`agent_projects`）；找不到一律回「找不到指定的 agent」，不透露其他專案的 agent。
8. 處理 `task.question_canceled` 事件（FA 會新增，payload `task_id`、`question_id`、`reason`）：在卡片留言「這個問題已取消」（結尾 `cc-event` 去重）。
9. **R2 待確認 1**：確認 Planka 2.3.1 `GET /api/cards/{id}/comments` 是否分頁（讀 `engine/cc_engine/adapters/planka/client.py` 與 repo 內的 Planka 原始碼／fixture；你連不到 Planka）。
   若會分頁，標記比對（`cc-reply`、`cc-question`、`cc-event`）要翻頁找完或有上限地找最新 N 頁；把結論寫進回報。
