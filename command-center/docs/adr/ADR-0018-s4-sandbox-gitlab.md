# ADR-0018：S4 sandbox GitLab（本機 GitLab CE，代替尚未定案的 D-02）

狀態：Proposed（agent 草擬，待 owner 核准）｜日期：2026-12-14｜Stage：S4｜Workstream：W6
依據：SPEC §6.2（Git broker、TLS、protected main、candidate、webhook）、§8（S4 不得以 local bare Git 代替 sandbox GitLab）、
ADR-0008（candidate 策略）、ADR-0013 §1（local broker）；決策 D-02（公司 sandbox GitLab，open）。

## 背景
S4 的 G4 案例要求「實際 sandbox MR、review fail→fix→pass、CI fail→修正、重複/遺失 webhook、target race、保護 main」。
D-02（公司 sandbox 專案、公司 CA、token scope、tier、branch protection）尚未核准。使用者 2026-12-14 決定：
開發期間在本機以 Docker 跑 GitLab CE 當 sandbox，不寫假的 GitLab API。

## 1. 部署（`deploy/s4/compose.yml`，stack `ccs4`）
- `gitlab/gitlab-ce:19.6.3-ce.0` 與 `gitlab/gitlab-runner:alpine-v19.6.2`，以 digest 鎖定（SPEC §2）。
- 只綁 `127.0.0.1:47343`（HTTPS）；SSH、registry、KAS、pages、監控關閉。
- TLS：`scripts/gitlab-up.sh` 產生**測試 CA**（`.state/gitlab/ca.key` 不離開 0700 目錄）簽發 `gitlab.ccs4.test`。
  Broker 只信任這個 CA（`CC_GITLAB_CA_FILE`），不關 TLS 驗證；換公司 GitLab 時改成公司 CA（D-02）。
- 網路：GitLab 與 runner 在 `ccs4-sandbox` 網路；Engine 加入此網路，以 `https://gitlab.ccs4.test` 存取。
- Runner：shell executor 在 runner container 內執行 job，**不掛 Docker socket**（SPEC §6.1）。

## 2. 身份與權限（合成帳號，非真人）
| 身份 | 角色 | Token scope | 用途 |
|---|---|---|---|
| root | admin | `api, create_runner`（bootstrap 用） | 建立專案、seed、保護分支、註冊 runner；Engine 不使用 |
| `cc-broker` | Maintainer | `api, write_repository` | **唯一寫入者**：push agent/candidate 分支、建 MR、受控合併、revert |
| `cc-reviewer` | Reporter | （S4 後段發給 reviewer 流程） | 只讀與留言，不能 push |
- Token 存 `.state/gitlab.env`（0600），只由 Engine 的 broker 讀取；Runner 與 agent 拿不到（SPEC §6.2）。
- 專案 `cc-sandbox/app`：`main` protected（Maintainer push/merge、禁止 force push）；`only_allow_merge_if_pipeline_succeeds`。
- Seed：`README.md`、`.cc/smoke.json`、`.gitlab-ci.yml`、`ci/run-tests.sh`、`tests/readme.sh`。
  `.gitlab-ci.yml`、`.cc/`、`ci/` 是受保護路徑：agent 的 bundle 改到就拒絕（不能把 CI 改成永遠通過）。

## 3. 範圍與限制
- 這是**開發用的 sandbox**。G4 正式 gate 仍需 owner 核准本 ADR 作為 D-02 的替代，或改接公司 sandbox；未核准前 S4 gate 記 BLOCKED。
- CE 版沒有 merged results pipeline 與 merge train（SPEC §6.2「不可假定付費功能」）：採 ADR-0008 的受控 candidate 分支
  `cc/candidate/<task>/<n>`，CI 在 candidate 上跑；合併 = broker 把已驗證 candidate fast-forward push 到 `main`
  （非 fast-forward 會被拒，就是 target race 的 CAS），之後以 API 回查 `main` 的 SHA/tree。

## 4. Engine 整合（`repo_binding = 'gitlab'`，migration 0010）
- **Broker 鏡像**：Engine 為每個 GitLab 專案保留一個本地 bare repo（broker 的隔離 clone）。dev 的 base = 鏡像 fetch 後的
  `main`；runner 收到的仍是 broker 產生的 source bundle（runner 永遠拿不到 GitLab token）。
