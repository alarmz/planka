# Planka AI Command Center — 軟體開發與驗收規格書

版本：1.0（供開發啟動與審查）｜2026-12-11｜語言：繁體中文  
規範詞：MUST / 必須 = 阻擋合併或發布；SHOULD / 應 = 需記錄偏離理由；MAY / 可 = 選用。  
本規格是目標設計，並非已實作或已驗證的系統。所有指令、路徑、閾值為本專案應建立的介面或初始預設；Phase 0 必須對實際版本、授權、環境確認並提交 ADR。未經核准不得降低驗收門檻。

## 1. 產品目標與範圍

建立以 Planka Community 為人類操作介面、獨立 AI Engine 為確定性控制面的內部軟體開發指揮中心。使用者能在同一畫面掌握全部專案、任務依賴、八個 Agent 狀態、待決策事項、測試影片與交付證據。減少巡視終端機、重複設定 GitLab 權限、追問進度與手動派工。Agent 只執行工作，不得自行宣告驗收通過。

V1 必須交付：原有 Kanban 不退化；規格討論（含圖片、Markdown、持續 session、可選 `/grill-me` skill）；核准後任務拆解；跨專案看板及 DAG；手動與自動派工；雙供應商八個隔離帳號；可暫停新派工、停止執行、恢復安全工作；自動 Review、CI、E2E、證據管理；集中 GitLab 整合；RBAC、審計、備份及復原。

V1 非目標：自製 LLM、取代 GitLab、全面重寫 Planka、模型帳號自動續登入、外部商業 SaaS、無人核准的 production deploy、動態產生任意 root 指令、把八個 Agent 的個人憑證混用。不得修改或關閉現有 Kandev、Paperclip、Archon 或正式 Planka，除非另有明確變更核准。先使用隔離 PoC repo / DB / port / GitLab 專案。

## 2. 核心原則與架構

```mermaid
flowchart TD
  H[Human / browser] --> P[Planka + minimal UI extension]
  H --> U[Command Center UI]
  P --> A[Planka adapter: API + webhook + reconcile]
  U --> E[FastAPI / RBAC / SSE]
  A --> E
  E --> DB[(Engine PostgreSQL)]
  DB --> S[Scheduler / state machine / outbox]
  S --> R[Runner gateway]
  R --> W[8 Linux user workers: Claude / Codex]
  W --> Q[Per-attempt workspace / local commit]
  Q --> G[Git integration service]
  G --> GL[Self-hosted GitLab / CI / MR]
  GL --> E
  S --> V[Independent review and validation]
  V --> T[Isolated real app + Playwright]
  T --> B[Evidence storage + manifest]
  B --> U
```

- Planka 負責卡片內容、原生專案/板/清單與一般協作；Engine 負責任務狀態、依賴、執行、核准、驗收結果與事件。GitLab 是程式碼及 MR/CI 權威來源。三者不得共用資料表或直接改對方 DB。
- API / webhook 不存在或屬付費功能時，使用已授權 API + 定期 reconcile；必要時最小合法前端修改。不可假設 Webhook 有簽章或所有欄位可用，Phase 0 實測後定契約。外部資料及卡片內容均為不可信資料。
- Engine DB 單獨 database/role、Alembic migrations；PostgreSQL 交易、row lock、outbox 實作持久佇列，不先引入 Redis、Kubernetes。UI 不直接查 DB。Scheduler 可水平啟動但 DB 保證互斥；runner 透過受限身份向 gateway 領取指派，不接受任意 shell 指令。
- Agent Engine 掛掉時，Planka 原生看板仍可操作；UI 顯示同步中/資料過期，不得顯示假即時狀態。恢復後補抓事件、對帳及投影。同步不可形成無限 echo。
- 部署：node17 Rocky Linux 9.7 是候選；控制面、Git service、驗證 worker 各自獨立 Unix 身份。Engine UI 同源 reverse proxy，TLS；每個使用者身份透過受支援的 SSO/登入流程或獨立認證 + 綁定 Planka user ID，不得相信瀏覽器傳來的 user ID。若現有 Planka 不能安全 SSO，先用獨立登入。禁止共用瀏覽器管理員 token。
- 前端新模組 React/TS，原生 Planka 以實際版本現有框架為準；DAG React Flow；後端 FastAPI、pytest、ruff、型別檢查；SSE 搭配重連與事件 cursor；E2E Playwright/TS。全部依 lockfile、container digest 或版本清單鎖定；禁止追 latest 自動升級。
- 授權：確認現有版本、Community 授權及內部修改條款；不得使用未授權 Pro/Enterprise 檔案；留存 notices 和修改記錄。Claude/Codex 自動化及公司席位資格需獨立核准。任何條款不明，僅使用假 runner + 測試資料，live gate BLOCKED。

## 3. 使用者、權限與操作介面

角色：Admin（系統配置，不代表有專案授權）、Project Owner（專案策略、核准、release）、Developer（建立規格/任務、提交派工）、Reviewer（審核、拒絕）、Viewer（讀取授權範圍）；Service Identity 僅最小 API scopes，Runner 只能讀寫自己的 attempt。權限可疊加，但禁止同一開發者或 Agent 自審同一變更；權限在 server 逐物件檢查，非只隱藏按鈕。撤權後 SSE 與 artifact access 必須失效。跨專案查詢、搜尋、下載、事件訂閱與計數也須隔離。核准紀錄保存操作者、角色、時間、原因、內容 digest、policy version，核准後內容變更自動失效。

### 3.1 Global View（登入首頁）

- 顯示所有有權專案，篩選專案、優先級、狀態、Agent、owner；有 active tasks、可派工、阻塞、待核准、失敗、驗收失敗、Agent online/idle/busy/offline/auth_required。
- 專案進度 = DONE 的已核准工作項目數 / 當前已核准 scope 非取消工作項目數；零分母顯示 N/A。父任務/里程碑不重複計數。顯示 scope 變更與 last updated；不得使用 Agent 自報百分比冒充進度。
- Critical attention inbox：認證失效、孤兒執行、不確定外部副作用、超過重試、核准、CI/E2E failure；可點擊進卡片、attempt、影片與修復建議。相同 fault key 去重、ack 不等於 resolve。
- 顯示專案的 DAG、blocked-by、critical path（若無工期估計只顯示拓樸關鍵阻塞，不能假算工期）。可由節點點進規格、MR、測試證據。超大圖可收合/分頁且有鍵盤可用的表格替代。

### 3.2 AI Kanban

- 狀態欄建議 Backlog / Ready / In Progress / Review / Testing / Done；Blocked、Needs Approval、Failed 等以狀態標記或附加清單呈現。以 list ID 對應而非英文名稱；原有手動卡片（unmanaged）不受 AI 控制。
- 新增 AI managed task、選 Agent/能力池、優先級、依賴、驗收條件、預算、review policy。拖到 Ready 表示 request_ready，不等於直接派工；服務端檢查規格/依賴/授權。拖到 Done 不得繞過品質門禁；拒絕時恢復投影並解釋原因。刪除有執行中的卡片不能默默取消工作，必須明確決策。
- 卡片 detail：規格 revision、dependencies、assigned worker、elapsed/heartbeat/progress、attempt 歷史、MR/commit、測試統計、可播放影片、trace 下載、截圖、核准與錯誤、重試及取消按鈕。長輸出分頁，不在卡片內塞全部 log。

### 3.3 Agent Center

