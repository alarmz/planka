# ADR-0013：S3 規格一致性修正（真 merge 才 DONE、審查與驗證階段可取消）

狀態：Proposed（agent 草擬，待 owner 核准 contracts_freeze）｜日期：2026-12-14｜Stage：S3
取代：ADR-0012 §5 的 no-repo merge adapter 與「審查/驗證階段不能取消」的已知限制。
依據：SPEC §1（停止執行）、§3.1（自審禁止）、§4（`cancel` 指令、Attempt 欄位）、§5（DONE、MERGE_PENDING、CANCEL_REQUESTED 規則）、
§7（Git broker、candidate、post-merge smoke）、§8（S4 可用 local bare Git fixture）；ADR-0008（candidate 策略）。

## 背景（為什麼改）
STAGE-3 報告（b191e412）把兩件事寫成 owner 選擇題，實際上是偏離規格：
1. ADR-0012 §5 的 no-repo adapter 沒有 merge、沒有 post-merge smoke 就進 DONE。SPEC §5 的 DONE 是「protected merge 已確認，
   合入 commit 綁定通過 candidate；post-merge smoke pass」。
2. 允許轉移集合把 SPEC §5 的狀態圖當成完整清單，所以 REVIEWING/VALIDATING 與各 queued 階段、MERGE_PENDING 不能取消。
   規格寫明圖只是主要路徑，表格是補充；`cancel` 是 §4 的通用指令，§1 要求可停止執行。

## 1. Local Git broker（fake profile 的 merge，SPEC §7、ADR-0008）
- **repo binding**：`engine-admin repo-bind --project-id P` 把 `projects.repo_binding` 設成 `local`。
  Engine 在 `CC_GIT_ROOT`（engine-data volume，`/data/git/<project_id>.git`，uid 10001、0700）第一次使用時建 bare repo，
  `main` 有一個 seed commit：`README.md` 與 `.cc/smoke.json`（`{"required_paths": ["README.md"]}`）。
  Runner、Planka、測試都沒有寫入權；Engine（broker 角色）是唯一寫入者。
- **dev stage**：envelope 的 `allowed_repo = local/<project_id>`、`base_sha = main`（claim 當下，存在 `attempts.base_sha`）、
  `allowed_ref = agent/<task>/<attempt>`。Runner 用 fenced 的 `POST /attempts/{id}/source` 取得 base 的 git bundle，
  在自己的 workspace clone、checkout base，provider 在 workspace 內工作。Provider 成功結束後，runner 以固定身份 commit
  所有變更，產生 `base..HEAD` 的 bundle，finish 帶 `head_sha`、`bundle_b64`、`bundle_sha256`。
- **broker 驗證**（Engine，不執行提交內程式碼）：sha256 相符、大小 ≤ 4 MiB、`git bundle verify`、fetch 到
  `refs/cc/quarantine/<attempt>`；head 等於宣告值、base 是 head 的祖先且 base..head 至少一個 commit；
  拒絕 gitlink（submodule）、symlink、`.gitmodules`、受保護路徑（`.cc/`、`.gitlab-ci.yml`）的變更。
  通過才寫 `refs/heads/agent/<task>/<attempt>`；quarantine ref 一律刪除。
  Git 指令一律 `GIT_CONFIG_NOSYSTEM=1`、`GIT_CONFIG_GLOBAL=/dev/null`、`core.hooksPath=/dev/null`、`protocol.allow=never`。
- **candidate**（ADR-0008）：target = 目前 `main`。base == target 時 candidate = head（fast-forward）；否則以
  `git merge-tree --write-tree` 產生合併 tree 並 `commit-tree`（parents：target、head）。衝突 → attempt 失敗
  `git_conflict`，task NEEDS_ATTENTION 並開 attention（SPEC §5.2：conflict 需獨立修復，不自動重試）。
  candidate 寫在 `refs/cc/candidates/<task>`，task 記錄 `candidate_sha`、`target_sha`、`candidate_tree`、`candidate_head_sha`。
  - 驗證失敗 → `git_rejected`，task NEEDS_ATTENTION（不可安全重試）。dev 成功但沒有任何變更 → `no_changes`，NEEDS_ATTENTION。