- **驗證不變**：bundle 仍由 `git_local.import_bundle` 在鏡像的 quarantine 驗證（digest、大小、祖先、受保護路徑、
  gitlink/symlink）；GitLab profile 額外把 `ci/` 列為受保護路徑。candidate 仍在鏡像以 merge-tree 產生。
- **對 GitLab 的寫入走 outbox**（`engine.git_ops`，`op_key` unique）：dev 成功時在同一個 DB 交易寫入
  `push_agent`（`agent/<task>/<attempt>`）、`push_candidate`（`cc/candidate/<task>/<n>`）、`ensure_mr` 三筆。
  背景 worker 依序執行：push 不 force、只允許受控 refs；MR 描述帶 `<!-- cc-op:<op_key> -->`，遺失 response 時
  以同一 key 查回（G4-005）。失敗依指數退避重試；TLS 錯誤、權限錯誤不重試，開 attention。
- **CI 狀態**（`engine.ci_pipelines`）：GitLab webhook（`/api/v1/integrations/gitlab/webhook`，`X-Gitlab-Token`
  常數時間比對、`X-Gitlab-Event-UUID` 去重）與 sweeper 輪詢都寫同一列。只接受同一 candidate 的 pipeline；
  較舊的 pipeline id 不覆蓋較新的；final 狀態不倒退回 running（G4-009）。
- **合併核准**（G4-004、G4-008）：GitLab 專案的 merge 核准額外要求 `ci_pipelines` 中**確切 candidate** 的狀態為
  `success`，否則 409 `ci_not_passed`（狀態不變）。合併 = `git_gitlab.merge_push`（fast-forward push，非 fast-forward
  即 target race → 沿用 ADR-0013 的 `_retarget`：舊 approval superseded、建新 candidate 並推新的 candidate 分支、
  回到 VALIDATION_QUEUED，新 candidate 要重新 CI）。回查 SHA（ls-remote）與 tree（fetch）。
- **post-merge smoke**：沿用宣告式 smoke（在鏡像 fetch 後的 `main` 上檢查）。失敗 → NEEDS_ATTENTION + critical
  attention；owner 可呼叫受控 revert（G4-010）：broker 在 `main` 上新增一個 commit，tree = `target_before` 的 tree，
  parent = 合入的 commit（不改寫歷史、不 force push），以 fast-forward push 套用並回查。

## 5. 跨 provider review 與 review schema（F-S4-W6-02，G4-002/003）
- **派工**：review 除了既有的「不同身份、不可審自己的任務」，再加上**跨 provider**（SPEC §6.2 預設：Claude dev → Codex review，
  反之亦然）。沒有合格 reviewer 時 task 停在 REVIEW_QUEUED，絕不自審。既有測試全部已是跨 provider，不需修改。
- **Schema**（GitLab 專案）：review verdict 必須符合 `{candidate_sha, verdict, findings:[severity, path, line, reason, test_gap],
  evidence_refs}`；severity ∈ critical/major/minor/info，path 為 repo 內相對路徑（不可 `..`、不可絕對路徑），line ≥ 1 或 null
  （檔案層級），test_gap 為 boolean；changes_requested 至少一個 finding。不符 → attempt `evidence_missing`，不算 review。
  verdict 名稱沿用既有 `accept`（= SPEC 的 approve），不改 frozen draft 的 enum。
- Runner 只轉送型別正確的欄位（型別錯就丟掉、不轉換），讓 Engine 拒絕而不是猜。S3 local 流程的 `{severity, title}` 不變。
- **MR 留言**：每個 review verdict 以 `note` outbox 操作貼到該 dev attempt 的 MR，內容含 candidate SHA、reviewer agent 與
  provider、findings 表格。每個 dev attempt 有自己的分支與 MR；被退回的舊 MR 與留言保留為歷史，merge digest 只綁最新 review。
- 留言目前以 broker 身份發出（`cc-reviewer` 專用 token 待 D-05 定案 independent reviewer 身份後啟用）。