- 八個帳號：claude-ai01、claude-ai02、claude-mis、claude-alarmchang、codex-ai01、codex-ai02、codex-mis、codex-alarmchang。是候選執行身份，不等於已確認認證或席位授權。
- 各顯示 provider、CLI version、能力 tags、可用專案、online/draining/offline/auth_required/quarantined、current attempt、最近 heartbeat/progress、剩餘預算（若供應商未提供則 unknown，不推測）、最近失敗原因。
- Admin 可 disable、drain（跑完現有不領新工作）、啟用；Owner 可停止自己專案 attempt。停止需顯示 requested / confirmed；不能在收到 ACK 前宣稱已停止。重試需新的 attempt ID，保留原結果。

### 3.4 Specification Studio

- 支援 Markdown、檔案、圖片、連續討論、引用檔案/commit、使用指定 agent 進行互動式需求釐清（唯讀 workspace，禁止程式碼修改、Git side effects）。`/grill-me` 僅在選定 CLI/skill 存在且允許時啟用，否則清楚說明，不假裝成功。
- 草稿版本、差異、需求 ID、驗收條件、非目標、風險、架構決策、任務提案 DAG。核准 revision 後 immutable；任何內容、依賴或 acceptance criteria 變更需新版重新核准；舊 run 留存；不得悄悄套用到進行中任務。
- Agent 提出拆解，系統做 schema 驗證、循環檢測、scope 及權限檢查；人確認後一次性建立任務（可重放但不重複）。未核准禁止派工。附件限制大小、類型、掃描、ACL，禁止將秘密上傳至模型，需可預覽及拒絕外送。

### 3.5 Test & Evidence Center（本產品的核心模組）

- 依 project / stage / requirement / task / commit / run / status 篩選；顯示 test catalog、未覆蓋需求、歷史趨勢、失敗與 flaky、完整測試嘗試（不能只顯示最後一次綠燈）。
- 每個測試頁包含：步驟、預期、實際、環境版本、時間、執行身份、commit SHA、candidate SHA、JUnit/HTML、逐步截圖、影片、trace、browser console / network 摘要、應用/DB/runner 日誌（脫敏）、證據 hash。API/背景任務本身無 UI 時仍需要 API journey + 真實服務狀態，對應 UI 驗收有關聯影片；不得拿空白影片冒充結果。
- 可由 UI 觸發已登錄測試或 suite，僅選受控 test IDs / env / commit，不得輸入任意 shell；排入獨立驗證 worker。支援重跑同 commit、比對不同 commit、下載受權 artifacts、標記已知缺陷；不能手動將失敗改 PASS。錄製操作需保存可執行測試源碼，不能只上傳影片。
- 影片由同源受權串流/Range response 或短時簽名 URL 提供；trace/report 內含不可信 HTML，使用隔離 origin/沙箱或下載；禁止在主站任意執行 report HTML。檔案 hash、大小、格式、權限與 run 狀態驗證。缺少必需證據顯示 EVIDENCE_INCOMPLETE，阻止驗收。

## 4. Domain Model / 契約

所有 ID 為不可猜測 UUID（外部 ID 使用字串）、UTC timestamps、version 樂觀鎖；表須 project_id 並有 FK/unique/index；跨專案依賴 V1 禁止；軟刪除或 tombstone 保留 audit。不得儲存 token 明文。

| Entity | 主要欄位與不變量 |
|---|---|
| Project | id, planka_project_id, repo_binding_id, policy_version, owner, status |
| BoardBinding | project_id, board_id, list_mapping, projection_version；唯一綁定 |
| SpecRevision | spec_id, revision, content_digest, status, approval_id；核准後不可改 |
| Task | id, project_id, planka_card_id, spec_revision_id, requirement_ids, state, priority, version, scope_key, base_ref, pinned_agent, capability, retry_budget, acceptance_policy |
| Dependency | task_id, prerequisite_id；unique pair；無 self / cycle；同 project |
| Agent | id, unix_user, provider, capabilities, allowed_projects, runtime_version, state, heartbeat_at, drain |
| Attempt | id, task_id, stage_kind, seq, agent_id, lease_epoch, state, session_ref, base_sha, head_sha, candidate_sha, started_at, progress_at, exit_code, failure_class, workspace_ref；一 task 一 active stage |
| Lease | agent_id, attempt_id, fencing_token, expires_at；active agent 唯一；epoch 遞增 |
| Approval | id, subject, digest, policy_version, approver, decision, reason, created_at, superseded_at |
| Review | attempt_id, reviewer_identity, candidate_sha, verdict, findings, evidence_refs；作者不可自審 |
| GitOperation | operation_id, repo_id, ref, expected_sha, target_sha, mr_iid, status, idempotency_key |
| TestCase | case_id, requirement_ids, stage, suite, path, tags, owner, revision, required_artifact_profile |
| TestRun | run_id, case/suite, attempt_id, commit_sha, candidate_sha, env_digest, status, retry_index, executor_identity, timestamps, command_ref |
| Evidence | id, run_id, case_id, type, uri, sha256, bytes, retention_until, sensitivity, finalized_at |
| Event/Outbox/Inbox | event_id, aggregate_id, version, type, payload, correlation_id, created_at; inbox unique source/event; outbox durable |
| Audit/Attention | actor, action, object, result, timestamp, correlation_id; attention dedup_key, severity, ack/resolve |

狀態與事件必須經統一 domain transition service（UI/CLI/webhook 不可另寫 bypass）。每個命令驗證角色、project、state、version、idempotency key；409 version conflict、422 invalid transition/cycle、401/403 auth、404 可用於隱藏未授權資源；錯誤 JSON {code,message,correlation_id,details} 不含秘密。重放同 idempotency key + 同 payload 回傳同結果；不同 payload 409。事件 payload 加 schema_version；consumer 忽略未知 optional 欄位，破壞性變更需版本化。

### 4.1 API v1 最低契約（Phase 0 凍結 OpenAPI）

| Method/path | 行為 |
|---|---|
| GET /api/v1/projects, /dashboard | RBAC-filtered summary, cursor pagination, snapshot_version |
| POST /projects/{id}/specs; POST /specs/{id}/revisions | create/draft, immutable approved revisions |
| POST /spec-revisions/{id}/approve; POST /spec-revisions/{id}/materialize | digest-bound approval, atomic DAG create |
| GET/POST /projects/{id}/tasks; GET /tasks/{id} | CRUD read/create；state changes via commands |
| POST /tasks/{id}/commands | ready, hold, assign, cancel, retry, replan；expected_version |
| PUT /tasks/{id}/dependencies | validated atomic set, cycle/ACL protection |
| GET /projects/{id}/graph | nodes/edges/block reasons |
| GET /agents; POST /agents/{id}/commands | drain/enable/disable/quarantine；scoped |
| POST /runner/claim; POST /attempts/{id}/heartbeat | runner identity, epoch, lease, monotonic seq |
| POST /attempts/{id}/events; POST /attempts/{id}/finish | typed events, fence, durable result |
| POST /approvals/{id}/decision | decision/digest/expected_version |
| POST /integrations/planka/webhook; POST /integrations/gitlab/webhook | verify available auth, inbox dedup, re-fetch authoritative state |
| GET /test-cases; GET/POST /test-runs | catalog/run whitelist and history |
| GET /test-runs/{id}/evidence; GET /evidence/{id}/content | ACL, no arbitrary path, hash |
| GET /events?cursor=... | SSE scoped events; cursor expired -> refresh snapshot |
| GET /health/live; GET /health/ready; GET /metrics | no secrets; readiness includes DB/version dependencies; restricted metrics |

以上為 Engine API 不是既有 Planka API。路徑前綴可由 ADR 統一；OpenAPI/JSON Schema 必須版本控制及 contract tests。event envelope: event_id, type, schema_version, project_id, aggregate_id, aggregate_version, correlation_id, occurred_at, payload。至少 task.transitioned, attempt.leased/started/progress/finished, agent.health_changed, spec.approved, review.completed, test.finished, evidence.finalized, attention.raised/resolved。

