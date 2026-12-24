# FIX-W2：工作包 W2 的審查修正

## 使用者原話
> （2026-12-24）根據tickets 裡面要做的功能開工 最好能夠利用wroktree 平行開工使用 … 盡量使用本系統上面使用者的claude and codex 帳號

工作包 W2（PM-5）已合併並經另一個系列的帳號獨立審查。審查結果在 `docs/dev/reviews/PM-R2.result.md`。這張單把發現交回原開發者修正。

## 規則
- 工作方式同 `docs/dev/PM-CONTRACT.md` §1：TDD（每一項先寫出會失敗的測試，輸出存 `.cc-dev/RED.txt`；修到通過存 `.cc-dev/GREEN.txt`）、不 commit、回報寫 `.cc-dev/REPORT.md`（逐項：已修／不修與理由、對應測試、未執行的測試）。
- 每一項先讀審查原文與程式，**確認問題真的存在**再修。你判斷審查有誤時不要改，在回報寫出理由與證據。
- major 全部要處理。minor 預設也修；修法明顯超出比例或會變成 overdesign 的，在回報說明後可以不修。「待確認」的項目只處理下面「整合者補充」有寫的。
- 只改契約 §2 列給 W2 的檔案（含它的測試）。需要動別的檔案時寫在回報，不要改。不得刪測試、弱化 assert、skip、xfail。
- 修正不能改變契約 §3 已定的接口形狀；一定要改時寫在回報並說明誰會受影響。
- 以下「整合者補充」裡的修法是整合者的建議；與工作單的驗收條件衝突時以驗收條件為準並回報。

## 要修的項目
`docs/dev/reviews/PM-R2.result.md` 裡每一個 major 與 minor。

## 整合者補充
- **整合者決定（PM-R2 M1 與待確認 2）**：收件匣只給「能處理的人」。attention 的可見範圍對齊 `fleet.py` 裡 ack／resolve 的權限檢查：有 `project_id` 的 → 該專案 owner 與 operator（不論有沒有 `agent_id`）；沒有 `project_id` 的 agent 層級 → `fleet_admin`。若審查指出的情況與此不同，照「誰能 ack 或 resolve 就給誰」處理並在回報說明。
- **待確認 1（放行會被拒絕的任務）**：不排除，維持現狀（工作單字面）；不用改。
