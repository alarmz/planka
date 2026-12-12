# ADR-0011 S2 測試接縫（Fleet & recovery）

狀態：Proposed（契約草稿，需 owner contracts_freeze 核准）｜日期：2026-12-12｜Workstream：W1（契約）+ W8（harness）｜前提：ADR-0010

S2 測試先於實作撰寫（TDD）。和 ADR-0010 一樣，測試只透過外部可觀察介面（API、web、控制腳本、唯讀 DB、真 process）驗證。SPEC §8 允許「後續 workstream 提前寫測試與 fixture」，但 **S1 gate 尚未 GO，S2 不宣告任何驗收**。

## 1. Stack
S2 沿用隔離 stack `ccs1`（ADR-0010 §1，同一組 port/env/compose）：`CC_STAGE=S2` 在 `scripts/lib.sh` 對應到 `ccs1`。S2 gate 的累積 regression（B0+C1+F2）在同一 stack 跑；S0 regression 仍在 `ccs0`。

## 2. 注入時鐘（SPEC F2-007/F2-010「經注入時鐘」）
- Engine 所有排程判斷（lease 到期、ACK 逾時、progress inactivity、總 deadline、retry 退避、aging、agent 新鮮度）一律用 SQL 函式 `engine.now()` = `clock_timestamp() + engine.test_clock.offset`。寫入的時間戳也用它，讓比較一致。
- `scripts/engine-admin.sh clock advance --seconds N` / `clock reset` / `clock show` → `{"offset_s":N}`。**只在 Engine 環境變數 `CC_TEST_CLOCK=1` 時可用**（隔離 stack 的 compose 才設），否則 exit 3。正式部署沒有這個變數。
- 時鐘只影響 Engine 端判斷；runner 的心跳間隔、自我 fencing 用真實時間。測試結束一律 `clock reset`。
- 隔離 stack 的心跳間隔 `CC_HEARTBEAT_S=5`（envelope `deadlines.heartbeat_s`；正式預設 15）。測試每次最多推進 20 秒、兩步之間等超過一個心跳，讓活著的 agent 保持新鮮（30 秒視窗），只有受測的計時器會觸發。

## 3. 逐任務執行政策（SPEC §5.1「各 stage 可配置」）
`TaskCreate` 新增選填 `deadlines: {inactivity_s, total_s}`（`inactivity_s` ≥ 10、`total_s` ≥ 20；預設 600/5400）。Envelope `deadlines` 帶出實際值。測試因此能把 inactivity 設得比 lease（60s）短，用時鐘推進只觸發要測的那個計時器。

## 4. Fleet 與 agent 命令
- `GET /agents` → `{"items":[Agent]}`（契約既有 schema）：`state` ∈ online/idle/busy/draining/offline/auth_required/quarantined/disabled，`current_attempt_id`。
- `POST /agents/{id}/commands {command: drain|enable|disable|quarantine, reason}`（既有 schema），需全域角色 `fleet_admin`：`engine-admin.sh grant --username U --role fleet_admin`（不帶 `--project-id`）。
- drain：現有 attempt 繼續跑、可 finish；scheduler 不再派工給 draining/disabled/quarantined/auth_required。enable：回到 idle，可再領。
- Attention（契約既有 schema）：`GET /attentions?state=open` → `{"items":[Attention]}`，`POST /attentions/{id}/ack`（fleet_admin）。`dedup_key` 防重複，固定格式：`agent:<id>:auth_required`、`task:<id>:retry_budget_exhausted`、`attempt:<id>:cancel_unconfirmed`、`attempt:<id>:tree_not_clear`。ack 只代表管理者已看到，不解除隔離。
- `register-agent` 的 `--capability` 可重複（tags）；`engine-admin.sh project-limit --project-id P --max-concurrency N` 設 per-project 併發上限。

## 5. 排程政策（F2-002/F2-003）
- 資格：capability ∈ agent.capabilities、pinned agent 相符、agent 允許該專案、agent state ∈ {idle, online} 且心跳新鮮、`task.not_before` ≤ `engine.now()`、專案 active attempts < `max_concurrency`。
- 順序：有效優先級 `priority - floor(等待秒數 / 300)`（aging：每等 5 分鐘升一級，下限 0）升冪，再依 `ready_at`、`created_at`、`id`。
- 不能派的 READY task 寫入 `Task.wait_reason`（新欄位，string|null）：`capability_unavailable`、`pinned_agent_unavailable`、`project_concurrency_limit`、`retry_backoff`、`no_idle_agent`。UI 以 `data-testid="wait-reason"` 顯示（`data-reason` 為原始值）。
- `assign` 命令（契約既有）：`{command:"assign", agent_id}` 設定 pinned agent；HOLD/READY 可用。