## 5. 任務狀態機、排程與復原

```mermaid
stateDiagram-v2
  [*] --> DRAFT
  DRAFT --> WAIT_APPROVAL
  WAIT_APPROVAL --> BLOCKED: approved / dependencies pending
  WAIT_APPROVAL --> READY: approved / dependencies satisfied
  BLOCKED --> READY: all prerequisites DONE
  READY --> LEASED: scheduler atomic claim
  LEASED --> RUNNING: valid runner ACK
  RUNNING --> REVIEW_QUEUED: code and local gates pass
  REVIEW_QUEUED --> REVIEWING: distinct reviewer
  REVIEWING --> READY: changes required / budget available
  REVIEWING --> VALIDATION_QUEUED: accepted exact SHA
  VALIDATION_QUEUED --> VALIDATING: independent verifier
  VALIDATING --> READY: fix required / budget available
  VALIDATING --> MERGE_PENDING: all gates and evidence pass
  MERGE_PENDING --> DONE: protected merge + exact candidate final checks
  READY --> HOLD: pause task
  HOLD --> READY: revalidate dependencies and approval
  RUNNING --> CANCEL_REQUESTED
  CANCEL_REQUESTED --> CANCELED: confirmed stopped
  RUNNING --> RECOVERY_PENDING: lease expired or unknown outcome
  RECOVERY_PENDING --> READY: safe recovery confirmed
  RECOVERY_PENDING --> NEEDS_ATTENTION: unsafe or budget exhausted
```

上圖為主要路徑；下列規則是完整行為的補充。所有執行 stage（dev/review/validation）都有獨立 queued/leased/running/terminal attempt 狀態；task state 是彙總，不與 attempt state 混用。不得直接以 CLI exit 0 或模型文字判定完成。取消及 HOLD 不得丟失證據。

| Task state / condition | 必須行為 |
|---|---|
| DRAFT / WAIT_APPROVAL | 不領任務；approval 綁 spec revision + acceptance policy digest |
| BLOCKED | 記錄未完成 prerequisites；只有 DONE 且有效驗收的前置工作可解除；前置取消需 replan/核准 |
| READY | 符合 scope、依賴、policy、agent capability、budget，方可派工 |
| LEASED | 原子 claim；先建 attempt+lease+outbox，收到 ACK 才 RUNNING；未 ACK 超時進 recovery |
| RUNNING / REVIEWING / VALIDATING | 心跳、event、artifact；獨立 stage 佇列；停止/失聯均走復原流程 |
| REVIEW_QUEUED / VALIDATION_QUEUED | 不能因 dev agent 仍忙而死鎖；release 上一 stage lease；下一 stage 另領取 |
| MERGE_PENDING | 確認 approvals、review、test、CI、evidence 對準同一 candidate；target ref 改變則重新產 candidate 並驗證 |
| DONE | protected merge 已確認，合入 commit 綁定通過 candidate；post-merge smoke pass；保留完整歷史 |
| HOLD | 未開始時不派工；對 running 請求停止或 drain，不假裝已停止；解除前重新檢查 |
| CANCEL_REQUESTED / CANCELED | 要求 runner 停止，確認 process tree 無殘留、lease 釋放；不確定則 attention；不自動刪已 push 分支 |
| RECOVERY_PENDING | 檢查 process、workspace、外部 Git side effects、session；不得在舊 worker 可能執行時重派 |
| NEEDS_ATTENTION / FAILED | 權限、auth、不可安全重試、budget 耗盡、最終驗證失敗；顯示明確原因及可選動作，禁止自動循環 |

狀態變更採 DB transaction + optimistic version；同一 task active attempt、同一 agent active lease 以 DB unique/partial index 保護。Scheduler 使用 `SELECT ... FOR UPDATE SKIP LOCKED`（或經驗證等效方案）短交易挑選可用任務與 agent，排序 priority、等待時間（aging 防飢餓）、created_at、id，並受 per-project concurrency、capability、pinned agent、budget、global drain 約束。不得在 DB lock 內呼叫 LLM / 網路。依賴新增與派工需同一一致性邊界（例如 per-project DAG lock 或 serializable+retry），避免同時修改造成 cycle/race。RUNNING task 禁改依賴，改用新 revision/replan；已完成任務不得重寫成未驗收歷史，回歸以新 task 記錄。

### 5.1 Lease / fencing / idempotency

- 預設 heartbeat 15s、lease 60s、ACK timeout 30s、progress inactivity 10min（各 stage 可配置）；heartbeat 不代表有工作進展；以 CLI structured events、tool/test activity、process state 等判斷 progress。長時間編譯與測試需宣告可觀測子階段及 timeout，避免誤殺；總執行上限預設 90min，可經策略調整。
- Runner 每次 claim 獲得單調遞增 epoch/fencing token；事件、完成回報、artifact finalized、Git broker 每個動作均驗 lease 或已批准的服務命令。過期 epoch 不能改新 attempt；執行 worker 定期檢查失聯並停止 process group，最終由 systemd/cgroup 確認。不可只靠 TTL 判定舊 process 已死。
- 外部事件採 at-least-once delivery + idempotent handler，不能宣稱跨系統 exactly-once；Git API 超時、push 結果未知、MR 建立回應遺失一律先查遠端真實狀態，以 ref/sha/marker/op ID 對帳，再決定重放或人工介入。DB crash/重啟保留 outbox、lease epoch、pending ops。
- Cancellation 要 SIGTERM/合理 grace（預設 15s）再 SIGKILL cgroup，檢查子孫程序；無法確認就 quarantine agent，禁止重新派工。舊 attempt workspace 不得與新 attempt 共用可寫區。

### 5.2 故障分類與預設策略

| Failure class | 預設行為 |
|---|---|
| transient_network / provider_429 / provider_5xx | 有限退避（30/120/300s + jitter，尊重 Retry-After），確認無副作用才重試 |
| auth_required / permission_denied / quota_exhausted | 不盲重試；隔離該身份、提示管理者；若 policy 允許且未產生不明副作用才轉其他 agent |
| tool_hang / no_progress / lease_lost | 先停止/隔離舊 process，保存 evidence；確認可重跑或 resume 才重排 |
| unit/integration/E2E/assertion failure | 保留失敗測試和影片；建立 fix attempt，先新增 regression test；預設最多 2 次自動修正，超過需介入 |
| review_changes_requested | 具體 findings + severity + evidence；新 commit 需重新審查及驗證 |
| git_conflict / unknown_side_effect | 先 reconcile；conflict 需獨立修復；unknown 不允許自動 merge / force push |
| evidence_missing / artifact_tampered | 不得進 DONE；重跑相同候選版本重新產生，保留舊 run |
| security_policy / secret_detected | fail closed、隔離證據、通知管理者；禁止自動重跑到外部服務 |

預設每 task dev attempts 上限 3（首次 + 2 fix/retry，若網路 retry 在同 attempt 內也須受總時間與請求預算約束）；review/validation stage 各最多 2 次 infra retry；flaky test 不是通過（見 §9）。預算用盡不無限換帳號。所有策略可由 owner 在有 audit 的配置中收緊或明確核准調整。

## 6. Agent Runner / GitLab / 安全隔離

### 6.1 Runner contract

