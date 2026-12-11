# ADR-0010 S1 測試接縫（test seams）

狀態：Proposed（契約草稿，需 owner contracts_freeze 核准）｜日期：2026-12-11｜Workstream：W1（契約）+ W8（harness）

S1 測試先於實作撰寫（TDD）。測試只透過下列**外部可觀察介面**驗證，不 import Engine 內部模組（unit test 例外，見 §6）。改這裡的任何介面 = 改契約，需 ADR 更新 + owner 核准；不得為了讓測試變綠而改測試。

## 1. 隔離 stack `ccs1`
| 服務 | 位址 | 說明 |
|---|---|---|
| Planka 2.3.1 | `127.0.0.1:47110` | 同 S0 pinned image；env `CC_PLANKA_URL` |
| Engine API + web | `127.0.0.1:47210` | 同源：`/api/v1/*`（Engine API）、`/`（Command Center web）；env `CC_ENGINE_URL` |
| Engine PostgreSQL | 只在 compose network；測試用唯讀 role `cc_engine_ro` 經 `127.0.0.1:47211` | env `CC_ENGINE_RO_DSN`；測試**只讀**，用來獨立檢查 DB invariant |

`.state/s1.env`（0600）由 `scripts/env-up.sh`（`CC_STAGE=S1`）產生：合成 Planka admin、Command Center 使用者 `cc_operator` / `cc_outsider`（後者無任何 project 權限）、webhook bearer、`CC_ENGINE_RO_DSN`。測試以 `CC_ENV_FILE` 讀取，絕不印出內容。

## 2. 控制腳本（W8 實作；測試以 argv 呼叫，exit code 必須正確）
| 指令 | 行為 |
|---|---|
| `scripts/engine-ctl.sh start\|stop\|status` | 只啟停 Engine API container（不動 Planka、DB）。`status` 輸出 JSON `{"engine":"up\|down"}` |
| `scripts/engine-ctl.sh scheduler-tick --instance X --start-at <unix_ns>` | 在 Engine container 內起**獨立 process** 跑一次 scheduler pass（`python -m cc_engine.scheduler tick`），輸出見 §6 |
| `scripts/engine-admin.sh <sub> ...` | 包裝 `python -m cc_engine.admin`，輸出單行 JSON |
| `scripts/runner-ctl.sh start --agent-id ID --token-file F --scenario S [--barrier F] [--dialect claude\|codex] [--fake-trace F]` / `stop --agent-id ID` / `status --agent-id ID`（JSON `{"runner":"up|down","pid":N}`） | 啟停真的 runner worker process（`python -m cc_runner.worker`），provider 指令為 `tests/fixtures/fake_provider/fake_cli.py` |

`cc_engine.admin` 子命令（JSON 輸出鍵固定）：
- `bind-board --planka-board-id B --list-mapping '{"backlog":L1,"ready":L2,"running":L3,"review":L4,"done":L5}'` → `{"project_id","binding_id"}`
- `register-agent --unix-user U --provider claude|codex --capability dev --project-id P [--project-id P2…] --token-out F` → `{"agent_id"}`（token 寫入 F，0600，不在 stdout）。`--project-id` 必填＝SPEC §4 `Agent.allowed_projects`，預設拒絕：agent 只會被派到允許專案的任務。**2026-12-11 GREEN 階段修訂**：RED 版本沒有這個參數，導致前一個測試留下的 READY 任務被下一個測試的 runner 領走（測試不隔離，也違反 SPEC 的 allowed_projects）；斷言未放寬。
- `grant --username cc_operator --project-id P --role operator` → `{"granted":true}`
- `import-run --run-dir D --project-id P --task-id T` → `{"run_id"}`：先用 evidence verifier 驗 manifest 簽章/hash，失敗則 exit≠0、不匯入（W7 evidence store）

## 3. S1 業務流程假設（Q-S1-01，待 owner 確認）
SPEC §5 圖為 `WAIT_APPROVAL → READY`；C1-001 卻要「核准卡片，拖至 Ready」。S1 採：
1. `POST /projects/{id}/tasks` 建 DRAFT task，Engine 在 `backlog` list 建 projection 卡，`task.planka_card_id` 回填。
2. 命令 `submit`（**契約新增**）：DRAFT → WAIT_APPROVAL，產生 Approval（subject `task:<id>`，digest = task 定義 canonical JSON 的 sha256），`task.approval_id` 回填。
3. `POST /approvals/{id}/decision approve` → task 進 **HOLD**（已核准、未釋出；`release_policy=manual` 為 S1 預設）。
4. 人把卡片拖到 `ready` list → webhook → adapter 回查 Planka → 發 `ready` 命令（HOLD → READY），actor = 拖曳的 Planka user 綁定的使用者。
5. scheduler → LEASED；runner `POST /runner/claim` 取得 lease+envelope，第一個被接受的 `started` event（seq 0）即 ACK → RUNNING；runner finish exit 0 → REVIEW_QUEUED（S1 沒有 reviewer，停在 REVIEW_QUEUED；**絕不 DONE**）。Lease 釋放、`attempt.state=succeeded`。
6. Engine 的投影寫入：卡片移到對應 list（`running`、`review`）。

