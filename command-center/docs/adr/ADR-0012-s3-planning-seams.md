# ADR-0012：S3 Planning & overview 的設計與測試縫

狀態：Proposed（agent 草擬，待 owner 核准 contracts_freeze）｜日期：2026-12-12｜Stage：S3（P3-001..P3-011）

依據：SPEC §3（角色、Global View、Kanban、Spec Studio）、§4（Domain、API v1）、§5（BLOCKED、DAG lock、stage 佇列）、§8 S3 列。
沿用 ADR-0010（S1 縫）、ADR-0011（S2 縫）。S3 仍用 fake profile 與隔離 stack ccs1（`CC_STAGE=S3` → ccs1、`s1.env`）。

## 1. 角色（SPEC §3）
- `project_grants.role` 加 `owner`：owner ⊇ operator ⊇ viewer。owner 才能核准 spec revision、核准 merge、resolve attention、決定被刪卡片。
- operator（= SPEC 的 Developer）：建立 spec / revision / 討論訊息 / 附件、拆解 materialize、設依賴、task commands。
- viewer：只讀。對可見物件的寫入回 403；不可見物件一律 404（不洩漏存在與否）。
- 四眼原則：revision 的作者不能核准自己的 revision（403 `self_approval`）。
- 測試帳號：env-up 多建 `CC_OWNER_USERNAME`、`CC_VIEWER_USERNAME`（合成帳號，密碼只在 0600 env 檔）。
- `engine-admin grant --role owner|operator|viewer --project-id P`、`engine-admin revoke --username U --project-id P`（撤權即時生效：下一個 request 與正在跑的 SSE 都會失效，見 §7）。

## 2. Spec Studio（P3-001/002）
資料：`specs(id, project_id, title)`、`spec_revisions(id, spec_id, revision, content_markdown, attachment_ids, proposal, content_digest, status draft|approved|superseded, approval_id, version, created_by)`、`spec_messages(id, spec_id, seq, author_kind user|agent, author, body_markdown, attachment_ids, proposal)`。

- 每次「儲存草稿」= 新的 revision（`POST /specs/{id}/revisions`），revision 號單調遞增；任何 revision 都不能原地修改（沒有 PUT/PATCH），核准後自然 immutable。
- `content_digest` = sha256(canonical JSON {content_markdown, 排序後的附件 sha256, proposal})；`proposal_digest` = sha256(canonical proposal)，materialize 必須帶這個值（防止確認的是別的提案）。
- Revision JSON：`id, spec_id, revision, content_markdown, attachment_ids, proposal, proposal_digest, content_digest, status, approval_id, version, created_by, created_at`；`GET /spec-revisions/{id}`、`GET /specs/{id}/revisions`。
- 核准：`POST /spec-revisions/{id}/approve {decision, digest, expected_version, reason}`。
  - 只能核准該 spec 的**最新** revision（409 `not_latest`）；digest 不符 409 `digest_mismatch`；version 不符 409。
  - 核准後同 spec 較舊的 approved revision 變 `superseded`。
  - Approval 記錄 approver、role、時間、原因、digest、policy_version（`s3-spec-v1`）。
- 討論 session：`GET/POST /specs/{id}/messages`。訊息與附件永久保存，重新整理或重新登入後完整還原（「續談」）。
- **討論 agent（fake profile）**：Engine 內建 fixture responder，依 `tests/fixtures/spec_conversation/default.json` 的回合順序回覆（`author=fixture-agent`）。它**沒有** workspace、不建 task/attempt/lease、不碰 Git（P3-001「未產生開發副作用」由 DB 計數驗證）。真 CLI 互動式釐清（唯讀 workspace）留到 live profile（Q-S3-02）。fixture 回覆可附 `proposal`，UI 可「採用此提案」放進下一個草稿。
- 未核准不能執行：
  - materialize 只接受 approved revision（409 `revision_not_approved`）。
  - task 的 `ready`：綁定的 revision 不是 approved（422 `spec_not_approved`）；同 spec 已有較新的 revision（不論草稿或已核准）→ 422 `spec_revision_changed`。後者需 `replan`：把 task 重綁到最新 approved revision（只限未開始的 task：DRAFT/WAIT_APPROVAL/HOLD/BLOCKED/READY）。
  - 進行中的 task 不受影響，不會被悄悄套用新規格（SPEC §3.4）。

## 3. 任務拆解（P3-003）
- `proposal` 是 revision 的一部分（納入 digest）：`{"tasks":[{"key","title","capability","priority","requirement_ids","depends_on":[keys],"parent"?}]}`。
  - 儲存時只做結構驗證（400）。
  - 循環、未知 key、自依賴、重複 key、能力不在允許清單（`dev`）、超過 50 項等語意檢查在 materialize 時做。