## 6. 取消、停止控制與恢復（F2-005/F2-006/F2-007/F2-013）
- Heartbeat 與 events 回應新增 `control: null | {"action":"stop","reason":"cancel|no_progress|deadline_exceeded"}`。Runner 收到 stop：SIGTERM process group → grace（預設 15s，`CC_RUNNER_GRACE_S` 可調小）→ SIGKILL，再掃 `/proc` 確認該 process group 沒有存活的子孫，然後 finish，帶 `failure_class`（canceled/no_progress/deadline_exceeded）與 `tree_clear: true|false`。
- Engine：CANCEL_REQUESTED + finish(tree_clear=true) → CANCELED、attempt canceled。tree_clear=false → NEEDS_ATTENTION + agent quarantined。
- Runner 自我 fencing：連續 `lease_s` 秒（真實時間）沒有成功心跳就停止 provider。網路恢復後呼叫新端點 **`POST /attempts/{id}/recovery-report {epoch, fencing_token, stopped, tree_clear}`**：只接受該 attempt 最後一個 lease 的 epoch+token（lease 已被回收也可）。
- Lease 到期（sweeper）：attempt → recovery_pending。task：RUNNING/LEASED → RECOVERY_PENDING；**CANCEL_REQUESTED → NEEDS_ATTENTION 且 agent quarantined**（取消結果不明）。
- recovery-report(stopped & tree_clear)：RECOVERY_PENDING → READY（還有 retry budget；fake profile 無 workspace/Git 副作用）否則 NEEDS_ATTENTION；取消中的 attempt → canceled，task 留在 NEEDS_ATTENTION 等人處理，agent 仍 quarantined，直到 fleet_admin `enable`。
- 停止未確認時（attempt recovery_pending 且無 recovery-report），`retry` 命令回 409 `unconfirmed_stop`，scheduler 不派這個 task；對該 agent 的 `enable` 也回 409 `unconfirmed_stop`（不能在舊 process 可能還活著時解除 quarantine）。
- Inactivity：running attempt 的 `progress_at` 早於 `engine.now() - inactivity_s` → 發 stop(no_progress)，agent 狀態不變（卡住 ≠ offline）。停止後依 §7 有限重試。總 deadline 超過 → stop(deadline_exceeded) → NEEDS_ATTENTION（不重試）。

## 7. 失敗重試政策（SPEC §5.2，fake profile）
| failure_class | task | agent | 重試 |
|---|---|---|---|
| provider_429 / transient_network / provider_5xx | READY，`not_before` = now + max(Retry-After, 30/120/300s 第 n 次) × (1 + jitter 0–10%) | 不變 | 受 `retry_budget`（dev attempts 上限，預設 3）；耗盡 → NEEDS_ATTENTION + attention |
| no_progress | READY（立即） | 不變 | 同上 |
| auth_required / permission_denied / quota_exhausted | NEEDS_ATTENTION | auth_required（隔離，不派工），開 attention | 不重試、不自動換帳號 |
| deadline_exceeded / evidence_missing / unknown_side_effect / 其他 | NEEDS_ATTENTION | 不變 | 不重試（同 S1） |
`normalize` 從 429 結果擷取 `retry_after_s` 放進 error event `data`。原 attempts 一律保留（新 attempt seq+1）。

## 8. 網路切斷（F2-006/F2-013）
`runner-ctl.sh start ... --via-proxy` 讓 runner 經過一個專屬 TCP proxy（`tests/fixtures/netproxy/netproxy.py`，真 socket）連 Engine。`runner-ctl.sh partition --agent-id ID` 切斷（既有連線 reset、新連線拒絕），`heal` 恢復。不動 Engine、DB、Planka 或 host 防火牆。

## 8a. DB 查詢面（唯讀，補 ADR-0010 §5）
`tasks.not_before`、`tasks.wait_reason`、`tasks.pinned_agent`、`attempts.finished_at`、`attempts.failure_class`、`leases.created_at`、`outbox.published_at`、`approvals.project_id`、`audit`。Engine 寫入的時間戳都用 `engine.now()`，測試只比較同一種時間來源的欄位。

## 9. 控制面重啟（F2-011）
`engine-ctl.sh kill`（SIGKILL Engine container，含 API、scheduler、sweeper、Planka drain）、`engine-ctl.sh db-restart`（重啟 engine-db）、`engine-ctl.sh planka-pause|planka-unpause`（暫停 Planka container，製造未送出的 outbox）。都只作用於 `ccs1`。

## 10. runner-ctl 擴充
`start` 新增 `--via-proxy`、`--fake-env KEY=VALUE`（可重複，只允許 `CC_FAKE_` 開頭，例如 `CC_FAKE_STEPS`、`CC_FAKE_TICK`、`CC_FAKE_RETRY_AFTER`）、`--grace-s N`。`status` 另回 `"provider_pids":[...]`。Fake provider `rate_limit` 情境的 Retry-After 秒數由 `CC_FAKE_RETRY_AFTER`（預設 30）決定；`auth` 情境若有 `CC_FAKE_CANARY`，會把這個合成憑證印在錯誤訊息裡，用來驗證 runner/Engine 不保存、不顯示憑證。`runner-ctl.sh exec-as --agent-id ID -- CMD` 以該 agent 的 Unix 帳號執行指令（F2-012，帳號存在才可用）。