每個 Linux user 只可存取自己的 HOME、憑證、workspace，0700，umask 077；systemd user service 或 admin 建立的固定 template units、NoNewPrivileges、受限 cgroup CPU/RAM/PIDs、磁碟 quota、網路 allowlist；不得給 engine/root shell、NOPASSWD ALL 或 Docker socket。若需額外隔離，使用 rootless container 或獨立 VM，Phase 0 驗證相容性。共享 cache 只讀或驗簽，禁止跨帳號可寫 Git config/hook。

Runner adapter interface: probe() / start(envelope) / stream_events() / cancel(attempt_id) / recover(session_ref, workspace_ref) / collect_result()。Envelope 包含 task_id, attempt_id, epoch, spec_digest, instructions_ref, allowed_repo/ref, base_sha, stage_kind, capabilities, deadlines, budget；無憑證。Provider event 正規化為 started/session/message/tool_start/tool_end/progress/error/finished，原始 JSONL 經脫敏存檔；未知 event 必須安全保存/分類而非崩潰。CLI 使用 argv 陣列，非 shell 拼接；不將秘密放 command line。Phase 0 實測 `claude --help`, `codex exec --help` 與官方 headless 文件，鎖定實際支援參數，使用受控 tool permission / sandbox（禁止 blanket bypass）。支援 session resume 需以同帳號/工作區/base 確認；不能恢復時新 attempt，標記原因。認證只檢查狀態，絕不 dump token、auth.json、env 全文；不自動繞過互動登入。

Fake provider 不是假的整個系統：使用真 DB、真 scheduler、真 runner process、真 workspace、真瀏覽器、真 Git（本地或 sandbox），只用可控制的 CLI fixture 替代外部 LLM。fixture 包含成功、exit error、hang、auth、rate limit、malformed JSON、child process、重啟、長任務等。Live provider suite 另行使用核准帳號/成本/網路，不能以 fake PASS 替代 live PASS。

### 6.2 Workspace / Git Integration Service

- 每 project/repo + agent 建獨立 clone/cache（不同 Unix user 不共用可寫 `.git`）；每 attempt 使用唯一 worktree/branch（例如 `agent/<task-id>/<attempt-id>`），明確 base commit，工作區由 runner 建立。並行改同檔需 task ownership / contract-first；Git 不等於自動解衝突。
- Git service 是唯一可 push / 建 MR 的寫入 broker；GitLab credentials 按專案存 secrets store，least privilege、輪替與 audit，Agent 不可讀。讀取 private source 由 broker 按核准 SHA 提供或授權只讀 fetch，不能把寫 token 交給 runner。建議 worker 產生 signed/hashed git bundle 或 patch + head SHA，broker 在隔離 clone 驗證 repo、base、branch、大小、祖先、允許路徑，使用安全 Git config（關閉不受信 hooks / filters，禁任意 remote URL / protocol / submodule 取件）；不執行提交內程式碼。
- Push 只允許受控 refs，禁止 force-push、直接 main push、任意 tag；MR 建立以 operation key/marker 去重。TLS 使用核准公司 CA，不關閉驗證。GitLab 對接先確認版本、token scope、branch protection、pipeline/MR API、webhook 驗證與現有 tier；不可假定 merge train 等付費功能可用。
- Reviewer 用不同 identity（預設跨 provider：Claude dev -> Codex review，反之亦然；若無 reviewer 顯示 queued，不能自審）。Review workspace read-only；輸出 schema {candidate_sha, verdict, findings:[severity,path,line,reason,test_gap], evidence_refs}；結論 approve/changes_requested；高風險安全/架構或授權變更強制人類核准。
- 驗證 candidate = 確切待合入內容（包括目標分支當前 SHA），使用 merge result commit 或可驗證等效策略。V1 若 GitLab tier 無 merge-result 支援，使用受控整合分支/merge candidate，合入前確認 target SHA 未變且合入 tree 與已驗證 tree 一致；不一致必重驗。Broker 專用身份負責受控合併，main 保護；不能用 MR API 200 當已合併，須回查 SHA/tree。post-merge smoke 失敗則 release blocked / incident / 受控 revert，不改寫歷史。
- V1 預設人工核准合併，後續經 policy 才啟用低風險自動合併。正式發布另核准；Agent 不可改 protected CI/approval policies、test thresholds 或 evidence verifier（此類變更必由 owner + independent reviewer 特別核准）。

## 7. Repo 結構與平行開工規則

```text
repo/
  AGENTS.md                    # 所有 Agent 共用不可違反規則
  SPEC.md                      # 本規格（變更走 ADR + owner）
  acceptance-cases.json        # seed 驗收案例，可擴充不可降級
  docs/adr/                    # 架構、版本、授權、隔離、Git 策略
  contracts/                   # OpenAPI / JSON Schemas / event fixtures
  planka/                      # pinned upstream 或最小 patch（Phase 0 決定）
  engine/                      # domain, api, db, scheduler, adapters, evidence
  runner/                      # provider adapters, runtime, systemd templates
  web/                         # dashboard, graph, studio, evidence UI
  git-broker/                  # read/write separation, candidate verification
  deploy/                      # Compose/systemd, TLS, migrations, fixtures
  tests/unit/  tests/integration/  tests/contract/
  tests/e2e/                   # Playwright, fixtures, journey IDs
  tests/fault/ tests/security/ tests/perf/ tests/live/
  scripts/                     # reproducible check/test/evidence/doctor
  .gitlab-ci.yml               # protected gates
  Makefile                     # standardized test entrypoints
```

八個 Agent 是執行槽位，不是八個永久角色；以下是開發本產品第一輪的建議 ownership。任何角色變更需記錄。Bootstrap 期間用人類/既有 CLI 啟動，不依賴尚未存在的自研 Engine 管理自己；先建立一個隔離 Git repo、受控 worktree 與 CI。Owner 或 designated integrator 對 main 唯一合併責任。沒有 repo/access 時先做 Phase 0 可離線部分，明確 BLOCKED，不能假裝已部署。

| Workstream | 初始 Agent | Ownership / output | 依賴 | 獨立審查候選 |
|---|---|---|---|---|
| W1 架構、契約、DB、整合 | claude-ai01 | contracts/, engine/domain/db, ADR | P0 baseline | codex-ai01 |
| W2 Scheduler | codex-ai01 | engine/scheduler, lease/state/fault tests | W1 frozen contracts | claude-ai02 |
| W3 Claude/Codex Runner | claude-ai02 | runner/, process isolation, adapters | W1 runner contract | codex-ai02 |
| W4 Planka adapter | codex-ai02 | engine/adapters/planka, planka patches | W1, pinned upstream | claude-mis |
| W5 Global View / Kanban / DAG | claude-mis | web/dashboard, graph, task pages | W1 API fixtures | codex-mis |
| W6 GitLab / Review | codex-mis | git-broker/, review policy | W1/W3 envelopes | claude-alarmchang |
| W7 Spec Studio / Evidence Center | claude-alarmchang | web/studio, web/evidence, engine/evidence/specs | W1 contracts, W5 UI shell | codex-alarmchang |
| W8 QA / CI / deploy | codex-alarmchang | tests/e2e, tests/fault/security/perf/live, deploy, CI | P0 baseline, W1 test contracts | claude-ai01 |

每人各自 branch/worktree；共享檔案（contracts、root lockfile、migrations、CI、web shell）只有指定 owner 寫入，其他人提變更 request/ADR。Alembic revision 由 W1 整合，不接受多 head 未處理。W8 提供跨模組驗收測試與基礎設施，但每個功能作者仍必須提交本功能的 unit/contract/integration/E2E；W8 不代替各自的 TDD。W8 自己的測試/CI 變更需另一 reviewer，不得自己核准。Reviewer 僅在非自身 workstream、非該變更作者、且專案授權符合時使用。合併前 rebase/整合 candidate 後重新測試。任何檔案 ownership overlap 先同步，禁止以大規模重寫解決 merge conflict。

