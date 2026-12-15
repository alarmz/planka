# Repo 設定（ADR-0019）開發驗證報告

> 這是**使用者要求的新功能**，不在凍結的 SPEC／ACCEPTANCE 內。R4 案例沒有進 catalog／registry，所以**不是正式驗收證據**，
> 不影響任何 stage gate；以下是開發回歸結果。owner 若要列為正式驗收，需先把 R4 案例加進 catalog。

分支 `cc/repo-settings`（建在 `cc/s4-gitlab` 之上），環境 ccs1（Engine）＋ccs4（本機 GitLab CE，含第二個 project `cc-sandbox/app2`）。

## 1. 結果（commit `389dd208` 的程式；之後只有文件與 rebase）

| 測試 | 結果 |
|---|---|
| R4-001 Repo 設定頁：連線、secret 狀態、測試連線 8 項、新增連線（secret 缺 → 提示）、允許清單外主機被拒、非 repo_admin 看不到、頁面無 token | PASS |
| R4-002 Owner 在 Repository 頁把 A 綁 app2、B 綁 app；兩個任務同時跑到 DONE；MR／candidate／pipeline／merge 各在自己的 project；開工後鎖住 | PASS |
| `tests/integration_s4/test_repo_settings.py`（R4-004／R4-005：權限 401/403/404、輸入驗證 400、secret 缺失的檢查、409 target_not_checked／binding_locked） | 7/7 |
| `tests/integration_s4` 全部（含既有 G4 broker 測試，確認 broker 改成每專案設定後沒壞） | 35 PASS＋上面 1 個測試假設修正後通過 |
| G4-001..010 sandbox e2e（dev run，非證據） | 8/8 |
| S1–S3 e2e（baseline、s1、s2、s3） | 27/27 |
| ccs1 `tests/integration` | 20/20 |
| unit＋contract | 977/977；ruff、mypy、tsc（web＋e2e）乾淨 |

## 2. 開發中發現並修正

- 第一次整合跑：`engine-admin repo-bind --kind gitlab` 在主機上執行，沒有 GitLab env，找不到 sandbox target → G4 e2e 8/8、
  integration_s4 9 個、R4-002 全部失敗。改成沒給 `--target` 時用 Engine 啟動時建好的 `sandbox` 連線（`0210392a`）。
- Repo 設定表單的 HTML `pattern` 在 Chromium 的 `v` flag 下不合法，產生 console error（R4-001 失敗）→ 跳脫 `-`。
- 測試假設：sandbox 連線只有一個 target；R4-002 會合法地加入 app2 → 改成檢查 sandbox 的 project 在其中（`a5630f47`）。
- R4-001 刻意送允許清單外的主機，瀏覽器會記一筆 400 → 以 `consoleGuard.allow` 註明理由。

## 3. RED 證據與強度（照實揭露）

測試都先寫、先跑、看到失敗才實作，但強度不一：

| 測試 | RED 時的失敗 | 強度 |
|---|---|---|
| `tests/unit/engine/test_repos.py` | `ImportError: cannot import name 'repos'`（模組不存在） | 弱：只證明測試先於程式 |
| `tests/unit/engine/test_gitlab_mirror.py`（改寫成每 target 一份 mirror） | 5 failed：`repos` 沒有 `config_for_row`、`mirror()` 簽名不同 | 中：舊行為（全 engine 一份 mirror）不符新斷言 |
| `tests/unit/engine/test_repo_check.py` | `ImportError: cannot import name 'repo_check'` | 弱 |
| `tests/integration_s4/test_repo_settings.py`（對舊 engine） | fixture 失敗：`--role repo_admin` invalid choice | 弱：停在第一個前置條件 |

## 4. 對既有環境的影響

- Engine 環境變數不再有 broker token／webhook secret；改由 `scripts/lib.sh sync_gitlab_secrets` 從 `.state/gitlab.env` 寫成
  `.state/secrets/gitlab/sandbox/`（0640）唯讀掛進 container。
- ccs1 資料庫已升到 migration 0013；舊分支（`cc/s4-gitlab` 以前）的 engine 不認得 0013，無法在 ccs1 啟動（migration 只往前）。
- `scripts/gitlab-up.sh` 會多建 `cc-sandbox/app2`（seed、main 保護、共用 runner、webhook），`gitlab.env` 多一行
  `CC_GITLAB_PROJECT2_ID`。
