# FIX-W8：工作包 W8 的審查修正

## 使用者原話
> （2026-12-24）根據tickets 裡面要做的功能開工 最好能夠利用wroktree 平行開工使用 … 盡量使用本系統上面使用者的claude and codex 帳號

工作包 W8（PM-9、PM-7）已合併並經另一個系列的帳號獨立審查。審查結果在 `docs/dev/reviews/PM-R8.result.md`。這張單把發現交回原開發者修正。

## 規則
- 工作方式同 `docs/dev/PM-CONTRACT.md` §1：TDD（每一項先寫出會失敗的測試，輸出存 `.cc-dev/RED.txt`；修到通過存 `.cc-dev/GREEN.txt`）、不 commit、回報寫 `.cc-dev/REPORT.md`（逐項：已修／不修與理由、對應測試、未執行的測試）。
- 每一項先讀審查原文與程式，**確認問題真的存在**再修。你判斷審查有誤時不要改，在回報寫出理由與證據。
- major 全部要處理。minor 預設也修；修法明顯超出比例或會變成 overdesign 的，在回報說明後可以不修。「待確認」的項目只處理下面「整合者補充」有寫的。
- 只改契約 §2 列給 W8 的檔案（含它的測試）。需要動別的檔案時寫在回報，不要改。不得刪測試、弱化 assert、skip、xfail。
- 修正不能改變契約 §3 已定的接口形狀；一定要改時寫在回報並說明誰會受影響。
- 以下「整合者補充」裡的修法是整合者的建議；與工作單的驗收條件衝突時以驗收條件為準並回報。

## 要修的項目
`docs/dev/reviews/PM-R8.result.md` 裡每一個 major 與 minor。

## 整合者補充
- **整合者跑畫面測試發現的兩個失敗，請一併修（先重現原因再修）**：
  1. `tests/e2e/ui/PM7-001.spec.ts:65`：編輯里程碑日期時 `milestone-edit-date` 一直「element was detached from the DOM」直到逾時。看起來是編輯中的列在重新讀取資料時被整個重新掛載，使用者輸入到一半會被打斷。編輯中的列不可以因為資料更新而重掛或丟失輸入。
  2. `tests/e2e/ui/PM9-003.spec.ts`：斷言「the typed text is still there」失敗，`guidance-input` 的值變成空字串（取消離開之後輸入不見了）。
- 其餘 e2e（PM7-002、PM9-001、002、004）已通過。