- `POST /spec-revisions/{id}/materialize {proposal_digest, expected_version}` 在**一個交易**內完成：
  - 驗證全部 → 建立所有 task（HOLD、`spec_revision_id`、`approval_id` = spec 核准）與依賴 → 寫 `materializations(revision_id unique, task_ids)`。
  - 任何錯誤 422 `invalid_proposal`（details 指出 key/原因），不留下任何列。
- 可重放但不重複：
  - 同 Idempotency-Key 重送 → 同一結果。
  - 不同 key 再按一次「確認」→ 也回傳**同一組** task（200，`replayed: true`），因為 materialization 以 revision 唯一。
- 測試縫：fixture proposal 檔在 `tests/fixtures/spec_proposals/`（`chain3.json`、`cyclic.json`、`bad_tail.json`）。「回應遺失後重送」用 Playwright 在 browser 端丟棄第一次的 response（`route.fetch()` 後 `route.abort()`）；server 已完成，UI 重送得到同一組。

## 4. 依賴與 DAG（P3-004/005/006）
- `dependencies(project_id, task_id, prerequisite_id)`，unique pair、FK、check `task_id <> prerequisite_id`。
- `PUT /tasks/{id}/dependencies {prerequisite_ids, expected_version}`：原子整組替換。
  - 同一交易先取 **per-project DAG lock**（`select … from engine.projects where id = P for update`），再做 cycle 檢查（DFS）。
  - 檢查失敗回 422：自依賴 `self_dependency`、跨專案 `cross_project`、`cycle`。看不到的 task 一律 404。
  - task 只能在 DRAFT/WAIT_APPROVAL/HOLD/BLOCKED/READY 改依賴（RUNNING 之後 422 `dependencies_frozen`）。
- 派工規則：
  - `ready`（或 HOLD→Ready 拖曳）時若有未 DONE 的前置，task 進 **BLOCKED**，記 `ready_requested=true` 與 `block_reasons=["waiting_on:<id>",…]`。
    - 從 HOLD 走 HOLD→READY→BLOCKED（同一交易，兩條都是 SPEC §5 已審查的邊；中間狀態不可能被派工）。**不**新增 HOLD→BLOCKED 邊：
      `tests/unit/engine/test_state_machine.py` 釘住的允許集合維持不變。
  - 前置 DONE 時，同一交易把 `ready_requested` 且前置都已 DONE 的 dependents 轉 READY。
  - 前置 CANCELED / FAILED → dependents 的 block reason 改 `prerequisite_canceled:<id>`，需要 replan 或改依賴（不自動放行）。
  - Scheduler 的 claim 也再檢查一次「無未 DONE 前置」（雙保險）。
- `GET /projects/{id}/graph`：nodes（含 block_reasons）、edges、`critical_path`。
  - critical_path = 未完成節點上最長的依賴鏈（以節點數計，不假算工期，SPEC §3.1）。
- UI：`/projects/{id}/graph` 以 SVG 分層繪製，並提供鍵盤可用的表格替代；節點可點入任務頁。

## 5. DONE 的 fake profile 管線（P3-004 的「驗收 A」）— Q-S3-01
> **已被 ADR-0013 取代（2026-12-14）**：下面第 5 點的 no-repo adapter 與文末「不能取消」的已知限制偏離 SPEC §5，
> 改為 local Git broker 的真 merge + post-merge smoke，並開放審查/驗證/MERGE_PENDING 的取消。第 1–4 點的 review/validation 流程仍有效。
SPEC §5：DONE 需要 review → validation → MERGE_PENDING → protected merge。S3 沒有 GitLab（D-02 未決，屬 S4），所以 fake profile 的路徑定為：
1. dev attempt 成功（runner finish exit 0 + 有 result）→ REVIEW_QUEUED。
2. **review stage**：scheduler 把 REVIEW_QUEUED 派給 capability `review` 的 agent，且必須 ≠ 該 task 任何 dev attempt 的 agent（不可自審）→ REVIEWING。
   - fake provider 情境 `review_accept`/`review_changes` 輸出結構化 verdict `{"cc_verdict":"accept|changes_requested","findings":[…]}`，runner 放進 finish。
   - accept → VALIDATION_QUEUED；changes_requested → READY（failure_class `review_changes_requested`，計 retry budget）。
   - 沒有 verdict → NEEDS_ATTENTION `evidence_missing`。
3. **validation stage**：capability `validation`，agent 必須 ≠ dev 與 reviewer → VALIDATING。
   - `validate_pass` → MERGE_PENDING；`validate_fail` → READY（`test_failure`）。
