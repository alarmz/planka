# P2-RW3：畫面包 W3（提案、AI 起草、規格作者標示）的獨立審查（帳號 codex-ai01）

## 使用者原話
> （2026-12-17）上面討論到的功能都要做 還要有地方可以輸入notion api key 讓某些文件可以上notion 歸檔
> （2026-12-26）全部開工 平行開幹

畫面包 W3 由另一個帳號開發，已合併到這個分支。你是獨立審查者，程式不是你寫的。

## 必讀
- `docs/dev/P2-WEB-CONTRACT.md`、工作單 `docs/dev/tickets/p2/W3.md`、`docs/adr/ADR-0022-agent-authored-projects-and-specs.md` 全文。
- 這一包的檔案：`web/src/p2-proposals.tsx`、`web/src/p2-proposals.css`、`tests/web-unit/p2-proposals.spec.ts`、`tests/e2e/ui/G7-10*.spec.ts`（在 repo 根目錄 `git log --oneline --grep "p2/W3"` 可找到它的 commit）。
- 它呼叫的後端：`contracts/openapi/engine-v1.yaml` 與 `engine/cc_engine/api/p2_*.py`、對應的 `domain/`。畫面送的請求、讀的欄位、處理的錯誤碼要和後端實際的行為對得上。

## 要回答的事
1. 工作單「要做到的」每一項：畫面是否真的做到。判定「符合／部分符合／不符合」，附 `檔案:行號`。
2. 和後端對不上的地方：路徑、方法、欄位名稱、必帶的 header（Idempotency-Key）、`expected_version`、錯誤碼與狀態碼。這是最容易錯的地方，請逐個請求對照後端程式。
3. 安全：密碼、key、一次性密碼有沒有留在 React state、DOM、網址、localStorage、console、錯誤訊息裡超過必要的時間；沒有權限的人會不會看到按鈕或資料；有沒有把後端回的字串當 HTML 插入；連結與導頁有沒有可被外部控制的目的地。
4. 行為：載入中／空白／錯誤三種狀態、409 的處理、重複送出、輪詢會不會停不下來或在離開頁面後繼續、鍵盤操作、確認對話框寫明對象與後果。
5. 測試：web-unit 的每個測試在實作寫錯時會不會失敗；e2e 有沒有恆真或只測到攔截回應的斷言；工作單有哪一項沒有測試。
6. 超出工作單的東西或漏做的東西。

## 規則
- **不要修改任何程式或測試**。只寫一個檔案：`.cc-dev/REVIEW.md`（繁體中文），覆寫舊內容。
- 只回報讀過程式後確認的問題；每一項要有嚴重度（blocker／major／minor）、`檔案:行號`、具體失敗情境（誰、做什麼、看到什麼）、建議修法。純風格意見不要列。沒有把握的列在「待確認」。
- 結尾給結論：`approve` 或 `changes_requested`。
- 可以執行唯讀檢查；不得連外部網路、不得讀寫工作目錄以外的檔案、不得輸出任何密碼或 token。
- 以下是整合者的「建議」而非規定：這一包的 e2e 已由整合者在測試 stack 跑過並通過（整合者只補了測試的前置與「預期的錯誤回應」宣告）；所以請把力氣放在 e2e 沒有走到的路徑。
