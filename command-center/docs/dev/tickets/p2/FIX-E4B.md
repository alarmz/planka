# FIX-E4B：第二輪審查（P2-VA）留下的後端次要問題

## 使用者原話
> （2026-12-17）上面討論到的功能都要做 還要有地方可以輸入notion api key 讓某些文件可以上notion 歸檔
> （2026-12-26）全部開工 平行開幹

第二輪審查的結果在 `docs/dev/reviews/P2-VA.result.md`，請先讀「二、次要問題」。照 `docs/dev/P2-CONTRACT.md` 的工作方式（TDD：先寫會失敗的測試並把失敗輸出存到 `.cc-dev/RED.txt`；不刪測試、不放寬斷言、不 skip；不 commit；回報寫到 `.cc-dev/REPORT.md`）處理下面列的項目。每一項都要有「修正被還原就會失敗」的測試。

## 範圍
只改 `engine/cc_engine/domain/ad.py`、`engine/cc_engine/domain/ad_login.py`、`scripts/ldap-up.sh` 與對應的 `tests/unit/engine/test_ad*.py`。

- **第 6 項**：AD 設定不完整時，現在每個請求都會記一行 warning。（建議）讓 `ad.settings_from_env()` 對同一組環境值只解析一次、同一個問題只記一次 log；環境值改變時要重新解析（測試會改環境變數）。呼叫端 `app.py` 不用改。
- **第 7 項**：同一個人同時送出的多個請求，到期時各自去問一次 AD。（建議）在 `ad_login.recheck` 用條件式 UPDATE 先搶到「這一輪由我查」，沒搶到的請求直接沿用目前狀態（視為仍有效）；AD 查詢失敗或被截斷時不可讓任何人被登出，並且下一個週期還會再查。
- **第 8 項**：還沒綁 Planka 身分的 AD 使用者，每次登入都會抓一次 Planka 全部使用者。以目前 service user 的權限永遠對不到。（建議）對不到時記下時間（不加資料表欄位：用現有欄位或程序內的短期記錄都可以，請在回報說明選擇），一段時間內（預設 1 小時，可用環境變數調整）不再試；對到就照舊寫入。
- **第 11 項**：`scripts/ldap-up.sh up` 中途失敗會留下不一致狀態（目錄容器在跑、`ldap.on` 沒寫）。（建議）失敗時把狀態收回到「AD 關閉」並以非 0 結束，訊息寫明下一步；不要印出任何密碼或金鑰。這一項可用 `tests/unit/engine/test_ad.py` 現有的「讀腳本內容」方式測。
- 第 9 項（503／401 可分辨帳號來源）不處理，在回報寫一句即可。

## 不要動
- `engine/cc_engine/api/app.py`、`contracts/`、migration、`web/`、`tests/e2e/`、`tests/integration_p2/`：整合者正在改，動了會衝突。需要這些檔案配合時寫在回報裡。
- 不新增 API 欄位或端點。
- 整合測試由整合者在測試 stack 執行，回報標「未執行」。

## 驗證
`PYTHONPATH=tools:engine:runner .venv/bin/pytest tests/unit tests/contract -q -p no:cacheprovider`、`.venv/bin/ruff check engine runner tools tests`、`.venv/bin/mypy` 都要通過。