4. MERGE_PENDING 建立 merge Approval（subject `merge:<task>`，digest 綁 task digest + review/validation attempt id 與 verdict）。owner 透過既有 `POST /approvals/{id}/decision` 核准。
5. 專案**沒有** repo binding（S3 全部是 `s1-fake/no-repo`）時，merge adapter 是 `no-repo`：記錄 `merge_result={"repo":"none","merged":false,"reason":"fake profile: no repository bound"}`，然後 DONE。
   - 有 repo binding 的專案永遠不能走這條路（S4 broker 取代，屆時 G4-008 才是真 merge gate）。
   - UI 在 DONE 任務上顯示「fake profile：無 repo 合併」標記，避免被誤認為真合併。
- review/validation lease 失聯：沿用既有邊 REVIEWING/VALIDATING→RECOVERY_PENDING；recovery-report 確認停止後依 retry policy 回 READY（重跑 dev，保守）
  或 NEEDS_ATTENTION。**不**新增 REVIEWING→REVIEW_QUEUED 等邊（允許集合不變）。
- 已知限制（S3）：REVIEW_QUEUED / REVIEWING / VALIDATION_QUEUED / VALIDATING / MERGE_PENDING 的 `cancel` 不在審查過的轉移集合內，回 422
  `invalid_transition`；MERGE_PENDING 可用 reject 決策轉 NEEDS_ATTENTION 後再取消。要開放需 owner 同意並更新本 ADR 與 state machine 測試。

## 6. Global View（P3-006）
`GET /dashboard`（取代 `/projects` 首頁）：
- `projects[]`：counts by state、`progress`、`progress_numerator/denominator`、`blocked`、`last_updated`、`scope_changed_at`。
  - progress = DONE 的已核准工作項目數 ÷ 當前已核准 scope 中未取消的工作項目數；分母 0 → `null`，UI 顯示 N/A。
  - 已核准工作項目：有 approved approval 的 task，不論是 S1 單一核准，還是 spec 核准後 materialize 出來的。
  - 父任務（有子任務的 task）只當分組，不計入分子分母（SPEC：父任務不重複計數）。
- `agents[]`：fleet 可見範圍，與 `/agents` 同規則。`attention[]`：open + acked。`snapshot_version`：目前最新的 stream_seq。
- 篩選（project、priority、state、agent、owner）在 server 端做（query string），計數只算可見範圍，看不到的專案不會出現在計數裡。

## 7. 事件流 SSE（P3-007/008）
- outbox 新增 `stream_seq`。由**單一 sequencer**（advisory lock）依提交可見順序蓋號，SSE 只送已蓋號的事件。這樣交易延遲提交也不會造成游標跳號漏送。
- `GET /events?cursor=N`（或 `Last-Event-ID`）：
  - 送 seq > N 且屬於使用者可見專案的事件；SSE `id:` = seq，`data:` = SPEC §4.1 event envelope。
  - 每 15s 送 comment heartbeat。
- 過期游標：`engine.event_horizon.min_seq` 以前的事件視為已不可補送。cursor < min_seq 時回 410 `cursor_expired`，client 改用 `/dashboard` 重新拿 snapshot，再從 `snapshot_version` 接續。
  - 測試縫：`engine-admin events-horizon --advance`（把 min_seq 推到目前最新），只在隔離 stack 使用。
- 撤權：每個 SSE 連線每 2s 重新檢查使用者的 grants。可見專案集合縮小時，server 關閉連線並送 `event: revoked`；之後重連只拿到剩下的專案。session 失效 → 401。
- UI：
  - 依 `aggregate_version` 單調套用：舊版本丟棄，同 event_id 只套一次。
  - 顯示連線狀態 `data-testid=sse-state`（`live|reconnecting|resync`）與最後套用的 seq。

## 8. 附件（P3-001/009）
- 上傳：`POST /projects/{id}/attachments`。
  - body = 原始位元組；`Content-Type` 與 `X-Filename`（RFC 5987 percent-encoded）header。不用 multipart，不需新依賴。
  - 上限 5 MiB（413 `too_large`）。
- 型別：以 magic bytes 判斷，只收 PNG/JPEG/GIF/WebP/PDF 與 UTF-8 純文字（.md/.txt）。
  - 宣告型別與實際內容不符 → 415 `type_mismatch`。
  - SVG/HTML/可執行檔一律 415。
- 檔名正規化：只取 basename，去掉控制字元、`/ \ : * ? " < > |` 與前導點，NFC，最長 120 字元。原始檔名只存逸出後的顯示版本。
- 秘密掃描：文字檔若有 token 樣式（`glpat-`、`sk-ant-`、`ghp_`、`AKIA…`、`-----BEGIN … PRIVATE KEY-----`），標記 `sensitivity=secret`。
  - 這類附件不能附到討論訊息或 revision（422 `secret_detected`，「禁止將秘密上傳至模型」），UI 顯示已攔截。