## 11. Web test id（新增）
`/agents`：`agent-row`（`data-agent-id`、`data-state`、`data-attempt-id`）、`agent-drain`、`agent-enable`、`attention-row`（`data-dedup-key`、`data-state`）、`attention-ack`。任務頁：`task-cancel`、`task-assign-select`（option value = agent id）+ `task-assign`、`wait-reason`、`retry-at`（`data-at` ISO 時間）、`attempt-row`（每個 attempt 一列，含 `data-failure-class`）。

## 12. 帳號隔離（F2-012）與 owner 問題
- 8 個 Unix 帳號、systemd/cgroup、帳號間拒絕存取需要 D-03/D-06 核准與 admin 建帳號，agent 不能自己建帳號或用 sudo。F2-012 在決策未解前 **BLOCKED**；測試已寫好，透過 `runner-ctl.sh exec-as --agent-id ID -- CMD`（S2 實作：以 agent 的 Unix 帳號執行）驗證。
- **Q-S2-01**：在 D-03/D-06 解決前，F2-001～F2-011、F2-013 的 runner 都以執行者帳號跑（每個 runner 獨立 process、HOME、raw dir）。這只證明控制面，不證明帳號隔離；需要 owner 確認可接受，否則這些案例也應標 BLOCKED。
- **Q-S2-02**：§3 逐任務 deadlines、§6 `recovery-report`、§7 重試政策都是契約變更，需 contracts_freeze 核准。
- **Q-S2-03**：取消時的「查 cgroup」：cgroup 需要 systemd unit（D-03），S2 以 process group + `/proc` 掃描確認子孫已停；`setsid` 逃出 process group 的子孫只有 cgroup 才抓得到，列為 F2-012 解鎖後的補強。

## 13. 測試清單
| Case | 檔案 | Mode |
|---|---|---|
| F2-001 | `tests/e2e/s2/F2-001.spec.ts` | ui |
| F2-002 | `tests/e2e/s2/F2-002.spec.ts` | ui |
| F2-003 | `tests/terminal/test_f2_003_priority_fairness.py` | terminal |
| F2-004 | `tests/e2e/s2/F2-004.spec.ts` | ui |
| F2-005 | `tests/e2e/s2/F2-005.spec.ts` | ui |
| F2-006 | `tests/e2e/s2/F2-006.spec.ts` | ui |
| F2-007 | `tests/e2e/s2/F2-007.spec.ts` | ui |
| F2-008 | `tests/e2e/s2/F2-008.spec.ts` | ui |
| F2-009 | `tests/e2e/s2/F2-009.spec.ts` | ui |
| F2-010 | `tests/e2e/s2/F2-010.spec.ts` | ui |
| F2-011 | `tests/e2e/s2/F2-011.spec.ts` | ui |
| F2-012 | `tests/terminal/test_f2_012_account_isolation.py` | terminal |
| F2-013 | `tests/terminal/test_f2_013_unknown_cancel.py` | terminal |

Unit：`cc_engine.scheduler.policy`（`effective_priority(priority, waited_s)`、`backoff_s(n, retry_after_s, jitter)`、`retry_decision(failure_class, attempts_used, budget)`）、`cc_runner.normalize` 的 `retry_after_s`、netproxy 的切斷/恢復。

## 14. RED 的意義
同 ADR-0010 §8：功能尚未實作時，測試必須以介面不存在或行為不符而真的 FAIL；只有缺外部授權（F2-012）才 BLOCKED。

## 15. GREEN 階段修訂（2026-12-12）
- F2-013：RED 版本沒有先授予 operator `fleet_admin`，`enable` 會因權限 403 被拒，測不到「停止未確認時不能解除 quarantine（409 `unconfirmed_stop`）」。已補授權，讓拒絕只可能來自未確認的停止；斷言未放寬。
- §7 重試表補 `lease_lost`：舊 worker 以 recovery-report 確認停止後才重排（SPEC §5.2 tool_hang/no_progress/lease_lost），並加了 unit test。
- `wait_reason` 除了背景每 2 秒計算一次，runner claim 沒領到工作時也立即計算該 agent 的專案。
- `clock reset` 會把在快轉時鐘下寫入的未來時間夾回：`agents.heartbeat_at` 最多到現在，未釋放 lease 的 `expires_at` 最多到「現在 + lease_s」。否則測試結束後，殘留的 agent 會被當成一直在線（C1-003 regression 曾因此失敗）。
- 被 quarantine 或 disable 的 runner 身分仍可存取自己 attempt 的收尾端點（heartbeat、events、finish、recovery-report）；這些端點都有 fence 檢查，所以它們不能被拿來繼續工作。claim 仍拒絕這類身分。Runner 對自己的 attempt 收到 401/403/404/409 時，一律視為 lease 遺失並停止 provider（F2-013）。
