# P2-VA：後端審查修正的複查（帳號 claude-alarmchang）

## 使用者原話
> （2026-12-17）上面討論到的功能都要做 還要有地方可以輸入notion api key 讓某些文件可以上notion 歸檔
> （2026-12-26）全部開工 平行開幹

第一輪獨立審查對後端提出了問題，原開發者已修正並合併。你是第二位獨立審查者，程式與修正都不是你寫的。請複查修正是否真的解決了問題，以及修正有沒有帶進新的問題。

## 範圍
- **E5**（匯入精靈，ADR-0024）：兩個 blocker（評估結果可能帶出 CI 指令裡的憑證；`scripts/import-repo.sh` 的推送目的地沒有釘住）與七個 major。
- **E4**（AD 登入，ADR-0023）：blocker 與 major 3–11。

每一包：第一輪審查結果在 `docs/dev/reviews/P2-R<包>.result.md`，修正單在 `docs/dev/tickets/p2/FIX-<包>.md`，修正者的回報在 `docs/dev/reviews/P2-FIX-<包>.report.md`（沒有這個檔的包，看 commit 訊息），修正的 commit 用 `git log --oneline --grep "p2/FIX-<包>"` 找，再 `git show`。

## 要回答的事
1. 第一輪的每一個 blocker 與 major：現在的程式是否真的解決（不是測試說解決）。判定「已解決／部分解決／未解決」，附 `檔案:行號` 與理由。
2. 修正帶進來的新問題：安全（權限、秘密外洩、注入）、正確性（交易、併發、冪等、migration 的 grant／revoke 與升降版）、和其他包的接口。
3. 修正所加的測試，在修正被還原時會不會失敗。
4. 整合者在這之後自己改的幾處也請一併看（`git log --oneline --author=alarm -- engine scripts deploy` 中 2026-12-26 的 commit）：登入流程接 AD（`engine/cc_engine/auth.py`、`api/app.py` 的登入與 `_user`）、Planka service user 改為 `projectOwner`（`admin.py`）、`scripts/lib.sh` 的 compose 組合、`deploy/s1/compose.yml` 掛載 secrets。

## 規則
- **不要修改任何程式或測試**。只寫一個檔案：`.cc-dev/REVIEW.md`（繁體中文），覆寫舊內容。
- 只回報讀過程式後確認的問題；每一項要有嚴重度（blocker／major／minor）、`檔案:行號`、具體失敗情境、建議修法。沒有把握的列在「待確認」。
- 結尾給結論：`approve` 或 `changes_requested`。
- 可以執行唯讀檢查（`PYTHONPATH=tools:engine:runner .venv/bin/pytest tests/unit -q -p no:cacheprovider`）；不得連外部網路、不得讀寫工作目錄以外的檔案、不得輸出任何密碼或 token。
- 以下是整合者提供的事實，不是結論：`tests/integration_p2` 已在測試 stack 上執行，69 個中 68 個通過；沒通過的一個是「AD 登入後以 Email 自動對應 Planka 身分」，原因是 Planka 不把 Email 給非管理員（service user 是 `projectOwner`），這一項等 owner 決定，不必再報。
