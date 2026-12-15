# ADR-0019：Repo 設定頁與多 GitLab 專案

狀態：Accepted（使用者 2026-12-15：「好 跑完後開始做 Repo 設定頁」）｜日期：2026-12-15｜Stage：S4 延伸｜Workstream：W6/W5

相關：ADR-0013 §1（local broker）、ADR-0018（S4 sandbox GitLab、shared mirror）、SPEC §3（角色）、§6（Git/GitLab）。

## 1. 背景

S4 的 GitLab 連線目前寫在 `.state/gitlab.env`，engine 啟動時讀，整個 engine 只能接**一個** GitLab project
（`gitlab_flow.config()`，mirror key `gl-<project id>`）。專案綁定只能用 `engine-admin repo-bind`。使用者要一個管理介面，
之後接公司正式 GitLab；公司會有多個 repo。這不在 SPEC/ACCEPTANCE 內，是新功能。

## 2. 決策

### 2.1 資料（migration 0013）
- `engine.repo_connections`：一個 GitLab 站台。`name`、`base_url`、`secret_ref`、`created_by`、`version`。
- `engine.repo_targets`：一個 GitLab project。`connection_id`、`gitlab_project_id`、`project_path`、`mirror_key`、`last_check`
  （jsonb）、`created_by`、`version`。唯一 `(connection_id, gitlab_project_id)`。目標分支固定 `main`。
  `mirror_key` 建立時決定、之後不變（舊 sandbox 沿用 `gl-<project id>`，進行中的 task 不丟 mirror 裡的 ref；新的用 `gl-<target id>`）。
- `engine.projects.repo_target_id`：`repo_binding = 'gitlab'` 時必填，`'local'`／NULL 時必為 NULL（check constraint）。
- 舊資料：migration 不動既有綁定；engine 啟動時若 env 有 `CC_GITLAB_INTERNAL_URL`＋`CC_GITLAB_PROJECT_ID`，冪等建立
  `sandbox` connection（`secret_ref = sandbox`）＋target（mirror key `gl-<project id>`），把 `repo_target_id` 為空的
  `gitlab` 專案指向它。

### 2.2 Secret 一律不經過瀏覽器
- `secret_ref` 是**名稱**，對應伺服器上的目錄 `$CC_SECRETS_DIR/gitlab/<name>/`，內含 `token`、`ca.crt`、`webhook`
  三個檔案（由維運放；不可 world-readable，否則視為 `bad_mode` 不使用）。名稱只能 `[a-z0-9][a-z0-9-]{0,39}`，不接受路徑。
- UI／API 只回每個檔案 `present|missing|bad_mode`，不回內容、長度、前綴。API 不提供寫入 secret 的端點。
- Engine 不再從環境變數拿 broker token／webhook secret；sandbox 的 overlay 把 `gitlab.env` 裡的值寫成
  `.state/secrets/gitlab/sandbox/`（0640，group 給 engine container）後唯讀掛進去。
- 理由：SPEC §3「禁止共用瀏覽器管理員 token」、G4-007 的 token 不外洩要求；寫入 secret 的網頁表單是額外攻擊面。

### 2.3 權限
- 新系統角色 `repo_admin`（`engine.user_roles`，和 `fleet_admin` 同方式）＝SPEC 的 Admin（系統配置）。只有它能新增／修改
  connection 與 target、執行「測試連線」。**不代表**有任何專案的授權。
- 專案綁定（local ↔ 某個 target）由該專案的 **Project Owner** 做；只能選已存在、最近一次檢查通過的 target。
  `repo_admin` 沒有專案 owner grant 就不能綁。
- 綁定規則沿用 ADR-0013：專案有任何 attempt 之後不能改。每次變更寫 audit（操作者、角色、前後值、時間、correlation id）。
- 所有檢查在 server 端逐物件做；沒權限的物件 404／403，非只隱藏按鈕。

### 2.4 測試連線（broker 端執行，結果寫 `last_check`）
逐項回報 pass/fail＋原因（不含 secret）：TLS（只信 `ca_ref`）、token 有效且是 broker 使用者、project 存在、broker 有
Developer 以上權限、`main` 受保護且只有 broker 能推、webhook 存在且指向本 engine、有 pipeline 設定。
host 必須在 `CC_GITLAB_ALLOWED_HOSTS`（env，維運設定）內：管理介面不能把 broker 指去任意主機。

### 2.5 多 GitLab project
- `gitlab_flow.config()` 改成 `config_for(conn, project_id)`：由專案的 target＋connection 組 `GitLabConfig`（同一份驗證）。
- mirror key 改 `gl-<connection id>-<gitlab project id>`；`sync_mirrors` 每個有綁定的 target fetch 一次。
- op 的 target 由 task 的專案決定（綁定在開工後不變），`git_ops` 不需新欄位。
- webhook URL 不變；`X-Gitlab-Token` 逐一以 constant-time 比對各 connection 的 `webhook`，找到 connection 後再用 body 的
  project id 找 target，對不上一律 401／ignored。