### 7.1 依賴與可平行批次

```mermaid
flowchart LR
  P0[Phase 0: baseline + license + contracts] --> W1[W1: core contracts & fixtures]
  P0 --> W8[W8: QA harness / CI]
  W1 --> W2[W2 Scheduler]
  W1 --> W3[W3 Runner]
  W1 --> W4[W4 Planka adapter]
  W1 --> W5[W5 UI with fixtures]
  W1 --> W6[W6 Git broker with fake runner]
  W1 --> W7[W7 Studio / Evidence]
  W8 --> G[Integration gate]
  W2 --> G
  W3 --> G
  W4 --> G
  W5 --> G
  W6 --> G
  W7 --> G
  G --> L[Live 8-agent / GitLab / fault gates]
  L --> R[Release acceptance]
```

W2–W7 可基於 frozen contracts + fixture 同時開工；UI 可以先對 mock contract 開發，但 Stage gate 必須使用真服務，不能停在 mock UI。W7 的 UI shell 用約定的 extension route，W6 live Git 驗證等 W3 bundle contract，W5/W7 共用 component 由 UI shell owner 維護。每個 workstream 小批 MR（建議單一 capability / 可獨立測試），feature flag 預設關閉未完成路徑。不得以所有人都忙為目標，依賴優先、先跑通 1 Claude + 1 Codex，再放大。

## 8. Stage 交付計畫與階段門禁

Stage 是可驗證的整合增量，不是全部 workstream 的瀑布式串行。後續 workstream 可提前寫測試與 fixture，但不能跳過前一 gate 宣告驗收。每個 stage 需建立 `docs/acceptance/STAGE-n.md`（scope / candidate SHA / test IDs / report & evidence links / failure & remediation / reviewer / GO、NO-GO 或 BLOCKED）。每個 stage 都要在實際啟動的應用中執行該階段 E2E 和全部已完成核心 smoke；最早階段尚無新增 UI 時，用已啟動的 Planka 原生 UI + CLI/API journey 證明行為，錄真實 UI 及實際 terminal 操作（CI 非 UI 保留 asciinema/等效終端錄製、命令輸出及 logs），不得虛構未完成畫面。完整 E2E regression 於 stage gate 強制重跑。

| Stage | 工作範圍 / 可平行 workstream | GO 所需實證 | 驗收案例前綴 |
|---|---|---|---|
| S0 Baseline | W1 + W8；盤點 Planka/GitLab/CLI、授權、隔離測試環境、fixture/CI | pinned baseline 啟動；真 Planka 登入/建卡/拖卡/附件/重啟保存；Playwright 綠/紅證據均可查；備份恢復 smoke；契約及 ownership 凍結 | B0 |
| S1 Core vertical slice | W1/W2/W3/W4/W5/W8；一張卡到一 fake runner，基本狀態與證據 | 真 Planka→Engine→DB→runner→UI；重複事件與雙 scheduler 無重派；最小 test run 結果可查；W2/W3/W4 unit/contract pass | C1 |
| S2 Fleet & recovery | W2/W3/W5/W8；8 fake process、不同帳號、drain/cancel/fault | 八個同時各領唯一任務；kill/restart/partition/auth/fencing；確認無殘留 process 和重複 side effect；UI 顯示正確狀態 | F2 |
| S3 Planning & overview | W4/W5/W7/W8；Global View、DAG、spec/approval、附件及 RBAC | 實際 UI 討論 fixture、核准、拆任務、DAG 阻塞/解除；未核准不能執行；跨專案隔離、SSE 恢復、native regressions | P3 |
| S4 GitLab/review/CI | W6/W2/W3/W8；broker、sandbox GitLab、獨立 review、candidate pipeline | 實際 sandbox MR、review fail→fix→pass、CI fail→修正；重複/遺失 webhook；target race；保護 main；provider fixture 生成有效 Git 變更 | G4 |
| S5 Evidence & feedback | W7/W8/W5/W6；完整 Test Center、回放、證據追溯、CI 門禁 | test code 登錄與重跑、成功/失敗影片可播放、trace/截圖可下載、hash/ACL、缺證據阻擋 Done、失敗回饋 loop、flaky 阻擋 | E5 |
| S6 Live qualification | W3/W6/W8 + Owner；先兩個實帳號後八個、真 GitLab、效能/安全/DR | approved live CLI credentials 各自驗證，八個實際並行工作與跨 provider review；真 app E2E；24h soak、重啟、備份恢復、負載及安全 | L6 |
| S7 Release UAT | 全 workstream + Owner；sandbox 專案走完整開發流程、操作手冊與 rollback | 兩個獨立真實/脫敏專案或核准 sample；規格→任務→派工→Review→驗證→MR→Done→追溯影片；全套 regression pass、無 blocker、owner release approval | R7 |

S1/S2 的 fake provider 驗收只證明控制面，不證明 live LLM 能跑；S4 的 local bare Git fixture 不得替代 sandbox GitLab gate；S6/S7 若受帳號授權、網路、真實環境限制，標記 BLOCKED，不得用跳過或 fake pass 取代。每個 stage 的驗收腳本要保留，後續階段納入 regression，不因功能演進刪除既有歷史驗收證據。S0 任何不可決定事項記 ADR 與可行替代方案，不在未核准基礎上改正式系統。

## 9. TDD、測試分層與每功能 Definition of Done（硬門禁）

### 9.1 每個工作項目固定循環

1. 讀取核准的 requirement ID、test case IDs、依賴、scope、policy；撰寫 Given/When/Then，包含正常、錯誤、權限、邊界、併發及復原（適用時）。先增加測試與 fixture，提交 test-only RED SHA 或可重現 diff；在 baseline 執行證明預期斷言失敗，而非依賴缺失/測試語法錯誤；記錄 RED run ID、exit code、失敗訊息。
2. 最小實作使測試通過（GREEN）；編譯、lint、type check、unit、contract、integration、security；修正後完整重跑 affected suites，不允許忽略 exit code。Refactor 後再跑測試，維持原斷言與 case ID。純文件變更可走相應 docs lint / links + affected smoke，若無可觀測功能行為則明確 N/A 及 reviewer 理由，不能把功能變更包裝成文件變更。
3. 建立隔離實際 app stack（Planka、Engine、PostgreSQL、scheduler、runner、broker、artifact store、reverse proxy，依 stage 啟用已完成模組）。跑 migration/seed/readiness，啟動瀏覽器，執行各功能 E2E：實際 UI 動作、API、非 UI journey、驗證 persistent DB/remote Git side effect。測試服務不得依賴正式 DB/真實使用者資料；只有核准 live profile 可聯外。
4. 收集成功及失敗證據。UI E2E 每次全程錄影、每個驗收 checkpoint 截圖、每次 trace、HTML/JUnit/JSON、app/runner logs。非 UI E2E 保留 terminal recording/structured command logs、HTTP/DB assertion 結果；若透過 UI 觀察則保留對應瀏覽器影片。Red/green/修正後每次 run ID 不可覆寫。
5. 獨立 reviewer 檢查實作及測試品質、紅燈是否合理、是否有漏測與過寬斷言；由受保護 CI / verifier 用乾淨 checkout 及 exact candidate 重新執行。若 review/test/evidence failure，建立可追溯 bug/fix attempt，先加 regression test，再最小修正。變更涉及 contracts 或他人 ownership 需 ADR，不可偷改。
6. 合併前 machine gate 驗證 stage requirements 全部 PASS、coverage、review、CI、candidate SHA/tree、證據完整、授權；核准後才 merge；post-merge smoke；最終驗收後才 Done。任何 gate 未執行、skipped、timed out、infra error、flaky 或 evidence missing 都不是 PASS。

