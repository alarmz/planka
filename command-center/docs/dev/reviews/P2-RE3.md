# P2-RE3：工作包 E3（F3 規劃 agent 後端與 runner）的獨立審查（帳號 claude-mis）

## 使用者原話
> （2026-12-17）上面討論到的功能都要做 還要有地方可以輸入notion api key 讓某些文件可以上notion 歸檔
> （2026-12-26）全部開工 平行開幹

工作包 E3 由另一個系列的帳號開發，已合併到這個分支。你是獨立審查者，程式不是你寫的。

## 必讀
- `docs/dev/P2-CONTRACT.md`（§1 工作方式、§2 檔案擁有權、§3 接口、§4 的 E3 驗收條件）、`docs/adr/ADR-0022-agent-authored-projects-and-specs.md` 全文、`docs/adr/PHASE2-SUMMARY.md`
- 這一包的內容：在 repo 根目錄 `git log --oneline --grep "p2/E3"` 找出它的 commit，逐一 `git show`（你在 `command-center/` 下）。

## 要回答的事
1. 逐條驗收條件（契約 §4）與 ADR §2 的每一項決定：實作是否真的做到（不是測試說做到）。判定「符合／部分符合／不符合」，附 `檔案:行號`。
2. 安全：權限檢查有沒有漏的端點；沒有權限的人能不能從清單、計數、錯誤訊息、狀態碼看到或分辨不該知道的事；密碼、一次性密碼、token、API key 會不會出現在回應、audit、log、例外訊息、唯讀資料庫角色看得到的欄位；agent token 能不能打到使用者端點；注入（SQL、LDAP filter、路徑）。
3. 正確性：SQL（參數化、交易、併發、鎖）、冪等與重跑、邊界值、空資料、時間計算、分頁、migration（升降版、grant／revoke）。
4. 測試：每條驗收條件的測試在實作被拿掉或寫錯時會不會失敗（不是只測替身、不是恆真）；有沒有驗收條件沒有測試。
5. 超出 ADR 的東西（overdesign）或漏做的東西。

## 規則
- **不要修改任何程式或測試**。只寫一個檔案：`.cc-dev/REVIEW.md`（繁體中文），覆寫舊內容。
- 只回報讀過程式後確認的問題；每一項要有嚴重度（blocker／major／minor）、`檔案:行號`、具體失敗情境、建議修法。純風格意見不要列。沒有把握的列在「待確認」。
- 結尾給結論：`approve` 或 `changes_requested`。
- 可以執行唯讀檢查（`PYTHONPATH=tools:engine:runner .venv/bin/pytest tests/unit -q -p no:cacheprovider` 等）；不得連外部網路、不得讀寫工作目錄以外的檔案、不得輸出任何密碼或 token。
- 以下是整合者的「建議」而非規定：整合測試（`tests/integration_p2/`）還沒有在真的資料庫上執行過，所以 SQL 與 migration 的錯誤目前沒有任何東西擋著，請特別看；五個後端包是各自開發後才接在一起的，請看接口（契約 §3）兩邊對不對得上；你的價值在於找出測試沒有涵蓋的錯誤。