- 存放：Engine volume `/data/attachments/<uuid>`（0600），metadata 在 DB，sha256 在讀取時重新驗證，不符 → 500 `artifact_tampered`。
- 下載：`GET /attachments/{id}/content`，ACL 以專案判斷（看不到 → 404），撤權後立即失效。
  - 一律帶 `X-Content-Type-Options: nosniff`、`Content-Security-Policy: sandbox; default-src 'none'`。
  - 只有點陣圖可 `inline` 預覽；其他都是 `attachment` 下載。
- 顯示：React 一律以文字節點渲染檔名與 Markdown 預覽（Markdown 以受限 renderer 轉成 React 元素，不用 `dangerouslySetInnerHTML`），所以不會有 XSS。

## 9. Attention 去重與 resolve（P3-010）
- 同 dedup_key 再次發生：同一列 `occurrences+1`、更新 `last_seen_at`，不新增列。
  - 若該列已 resolved，就重新 open，同時記 `reopened_count`。
- `POST /attentions/{id}/ack`：只改 acked，條件仍在，不解除任何隔離。
- `POST /attentions/{id}/resolve {reason}`：owner/fleet_admin 才能做；必須確認條件已不存在（例：agent 已非 auth_required），否則 409 `condition_active`。
  - 自動 resolve：條件解除的那個 domain 動作（如 `enable` 成功）會一併 resolve 對應 key。
- links：task / attempt / agent / test-run / evidence，UI 可直接跳轉；attempt link 會帶到該 attempt 的 evidence 列。

## 10. 刪除 managed card（P3-011）
- Planka `cardDelete` webhook 或 reconcile 發現卡片消失時：
  - task **不變**（不取消、不停 attempt）。
  - `tasks.card_state='deleted'`，raise attention `task:<id>:card_deleted`（critical，links 到 task/attempt）。
  - 不自動重建卡片（避免和人的意圖拉鋸）。
- owner 決策（task 頁與 attention 都有按鈕）：
  - `restore_card`：重新投影一張新卡，舊卡 id 記入 audit。
  - `cancel`：既有的取消流程，requested → confirmed。
  - 不論選哪個，attention 都會 resolve，並記錄決策與原因。

## 11. 介面 test id（Web）
- 首頁 `/`（Global View）：
  - `dashboard-project`（data-project-id、data-progress = 小數或 `NA`、data-done、data-scope、data-blocked），列內有 `open-graph` 連結到 DAG。
  - `state-count`（data-project-id、data-state、data-count）。
  - `filter-project`、`filter-state`、`filter-priority`、`filter-agent`、`filter-owner`。
  - `attention-row`（沿用，加 data-occurrences）、`attention-ack`、`attention-resolve`、`attention-link`。上傳被拒時 `error-banner` 文字含檔名。
  - `sse-state`（data-state、data-seq）、`event-row`（data-event-id、data-seq）。
- `/projects/{id}/graph`：
  - `graph-node`（data-task-id、data-state、data-blocked-by）、`graph-edge`（data-from、data-to）。
  - `critical-path`（data-task-ids）、`graph-table` 與 `graph-row`。
- `/projects/{id}/specs` 與 `/specs/{id}`：
  - `spec-new`、`spec-title`、`spec-row`。
  - `msg-input`、`msg-send`、`msg-row`（data-author-kind）、`msg-attach`（file input）、`attachment-chip`（data-attachment-id、data-sensitivity）。
  - `draft-editor`、`draft-save`、`revision-row`（data-revision、data-status、data-digest）、`proposal-adopt`、`proposal-editor`。
  - `approve-btn`、`approve-reason`、`materialize-btn`、`materialize-result`（data-task-ids）、`error-banner`。
- 任務頁：
  - `dep-editor`、`dep-save`、`block-reasons`（data-reasons）、`spec-revision`（data-revision-id）、`task-replan`。
  - `merge-approve`、`merge-result`（data-repo）、`card-state`（data-state）、`card-restore`、`task-cancel`（沿用）。

## 12. 給 owner 的問題
- **Q-S3-01**：fake profile 的 DONE 依 §5 的 no-repo 管線（review + validation + owner merge 核准，沒有真 merge）可以接受嗎？S4 會以 broker 取代；在有 repo binding 的專案上，這條路一律被拒。
- **Q-S3-02**：Spec 討論 agent 在 S3 只用 fixture responder；真 CLI 唯讀釐清（含 `/grill-me` 是否可用）延到 live profile。
- **Q-S3-03**：附件型別白名單與 5 MiB 上限；秘密樣式清單。
- **Q-S3-04**：四眼原則套用在 spec 核准（作者不能核准自己的 revision）。