### 9.2 測試層級與最低要求

| 層級 | 技術 / 範圍 | 每功能要求 |
|---|---|---|
| Build / static | upstream scripts、tsc、lint、ruff、type checks、dependency/secret scan | 新增與受影響程式全部通過；不改弱 baseline 配置；漏洞需依安全政策處理 |
| Unit | pytest、Vitest、原生 upstream framework | domain state、scheduler policy、parser、UI component；正常/負向/邊界；可用固定時鐘與 deterministic fixtures |
| Contract | OpenAPI schema、JSON Schema、provider event fixtures | consumer/provider 各驗證；版本相容；unknown fields、錯誤格式、RBAC、event replay |
| Integration | 真 PostgreSQL、實際 process/worktree、本地真 Git、Planka API | migration、交易回滾、concurrency、lease、RBAC、webhook、reconcile；核心交易不能用 SQLite 取代 |
| E2E | Playwright + 真 app + seeded users / fake CLI fixture；sandbox/live profile | 每個有 UI 的功能至少 happy path + relevant negative path；背景功能 API/CLI E2E 並經真 DB/runner，能在 UI 觀察者需有 UI case；跨服務旅程與全 regression |
| Fault/security | process kill、network proxy/deny、DB restart、event duplicate、RBAC/secret/IDOR | 重要狀態與外部副作用均需故障注入，驗證安全停止、無重派、無越權、無 secret |
| Performance/soak | deterministic fixture load、browser traces、metrics、live smoke | S2 初步容量；S6 正式基準；明確環境與樣本，記錄 p50/p95/p99、錯誤與 queue |

門檻（初始預設）：新增/修改可執行 domain/backend/frontend 業務程式 line coverage >= 90%、branch >= 80%；Engine/runner 關鍵模組整體 line >= 85%、branch >= 75%；critical state transitions、權限及副作用的不變量 case coverage 100%（不是聲稱 100% 原始碼 coverage）。原有 Planka coverage 不得降低；由 Phase 0 記錄 baseline 和 diff coverage 工具。coverage exclusion 只限生成程式碼/明確不適用項，需 reviewer 記錄；不能在測試失敗後修改門檻來通過。每個核准 requirement ID 對應至少一條可執行 acceptance case；每條 case 至少一個有效 assertion，新增功能要求 traceability 100%。測試被刪或 quarantine 仍列為未滿足；必需 case 不得 skip / xfail；環境不具備標 BLOCKED。無未解決 Critical/High 安全漏洞、P0/P1 功能缺陷；P2/P3 僅非必需範圍、owner 明確接受且有追蹤，不能豁免必需 gate。

### 9.3 Playwright E2E 錄製與自動化（強制）

操作錄製是產生測試的手段，不是驗收本身。每個 UI 功能先用 `npx playwright codegen <isolated-base-url>` 操作一次（或以等效手寫測試重建同一流程；兩者皆需實際操作與影片，重要業務流程建議 codegen 起步），將產生的 script 納入 `tests/e2e/<module>/<CASE-ID>.spec.ts`。整理成可獨立重跑、資料可重置、含正向/負向 assertion 的可維護測試。使用 getByRole / getByLabel / stable data-testid；禁止座標點擊、脆弱 XPath、固定 sleep、依賴先前 test 成功、忽略錯誤的 try/catch；web-first assertions 及 bounded polling。測試 ID 用 title 或 annotation 關聯 catalog；browser locale zh-TW、timezone Asia/Taipei、desktop 1440x900（另有 1280x720、小螢幕 smoke），時間依需求固定/注入，測試帳號資料合成，worker 獨立 schema/project/namespace，parallel tests 不共用可變資料。真實服務使用 Playwright webServer 或 CI Compose profile；健康檢查及版本匹配，不使用殘留 server；禁止 route.fulfill 模擬本產品 API 來通過 acceptance（unit/contract 可用）。

建議建立下列配置（是待實作範例，不是已執行的程式）：

```ts
import { defineConfig, devices } from '@playwright/test';
export default defineConfig({
  testDir: './tests/e2e',
  outputDir: process.env.E2E_OUTPUT_DIR ?? 'artifacts/e2e/test-results',
  forbidOnly: !!process.env.CI,
  retries: 0, // gating run: 不掩蓋 flaky；診斷重跑另建 run ID
  workers: process.env.CI ? 4 : 2, // 以隔離 fixture / 負載校準
  timeout: 60_000,
  expect: { timeout: 10_000 },
  reporter: [
    ['list'],
    ['html', { outputFolder: 'artifacts/e2e/html', open: 'never' }],
    ['junit', { outputFile: 'artifacts/e2e/junit.xml' }],
    ['json', { outputFile: 'artifacts/e2e/results.json' }],
  ],
  use: {
    baseURL: process.env.E2E_BASE_URL,
    locale: 'zh-TW', timezoneId: 'Asia/Taipei',
    screenshot: 'on', video: 'on', trace: 'on',
    viewport: { width: 1440, height: 900 },
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'], viewport: { width: 1440, height: 900 } } }],
});
```

`video: 'on'` 保留成功/失敗，不使用僅保留失敗的設定；`trace: 'on'` 保留所有 run；`screenshot: 'on'` 為結束截圖，各 checkpoint 另 `testInfo.attach` 截圖；context 正常關閉後才能取得完整影片。早期 crash 可能缺影片，仍需上傳可取得的證據、標 EVIDENCE_INCOMPLETE，重新執行不得將原失敗改成通過。每個 test 的 browser console error/unhandled pageerror 收集，除明確預期負向錯誤外需 fail。E2E 的 API 驗證要從 UI 操作獨立檢查 server 資料與外部副作用，避免畫面顯示成功而 DB/CI 未成功。

例：C1-001（實際 route/testid 在 Phase 0/1 契約確定後實作；示意非現有 API）：

```ts
test('C1-001 | 已核准卡片派工並顯示可驗證的結果', async ({ page, request }, info) => {
  // fixture 已建立 authorized login、隔離 project、fake runner（真 process）
  await page.goto('/command-center');
  await page.getByRole('link', { name: '測試專案' }).click();
  await page.getByTestId('task-c1-001').getByRole('button', { name: '準備派工' }).click();
  await expect(page.getByTestId('task-state')).toHaveText('執行中'); // fixture 在收到 release 指令前保持 RUNNING
  await info.attach('running', { body: await page.screenshot(), contentType: 'image/png' });
  // 受控 fixture release 後，等待 dev stage 完成，尚未 review/merge 不可 DONE
  // 使用 fixture harness release（不可在 production 暴露測試控制 API）
  // 查詢獨立 API/DB assertion，驗證唯一 attempt、對應 agent、lease 釋放
  // 最後 expect 真實後續狀態並 attach screenshot；不以文字「成功」替代 assertion
});
```

此片段刻意省略尚未建立的 fixture/API，不能直接納入 passing suite；W8 必須將註解實作為真實 assertion（不得保留 TODO/空測試）。每個 case 需測試前置條件、操作、預期、持久化驗證、必要故障/權限行為，終止後清理/保留 evidence。發現 defect 時，先保存 failing run、增加對應 regression assertion、修正、在同配置重跑並保存新 run，不能只手動確認。

### 9.4 CI pipeline 與可重現指令

