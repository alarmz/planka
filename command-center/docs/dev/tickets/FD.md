# FD：網頁的審查修正（帳號 codex-mis）

## 使用者原話（2026-12-17）
> 好，開始開發 F1＋F2 請多加利用 claude-ai01 claude-ai02 codex-alarmcahng codex-ai01 codex-ai02 claude-mis codex-mis claude-alarmchang 這八個帳號平行開發 先用codex 系列的

Claude 系列帳號已完成獨立審查（`docs/dev/reviews/R1–R4.result.md`）。這張工作單是把審查發現交回開發者修正。

## 規則
- 照 `docs/dev/F1F2-CONTRACT.md` §7（TDD：每一項先寫出會失敗的測試、存 `.cc-dev/RED.txt`，修到通過存 `.cc-dev/GREEN.txt`；不 commit；回報寫 `.cc-dev/REPORT.md`）。`.cc-dev/` 內上一輪的檔案請直接覆蓋。
- 每一項先讀審查原文與程式，**確認問題真的存在**再修；若你判斷審查有誤，不要改，在回報寫出理由與證據。
- 只改下面列的檔案。需要動別的檔案時寫在回報。不得刪測試、弱化 assert、skip、xfail（整合測試裡把錯誤行為寫成預期的地方，依本單指示更正）。
- 以下各項的修法是整合者的「建議」；與 ADR-0020／0021 或使用者原話衝突時以後者為準並回報。

## 可改的檔案
`web/src/common.tsx`、`web/src/api.ts`、`web/src/questions.tsx`、`web/src/App.tsx`、`web/src/styles.css`
（這個工作包沒有前端測試框架：RED／GREEN 用型別檢查與你自己寫的 React 靜態渲染或小型腳本驗證，方法寫進回報；E2E 由整合者補。）

## 要修的項目
1. **R4-M2**：`usePoll` 遇暫時性錯誤（status 0、5xx、回應不是 JSON）時保留上一份 `data`，只有 401／403／404 才清空；`api()` 把非 JSON 回應轉成 `ApiError`（保留 HTTP status）。
   確認任務頁在一次 502 之後 `QuestionPanel` 不會卸載、已輸入的內容還在。其他用 `usePoll` 的頁面行為不得變差（既有 E2E 依賴錯誤時的橫幅：橫幅仍要顯示）。
2. **R4-m3**：409 的訊息改用 `error.details` 判斷（有 `current_version` → 版本不符；否則 → 問題已結束），不要比對英文訊息。
3. **R4-m4**：一次表單送出產生一個 Idempotency-Key，失敗後重送沿用同一個 key（內容改了才換新的）。
4. **R4-m1**：補充說明與文字題 `maxLength=2000`，並顯示剩餘字數。
5. **R4-m2**：勾選「這個回答會改變需求」時，把補充說明一併送出（`text`），欄位標題改為「要修改的內容」；Question 的新選填欄位 `spec_change_note` 有值時顯示在面板與歷史。
6. 既有 data-testid 一個都不能改或移除。