## 4. Planka webhook 真實格式（2.3.1 實測，fixtures 在 `tests/fixtures/planka_webhooks/captured/`）
- Body：`{event, data:{item, included}, prevData, user}`；header 只有靜態 `Authorization: Bearer`。
- **沒有 delivery ID / event ID**。Inbox 去重鍵定為 `sha256(canonical_json(body))`（同一次 delivery 重送 → 相同 body → 同鍵）；另以 `(item.id, item.updatedAt)` 判斷過時事件。payload 只當提示，一律回查 Planka API。
- Echo 抑制：Engine 用專屬 Planka service user（API key）寫入；`user.id == service_user_id` 的事件只記錄、不產生命令。

## 5. DB invariant 查詢面（W1 擁有，唯讀 role 可 SELECT）
schema `engine`：`tasks(id, project_id, planka_card_id, state, version)`、`attempts(id, task_id, stage_kind, seq, agent_id, lease_epoch, state, started_at, exit_code)`、`leases(id, agent_id, attempt_id, epoch, fencing_token_hash, created_at, expires_at, released_at)`、`outbox(event_id, aggregate_id, aggregate_version, type, created_at)`、`attempt_events(attempt_id, epoch, seq, kind, raw_ref, failure_class, data)`、`inbox(source, dedup_key, received_at)`、`command_results(task_id, idempotency_key, request_digest, response_json)`。Active = `attempts.state in ('leased','running')`、`leases.released_at is null`。

## 6. 測試清單與介面
| Case | 檔案 | 經由 |
|---|---|---|
| C1-001 | `tests/e2e/s1/C1-001.spec.ts` | Planka UI 拖曳 + Command Center task 頁 + API + RO DB |
| C1-002 | `tests/e2e/s1/C1-002.spec.ts` | 重送真實 captured webhook 10 次 + UI 刷新 |
| C1-003 | `tests/terminal/test_c1_003_dual_scheduler.py` | `engine-ctl.sh scheduler-tick` ×2 同時，100 輪；測試以 runner 身份 claim/finish 清場；RO DB |
| C1-004 | `tests/e2e/s1/C1-004.spec.ts` | `engine-ctl.sh stop/start` + Planka UI + web 過期提示 |
| C1-005 | `tests/e2e/s1/C1-005.spec.ts` | Planka UI 拖到 Done |
| C1-006 | `tests/terminal/test_c1_006_runner_events.py` | `runner-ctl.sh` + 真 fake provider process + API/RO DB |
| C1-007 | `tests/terminal/test_c1_007_command_idempotency.py` | `POST /tasks/{id}/commands` + RO DB outbox |
| C1-008 | `tests/e2e/s1/C1-008.spec.ts` | `POST /test-runs` 登記真 S0 run metadata + web evidence 頁；`cc_outsider` 讀不到 |

Scheduler tick 輸出：`{"instance","leased":[{"task_id","attempt_id","agent_id","epoch"}],"error":null}`；`--start-at` 讓兩個 process 在同一時刻進入 claim（barrier）。

Unit tests 只針對純函式：
- `cc_engine.domain.state_machine`：`ALLOWED: frozenset[tuple[str, str]]`、`check(from_state, to_state) -> None`（不合法丟 `InvalidTransition`）。允許集合 = SPEC §5 圖 + 表格補充（HOLD/CANCEL/RECOVERY/NEEDS_ATTENTION/FAILED）+ 本 ADR §3 的 `WAIT_APPROVAL → HOLD`；唯一能進 DONE 的是 `MERGE_PENDING → DONE`。
- `cc_runner.normalize`：`normalize_line(dialect, line, ctx) -> dict`（ctx = attempt_id/epoch/seq/raw_ref/at），輸出必須符合 `runner-event.schema.json`；provider 的 result 行 → `progress`（成功）或 `error`（含 failure_class：認證 → `auth_required`、429 → `provider_429`）；無法解析 → `malformed`；不認得的 type → `unknown`。`finish_event(exit_code, ctx) -> dict` 由 process 結束產生 `finished`（模型文字不能產生 finished）。

## 7. Web（Command Center UI）test id
`data-testid`：`login-form`、`sync-status`（屬性 `data-state="live|stale|offline"`）、`task-state`（屬性 `data-state` = 原始 enum，如 `RUNNING`；可見文字可本地化，如「執行中」）、`task-version`、`attempt-row`（`data-state`）、`lease-state`、`run-row`（含 `data-run-id`、`data-commit-sha`、`data-status`）、`error-banner`。頁面路徑：`/login`、`/projects/{id}/tasks/{taskId}`、`/test-runs/{runId}`。

## 8. RED 的意義
在 Engine/runner/web 尚未實作時，S1 測試必須以「介面不存在/不可連線」**真的失敗**（FAIL，不是 BLOCKED，也不是 skip）；這個 RED run 本身保存為證據。只有缺外部授權（D-0x）的情況才用 BLOCKED。
