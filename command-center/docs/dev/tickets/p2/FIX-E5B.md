# FIX-E5B：第二輪審查（P2-VA）留下的後端次要問題

## 使用者原話
> （2026-12-17）上面討論到的功能都要做 還要有地方可以輸入notion api key 讓某些文件可以上notion 歸檔
> （2026-12-26）全部開工 平行開幹

第二輪審查的結果在 `docs/dev/reviews/P2-VA.result.md`，請先讀「二、次要問題」。照 `docs/dev/P2-CONTRACT.md` 的工作方式（TDD：先寫會失敗的測試並把失敗輸出存到 `.cc-dev/RED.txt`；不刪測試、不放寬斷言、不 skip；不 commit；回報寫到 `.cc-dev/REPORT.md`）處理下面列的項目。每一項都要有「修正被還原就會失敗」的測試。

## 範圍
只改 `engine/cc_engine/domain/imports.py` 與 `tests/unit/engine/test_imports.py`。

- **第 13 項**：`public_assessment` 的每一項 `detail` 與整份的 `error` 現在是把存的字串截斷後原樣帶出。請改成由 `name`＋`status`＋`value`（以及固定的原因代碼）重新產生文字，存的字串只在「它等於程式自己會產生的固定文字」時才可能出現；測試：資料列的 `detail`／`error` 被放進任意字串（含看起來像金鑰或指令的內容）時，回傳裡完全沒有那段字串。
- **第 14 項**：MR 計數最多對 GitLab 連續送 100 個請求。降到最多 5 頁，超過就標「至少 N」；測試要驗證請求次數上限與「至少」的標示。
- **第 15 項**：`tests/unit/engine/test_imports.py:159` 附近有一個永遠成立的斷言（檢查不含「以上」，但程式用的字是「至少」）。改成真的會失敗的斷言（這是修正無效的測試，不是放寬）。
- 第 12 項（fleet 管理員的清單入口）不處理：畫面會提供可複製的網址。

## 不要動
- `engine/cc_engine/api/app.py`、`contracts/`、migration、`web/`、`tests/e2e/`、`tests/integration_p2/`：整合者正在改，動了會衝突。需要這些檔案配合時寫在回報裡。
- 不新增 API 欄位或端點。
- 整合測試由整合者在測試 stack 執行，回報標「未執行」。

## 驗證
`PYTHONPATH=tools:engine:runner .venv/bin/pytest tests/unit tests/contract -q -p no:cacheprovider`、`.venv/bin/ruff check engine runner tools tests`、`.venv/bin/mypy` 都要通過。