提供 Makefile / scripts 入口（W8 實作，名字為必須支援的介面）：`make doctor`, `make bootstrap`, `make build`, `make lint`, `make test-unit`, `make test-contract`, `make test-integration`, `make env-up`, `make seed`, `make test-e2e`, `make test-fault`, `make test-security`, `make test-perf`, `make test-live`, `make evidence-verify`, `make env-down`, `make gate STAGE=S1`, `make regression`。全部 exit nonzero on failure，`env-down` 不刪證據；支援 `CASE=...`, `RUN_ID=...`, `CANDIDATE_SHA=...`, `PROFILE=fake|sandbox|live`，CI shell 使用 pipefail，輸出 machine-readable summary。developer 可一條 `make gate STAGE=...` 在隔離環境重現同 gate；正式 DB 預設拒絕連線（allowlist + env marker）。

GitLab CI 建議 jobs：preflight→build/static/security→unit/contract（parallel）→integration→deploy ephemeral candidate→E2E shards+fault/security→evidence finalize/verify→protected quality gate→merge authorization→post-merge smoke。S6 live/perf/soak 需受保護 runner/核准憑證，分開 pipeline，不讓 untrusted branch 取得 production credentials。所有 jobs `artifacts: when: always`；evidence collector 也要在上游失敗時執行，不能 `allow_failure` 當成功；最終 verifier 以 case catalog / expected suites 檢查缺件、exit status、skip、sha、signature、revision。CI 必須保存失敗結果，即使後續取消；對不可取得的檔案標 incomplete。Artifact upload job 成功不等於測試成功。GitLab 所需功能依實際版本/tier 驗證；無法使用 merge checks 時以 broker protected merge gate 補足，不可取消 gate。

- MR：每次 push 執行受影響 unit/contract/integration + mapped E2E + 全核心 smoke；合入前 exact candidate 跑所有已交付 stage regression（含 browser / fault / security）；每 Stage 完成跑全 suite；nightly 跑全套及 supported cross-browser（Firefox；WebKit 若有明確需求及環境）。最終 S7 Chromium + Firefox 核心 journey 必須 PASS。不能只跑新增測試或只跑 smoke 就合併。
- Flaky：gating retries=0；失敗後可診斷重跑（new run ID，不覆蓋），若同 candidate/env 先 FAIL 後 PASS，標 FLAKY，找原因後修正、至少 3 次連續全新乾淨環境 pass（且原 failing evidence 留存）才解除；不能把重跑成功當初次通過。網路或測試基礎設施明確故障則 INFRA_ERROR，修復後獨立重跑，保留原因及所有證據。
- 每次修改後測試候選 SHA 重新產生，舊 SHA 的 PASS 不可沿用；若只改 docs，也需 affected checks；exact target/candidate race 依 §6。protected gate code/test config changes 由 owner/independent reviewer 核准。

## 10. Evidence 生命週期與驗收管理

證據不是文字摘要，而是獨立驗證者執行出的不可任意改寫資料。Storage V1 可使用受控 filesystem + PostgreSQL metadata（未來 S3-compatible），驗證 worker 寫 staging，collector 驗 hash/大小/schema/ACL 後原子 finalize；完成後 immutable（至少 append-only ACL + 獨立 verifier 簽章/受保護 manifest）；Agent 無寫入正式 PASS records 的權限。不得把有疑慮的工作目錄檔案直接作為可信報告。CI artifacts 與 evidence store 分離但對應 run ID，下載前 auth；檔案名固定正規化，拒絕 `../`、symlink、任意 URL、HTML/script injection。需要審查 trace 中的 request/DOM、console、video、環境輸出是否含秘密；測試專用帳號與合成資料、禁止錄製真登入/token；live auth 使用不錄製的 preflight，後續功能操作仍錄影。若檢測敏感證據則 quarantine、限制存取、不得外送；重做乾淨錄製，不默默刪除 audit。

```text
artifacts/<project-id>/<stage>/<candidate-sha>/<run-id>/
  manifest.json              # schema version、SHA、env、tests、hashes、verifier
  red/                       # test-only baseline expected failures / logs
  build/                     # versions, build, lint, type, scan
  unit/ integration/ contract/ # JUnit/coverage/logs
  e2e/<case-id>/<attempt>/
    video.webm  trace.zip  final.png  steps/*.png
    result.json  console.jsonl  network-summary.jsonl
  terminal/<case-id>/         # non-UI command record / assertion JSON
  html/  junit.xml  results.json
  app-logs/  runner-logs/  git-ci/  review.json  gate.json
```

Manifest 最低 schema（JSON，所有 ID 真值；下面只是格式）：run_id, project_id, task_id (nullable for stage suite), stage, profile, spec_digest, commit_sha, candidate_sha, target_sha, env_digest, started_at, finished_at, runner_identity, verifier_identity, command_ref, expected_case_ids, results[{case_id, revision, status, attempt, duration_ms, assertions_count, evidence_ids}], artifacts[{id, type, case_id, relpath, bytes, sha256, sensitivity}], verdict, signature_ref。要求 UI case 每次 `video`, `trace`, `final_screenshot`, `checkpoint_screenshot`, `assertion_result`；API/terminal case `command_log`, `assertion_result`, `service_log`，若 catalog 標 `terminal_recording` 亦必需。所有 run 都有 report / build metadata / env digest；驗證器檢查 JUnit/JSON 與 exit code 一致、case ID coverage、非空影片/trace/截圖、可解碼格式（至少抽檢播放，全 suite 可 probe metadata）、hash 與關聯一致。不得靠空檔或一張靜態圖片替代錄影。

保留預設（由公司 data policy 核准）：一般 passing run 30 天、failed/flaky 90 天、Stage / release gate evidence 365 天，核准/audit/manifest/summary 365 天以上依公司政策；release/legal hold 不得自動刪除。清理需 audit、狀態顯示 expired，不將歷史 PASS 變造成新的 PASS；仍在待核准候選的證據不得清除。設定每 project quota、告警 80%、95% 停止新非必要錄製並阻擋相應 gate，不能在容量不足時關閉證據錄製來通過。估算容量公式：平均影片 MiB × UI cases × daily runs × retention + trace/screenshots/logs + 30% headroom；Phase 0/S2 實測估算，禁止無依據保證容量。

Test Center 界面需可展示未覆蓋需求、RED→GREEN→fix runs、每個 Stage 的 GO/NO-GO/BLOCKED、完整歷史、影片逐步定位、artifact access audit。catalog 在 Git 版控；DB 存其 revision，case ID 永不重用。新增/修改需求同步 catalog；UI 只能提交測試提案或觸發既有測試，不能修改 mandatory status。外部產品（未來由本平台管理的各 repo）應採同樣 evidence manifest/CI contract，支援 per-project test command allowlist；不能強迫所有非 Web 專案使用 browser E2E，CLI/desktop/HPC 可透過對應 driver 產生機器斷言與可重播腳本，若有 GUI 則需實際錄影。

## 11. 非功能需求、運維、資安與災難復原

初始容量假設：8 workers、20 同時 UI sessions、30 projects、10,000 tasks、100,000 events；是目標測試資料，不是目前實測容量。S0 記錄 CPU/RAM/storage/OS/network，S6 在代表性環境以固定 seed 和 30min steady load 測量（至少 1,000 API requests；24h soak 另測）。預設 p95 dashboard API <= 500ms、普通查詢 <= 300ms（不含模型/GitLab 外部延遲）、UI 可操作 <= 2s（首次載入 <= 3s，記錄瀏覽器/網路）、state event 投影 p95 <= 3s（正常可用網路）、eligible task 在有空閒 worker 時 p95 <= 5s claim（不含 provider startup）、heartbeat lost <= 90s 可見、錯誤率 < 1%（預期 negative 4xx 除外），零重複 active lease、零跨專案資料洩漏、零遺失已確認 task transition。真 provider latency/rate-limit 另報，不能算入控制面成功率而隱藏。門檻需 Phase 0/2 校準但不得未經 owner 審核放寬。