- CI poll、merge、revert、note 都用該 task 專案的 target。

### 2.6 UI
- `/settings/repos`（`repo_admin` 才看得到入口）：connection 列表、target 列表、狀態燈、「測試連線」按鈕、最後檢查時間與逐項結果。
- 專案頁加「Repository」區塊（owner 可改，其他人唯讀）：目前綁定、可選 target、開工後鎖住並說明原因。
- 繁中文案；data-testid 穩定；token 永遠只顯示「已設定／缺少／權限錯誤」。

## 3. 驗收（新案例 R4-*，不在凍結的 catalog）

ACCEPTANCE／`acceptance-cases.json` 是凍結規格（72 個案例），registry 必須對得上 catalog，所以 R4 不進 registry、不產正式證據、
不影響任何 stage gate。它們以開發回歸執行（`npx playwright test tests/e2e/r4`、`pytest tests/integration_s4/test_repo_settings.py`），
結果記在本 ADR／交付說明。owner 若要列為正式驗收，需先把案例加進 catalog。

| 案例 | 內容 | 測試 |
|---|---|---|
| R4-001 | repo_admin 開 Repo 設定、sandbox 連線 secret 已設定、測試連線全綠；新增連線（secret 缺少 → 提示、檢查在 secrets 失敗）；主機不在允許清單被拒；非 repo_admin 看不到；頁面無 token | `tests/e2e/r4/R4-001.spec.ts` |
| R4-002＋R4-003 | Owner 在 Repository 頁把專案 A 綁到 app2；B 綁 app；兩個任務同時跑到 DONE；MR／candidate／pipeline／merge 各在自己的 GitLab project；開工後鎖住 | `tests/e2e/r4/R4-002.spec.ts` |
| R4-004 | 權限：非 repo_admin 403、沒 grant 404、repo_admin 沒 owner 不能綁、開工後 409 binding_locked、錯誤輸入 400 | `tests/integration_s4/test_repo_settings.py` |
| R4-005 | 測試連線失敗原因逐項（secret 缺、TLS／CA、token、project 路徑、權限、main 保護、webhook、CI）；沒通過的 target 不能綁（409 target_not_checked） | `tests/unit/engine/test_repo_check.py`、`test_repo_settings.py` |

另有 unit：`test_repos.py`（secret 檔案狀態、symlink／world-readable 拒用、名稱驗證、webhook token 對應 connection）、
`test_gitlab_mirror.py`（每個 target 一份 mirror、一輪一次 fetch、壞 target 不影響其他）。

## 4. 不做
- 網頁輸入 token／CA；GitLab 以外的 forge；自動在 GitLab 端建立 webhook 或保護規則（只檢查、提示）。

## 5. 之後接公司正式 GitLab 的步驟

1. 維運（伺服器上）
   - 在 engine 主機建立 `$CC_SECRETS_DIR/gitlab/<名稱>/`（目錄 0750），放三個檔案，0640 或 0600，不可 world-readable，
     engine container 要讀得到（擁有者／群組對應 engine 身分）：
     - `token`：公司 GitLab 上 broker 帳號的 token（scope `api`、`write_repository`），該帳號要是目標 project 的 Maintainer。
     - `ca.crt`：公司 GitLab 的 CA 憑證（engine 只信這個 CA，不會關掉 TLS 驗證）。
     - `webhook`：一段隨機字串，等一下也要填到 GitLab 的 webhook secret token。
   - 把公司 GitLab 主機名稱加進 engine 的 `CC_GITLAB_ALLOWED_HOSTS`，重啟 engine。
2. GitLab 上（每個 project）
   - `main` 設成受保護：只有 Maintainer 能推、禁止 force push。
   - Webhook：URL `https://<Command Center>/api/v1/integrations/gitlab/webhook`、secret token = 上面的 `webhook` 檔內容、
     只勾 Pipeline events。
   - `main` 上要有 `.gitlab-ci.yml`。
3. Command Center（`repo_admin` 帳號）
   - Repo 設定 → 新增連線：名稱、GitLab 網址、Secret 名稱（= 步驟 1 的 `<名稱>`）。三個 secret 應顯示「已設定」。
   - 加入 GitLab project（ID 與 group/project 路徑）→ 測試連線，8 項全部通過。
4. 專案 Owner：專案的 Repository 頁選這個 GitLab project → 儲存（只能在開工前改）。
5. 依 ADR-0018 §7，改接公司 GitLab 後要對它重跑 G4-001..010 的 sandbox 驗收（目前測試工具讀的是本機 sandbox 的
   `gitlab.env`，屆時要再調整成讀公司環境）。

`repo_admin` 角色授予：`scripts/engine-admin.sh grant --username <帳號> --role repo_admin`。