- **review / validation**：沒有 candidate 的 task 不會被派給 review/validation（no-repo 專案因此停在 REVIEW_QUEUED，
  與 S1/S2 行為一致）。envelope 帶 `candidate_sha`；runner 以 source bundle 建唯讀 workspace（檔案移除寫入權），
  provider 的 verdict 必須帶它檢查的 `candidate_sha`；runner 回報 workspace 是否未被改動。
  verdict 的 `candidate_sha` ≠ attempt 的 candidate，或 workspace 被改動 → `evidence_missing`，不算通過。
- **merge 核准**：merge approval 的 digest 綁定 candidate_sha、target_sha、candidate_tree 與最近的 review/validation attempt。
  owner 核准時（同一個 DB 交易）：
  1. 專案沒有 repo binding → 409 `no_repository`；task 留在 MERGE_PENDING（DONE 需要真 merge）。
  2. `main` 已不是 target_sha（其他任務先合入）→ 以新的 main 重建 candidate：衝突 → NEEDS_ATTENTION；
     否則 MERGE_PENDING→VALIDATION_QUEUED（SPEC §5 表格既有邊），舊 approval 標 `superseded`，回 409 `target_moved`
     （狀態變更已提交）。舊 candidate 永遠不會被合併。
  3. 以 `git update-ref refs/heads/main <candidate> <target_sha>`（compare-and-swap）合併；回查 `main` 的 SHA 與 tree
     必須等於 candidate_sha / candidate_tree（不以指令成功當作已合併）。
  4. **post-merge smoke**（宣告式，不執行 repo 內程式碼）：`main` 的 tree 含 `.cc/smoke.json` 列出的所有路徑、
     `main` 的 first-parent 歷史包含 target_sha（沒有改寫歷史）、`git fsck --connectivity-only` 通過。
  5. smoke PASS → `merge_result = {repo:"local", merged:true, target_before, merged_sha, tree, smoke:{status:"pass", checks}}`，DONE。
     smoke FAIL → MERGE_PENDING→NEEDS_ATTENTION（既有邊），critical attention `post_merge_smoke_failed`
     （release blocked；不改寫歷史；受控 revert 由人決定，S4 的 G4-010 交付 revert 操作）。
  - 重放保護：若 DB 交易在 ref 更新後失敗，下一次核准看到 `main == candidate_sha` 就只做回查與 smoke，不重做合併。
- **範圍**：這是 SPEC §8 允許的 local bare Git fixture，只讓 fake profile 的 DONE 符合 SPEC §5。
  它不是 GitLab，也不滿足任何 G4 案例（G4-006/008/010 仍屬 S4 sandbox gate）。
- **映像檔**：engine image 安裝 Debian 13 的 `git=1:2.47.3-0+deb13u1`（版本鎖定；套件來源更新時 build 會失敗而不是悄悄升級）。

## 2. 審查與驗證階段的取消（SPEC §1、§4、§5）
新增 5 條轉移（state machine 測試同步更新，屬規格要求，非放寬）：

| 從 | 到 | 理由 |
|---|---|---|
| REVIEWING | CANCEL_REQUESTED | 有 review attempt 在跑：要求 runner 停止，確認 process tree 清空才 CANCELED |
| VALIDATING | CANCEL_REQUESTED | 同上（validation attempt） |
| REVIEW_QUEUED | CANCELED | 沒有執行中的 process，可直接取消 |
| VALIDATION_QUEUED | CANCELED | 同上 |
| MERGE_PENDING | CANCELED | 尚未合併；pending 的 merge approval 標 `canceled`，`main` 不動 |

- CANCEL_REQUESTED 之後沿用 S2 的流程：runner 停止並回報 `tree_clear` → CANCELED；lease 失聯 → NEEDS_ATTENTION 並隔離身份
  （F2-013）。取消不刪任何 attempt、事件、agent/candidate ref（SPEC §5：不得丟失證據、不自動刪已 push 分支）。
- `approvals.decision` 新增 `canceled`、`superseded`（migration 0005）。

## 3. 測試
- 單元：`tests/unit/engine/test_state_machine.py`（允許集合加入上表 5 條）、`tests/unit/engine/test_git_broker.py`（真 git、tmp repo）、
  `tests/unit/runner/test_worker_git.py`、fake provider 的 workspace 變更與 verdict candidate。
- E2E：P3-004 的 DONE 必須是真 merge（以 container 內的 git 回查 `main`、tree、smoke）；P3-006 專案改為 repo-bound；
  F2-005 加入 REVIEWING 的 UI 取消（process tree 清空）、REVIEW_QUEUED 與 MERGE_PENDING 的取消。