- Metrics：queued/ready/blocked/running counts、queue wait、lease expirations、retry reasons、agent heartbeat lag、provider auth/error（不含 token）、Git reconciliation pending、CI/evidence completeness、SSE lag、DB pool、disk quota；Prometheus/Grafana 或等效，健康檢查不能只有 HTTP 200。結構化 logs 使用 correlation_id/task/attempt/run，禁止完整 prompt/secret，預設保留 30 天依政策。
- 告警：失去 heartbeat、queue oldest > 10min 且有 eligible idle worker、重試耗盡、unknown Git side effect、DB unavailable、artifact disk >= 80%、缺證據、cross-project access attempt；去重、退避、升級及解決事件；UI attention inbox 為 V1 必需，email/webhook 通知可選且受公司核准。
- 安全：TLS、CSRF、CORS same-origin、CSP、cookie HttpOnly/Secure/SameSite、session revocation、API rate limit、input/schema validation、parameterized SQL、file type/size cap、SSRF/IDOR/XSS/path traversal/zip bomb 防護、webhook auth（支援機制依版本）/replay、audit。Git repo/卡片/模型輸出/trace 都不可信，prompt injection 不可觸發額外權限、外送、執行或憑證讀取；強制 allowlist / sandbox / per-operation authorization，而非依賴 prompt。E2E 測試 fixture 內加入惡意卡片/附件/跨專案 ID。私密檔案不得送外部模型，資料分級與外送 policy 由公司核准。
- 備份：Planka DB、附件、Engine DB、artifact metadata/store、加密配置/secrets references 分開，定期一致性 snapshot；RPO <= 24h、RTO <= 2h（初始目標），S0 smoke restore、S6 完整演練。恢復到新環境不得自動派工，先 quarantine/reconcile 遠端 Git 和舊 process；驗證歷史、hash、ACL、待辦後 owner release。備份加密及存取控制；不在備份文件記錄 token。
- 升級：pinned upstream、migration forward/backward compatibility、測試環境先驗證、backup/restore + rollback runbook；Engine unavailable 時 Planka 獨立。正式 deployment 需維護窗口核准；不允許 CI 自動部署正式環境。保留上一版 images/config；若 DB 不可逆 migration，以備份還原與資料 reconcile 走核准流程。
- 可觀測性驗收：24h soak 無 lease orphan、無無界 log/DB 增長、無記憶體持續成長超過經批准的預算；執行 restart、DB interruption、runner kill、network loss、storage full、GitLab timeout 及 auth expiration；每個 fault 要有預期告警、可見狀態、復原證據。

## 12. 驗收追溯、門禁演算法與交付物

`acceptance-cases.json` 是起始機器可讀 catalog；`ACCEPTANCE.md` 是同源人類版。其 case IDs 即 seed acceptance requirements 的唯一追溯標識；每項都有 requirement_id（FR/NFR）、stage、owner、前置條件、操作、預期結果、profile、證據類型。新增功能須分配穩定 requirement_id 與 case ID，映射到實作及測試路徑，禁止重新使用 ID。最初 catalog 未提供實際 test path（因尚未開發），W8 建立 registry `{case_id, requirement_id, executable_path, title/annotation, required, profile, revision}`，在 S0 起依 stage 強制所有該 gate 的必需 case 已登錄且可執行；尚未到達 stage 的 case 顯示 PLANNED，不能冒充已測。catalog 原始 ID/門檻由 protected review 管理。

Machine gate 輸入 = stage + candidate_sha + approved_spec_digest + expected_catalog_revision + policy + CI attestation。取當前及所有先前 stage 的必需 cases，依 profile 選正確的隔離/沙盒/live runs（live 不接受 fake），檢查同 candidate SHA/env policy、test code revision、未 skip/flake、所有 expected artifacts、coverage、review independence、security findings、approval validity、target ref/tree、post-merge smoke（合併前不要求已合併）。輸出 JSON `{stage, candidate_sha, verdict: GO|NO-GO|BLOCKED, checks, missing_case_ids, failed_case_ids, evidence_errors, review_id, generated_at}`。執行 gate 自身也需 unit/integration/E2E（正向、缺 case、錯 SHA、hash mismatch、假 manifest、權限、自審、flaky）。FAIL 優先 NO-GO；未執行或前置不可用 BLOCKED；只有全部必需 checks true 才 GO。Done gate 在合併後檢查 merge confirmation + smoke + exact tree。任何 UI 不能直接 override gate。

每 MR 必須交付：需求 ID、scope、ADR（若有）、RED run、GREEN run、diff coverage、測試清單、evidence IDs/links、review verdict、candidate SHA、風險/限制、rollback、未完成項。每 Stage 必須有 demo 可重播 script + 自動化完整 suite + 影片/trace/報告 + 狀態與缺陷清單 +獨立 reviewer + gate JSON。任何證據不得偽造、手動補填 PASS 或以文字代替實際執行。最終交付 repo、lockfiles、deploy templates、CI、測試程式及 fixture、證據目錄/查詢、API 契約、操作手冊、runbooks、授權 notices、備份演練記錄、已知問題與 Owner 簽核。

## 13. Phase 0 必須提交的決策（開工前不猜測）

1. Planka 實際部署版/tag/commit、upstream code license、API auth、webhook、Community 欄位與前端擴充點；API/授權限制及最小 patch ADR。
2. node17 服務、ports、資源、OS/SELinux、reverse proxy、DB、備份，8 Unix user/HOME/permissions、CLI versions/auth status；只輸出脫敏摘要。不更改既有 production。
3. 公司 GitLab sandbox project、TLS CA、版本/tier、token scopes/branch protection/MR CI、代理/出口；不請求用戶貼秘密。沒有核准測試憑證即 live BLOCKED。
4. 核准 LLM 使用政策及成本，CLI 非互動模式權限與 resume 限制；不共用帳號、不繞過認證。
5. 凍結 OpenAPI、event/schema、DB migrations owner、Git candidate strategy、test matrix mapping、workstream ownership、resource limits。Owner 必須核准安全敏感決策；其他不阻塞者可按本規格預設先開發隔離 fixture。
6. W8 建立 baseline E2E，明確一個預期失敗 RED 與正常 PASS run，證明 CI artifact、video/trace/screenshot 皆可讀。保存第一份 S0 acceptance report。若只有離線 source survey，S0 仍 BLOCKED。

## 14. 參考來源（2026-12-11 查閱；以 pinned version 實測為準）

- Planka upstream: https://github.com/plankanban/planka
- Planka API: https://plankanban.github.io/planka/swagger-ui/
- Community license: https://github.com/plankanban/planka/blob/master/LICENSES/PLANKA%20Community%20License%20EN.md — 內部使用/修改條款及 Pro/Enterprise 排除需由公司確認。
- Playwright Codegen: https://playwright.dev/docs/codegen-intro
- Playwright config / evidence: https://playwright.dev/docs/test-use-options ; https://playwright.dev/docs/api/class-testoptions
- Playwright Trace: https://playwright.dev/docs/trace-viewer-intro ; https://playwright.dev/docs/best-practices
- Agent CLI 官方文件入口（Phase 0 需以實際安裝版本確認）：https://code.claude.com/docs/en/cli-reference ; https://developers.openai.com/codex/cli/
- GitLab 官方 docs 入口（Phase 0 依自架版本確認）：https://docs.gitlab.com/
