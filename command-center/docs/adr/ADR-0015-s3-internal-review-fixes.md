# ADR-0015：S3 內部審查修正（核准、權限、取消邊界、runner 錯誤處理）

狀態：Proposed｜Stage：S3｜來源：`docs/acceptance/REVIEW-S3-internal.md`
（三個只讀的 Claude subagent 做的內部審查，不是 D-05 要求的獨立審查。）

## 1. 核准（SPEC §3.1、§5）
- 任務核准只能由 Project Owner（project grant `owner`）決定。決定者不得是任務作者（`tasks.created_by`），否則回 403 `self_approval`。
  核准紀錄保存 `approver_role`（migration 0007）。
- `hold` 不能用在 WAIT_APPROVAL。WAIT_APPROVAL→HOLD 這條邊只給 approve 決定使用，不經核准就推到 HOLD 是審查 E1 發現的繞過路徑。
- `ready` 需要 approve 決定。若核准對象是任務本身（`task:<id>`），digest 還必須等於任務目前的 digest；
  規格拆出的任務則由 spec gate 檢查 revision 核准。沒有核准就回 409 `approval_required`。
- 測試輔助函式（`approvedTask`/`heldTask`、`held_task`/`approved_task`）改成由 owner 帳號、用獨立 session 核准，不再由 operator 自己核准。
  P3-008 改為在撤銷 operator 權限之前，由 operator 建立「別的專案」的任務，避免 owner 自審。斷言一條都沒改。

## 2. Planka 拖到 Ready（ADR-0010 §3 第 4 步、SPEC §3.2）
- webhook 的 Planka user 必須對應到 CC 使用者（`users.planka_user_id`，用 `engine-admin link-planka-user` 綁定），
  且該使用者在專案至少要有 operator 權限；不符合的話，恢復卡片投影並寫入 audit。命令的 actor 記為 `user:<CC username>`。
- 隔離測試 stack：env-up 把 Planka admin（測試裡在 Planka UI 拖卡的人）綁定到 CC operator。

## 3. Attention 權限與跨專案隔離（ADR-0012 §1、§9）
- 專案 attention：viewer 不能 ack；resolve 只限 owner 或 fleet_admin（ADR-0012 §9 原本就這樣規定，實作漏了）。
- 有 project_id 的 attention 只依該專案的權限決定可見；不再經由共用 agent 讓其他專案看到。
- agent 層級的 attention（沒有 project）仍可經由 agent 看到，但沒有權限的專案，其 task/attempt 連結會被移除。
  agent 的 `current_attempt_id` 也照同一規則處理。

## 4. 狀態機的使用（不新增邊）
- LEASED 時取消，晚到的 ACK 仍然接受，但不轉 RUNNING；runner 從 `control` 得知要停止，確認停止後由 finish 轉 CANCELED。
- REVIEWING/VALIDATING 回報 `tree_clear=false` 時，轉 NEEDS_ATTENTION（用既有的邊），不再停留在沒有 attempt 的狀態。

## 5. Runner（SPEC §5.1）
- Engine 回 5xx 不算有聯繫：持續重試，超過 `lease_s` 就自我隔離。
- 任何意外例外都先停掉 provider 的整個程序群組，再送 recovery report；recovery report 遇到 5xx 也會重試。

## 6. Session、CSRF、webhook、受保護路徑（SPEC §11、ADR-0003）
- `ensure-user` 若真的換了密碼，會刪除該使用者的所有 session；新增 `engine-admin disable-user`，會停用帳號並立即結束所有 session。
- 帶 Origin、且 Origin 既不是 Engine 本身也不是 `CC_PUBLIC_URL` 的 API 寫入請求，一律回 403 `cross_origin`。
  SameSite cookie 擋不住同主機其他 port 的網站（例如 Planka），所以需要這道檢查。非瀏覽器的 client 不帶 Origin，不受影響。
- SPA 文件加上 CSP：只載入自己的 bundle、`object-src 'none'`、`frame-ancestors 'none'`。
- `cardDelete` webhook 先回查 Planka：卡片還在就忽略；只有 404 才算刪除；Planka 無法連線時保留這筆，之後重試。
- Git broker 用 `diff-tree -z` 取得原始路徑，避免帶引號的非 ASCII 或控制字元路徑繞過 `.cc/` 等受保護路徑的檢查。

## 7. Fencing 與派工（SPEC §5.1）
- **契約破壞性變更（需 owner 確認）**：`POST /attempts/{id}/events` 必須帶 `fencing_token`，與 heartbeat/finish 一樣同時驗 epoch 和 token。
  原本只驗 epoch，lease 重送換了 token 之後，舊持有者仍能送 ACK 或 progress（審查 E6）。
  - 所有 client 都已同步修改：runner、testkit 的 `ack()`、C1-003 terminal 測試、integration 測試。
  - C1-003 只是在請求裡補上 token，原有斷言沒改。
- 同一 identity 若還有 `recovery_pending`、且尚未收到 recovery report 的 attempt，就不派新工作（審查 E5）。
  F2-006 原本就要求收到 recovery report 之後才重新派工，兩者一致。

## 8. 規格版本在派工時再檢查一次（ADR-0012 §2）
- 派工查詢只挑「spec revision 已核准，且仍是該 spec 最新版」的 READY 任務。
- 前置任務 DONE 後，自動放行 BLOCKED 任務之前也會跑 spec gate；若規格已改版，任務維持 BLOCKED，原因記為 `spec_revision_changed`，等 replan（審查 E8）。

## 9. 審查/驗證 stage 的 infra retry（SPEC §5.2，狀態機變更）
- 新增四條邊：REVIEWING→REVIEW_QUEUED、VALIDATING→VALIDATION_QUEUED、RECOVERY_PENDING→REVIEW_QUEUED、RECOVERY_PENDING→VALIDATION_QUEUED。
- 審查/驗證 attempt 失敗時：
  - infra 類（transient_network、provider_429、provider_5xx、lease_lost、no_progress）回到同一個 stage 的佇列；
    同一個 candidate 每個 stage 最多 retry 2 次，超過就進 NEEDS_ATTENTION，並發出 `stage_retry_exhausted` attention。
  - 身份類（auth_required、permission_denied、quota_exhausted）：隔離該 identity，並回到佇列，由別的 identity 接手。
  - 其他失敗一律交給人處理。
- 審查/驗證的 lease 遺失後，即使已確認停止，也不再回 dev 佇列，也不消耗 dev 的 retry 預算（審查 E4）。
- stage retry 不做 backoff，直接重新排隊；backoff 目前只用在 dev。

## 10. merge 已寫進 git、但 DB 沒記錄（E7）
broker 的 compare-and-swap（`update-ref`）成功後、Engine 的 DB 交易 COMMIT 前，如果程序死掉或交易失敗，git main 已經有這個 candidate，但任務還是 MERGE_PENDING、approval 還是 pending。不新增狀態，處理如下：
- `git_local.merge` 遇到「main 已經包含這個 candidate」（等於它，或是它的後代），一律回報 `already_merged`，main 不會移動。原本只認「等於」，如果之後已有別的任務疊上去，會被當成 target moved，把已合併的變更重建一次並重新驗證。
- MERGE_PENDING 時，若 main 已包含 candidate，`cancel` 與 merge `reject` 回 409 `already_merged`。不能把已進 main 的變更標成取消。
- sweeper 每輪檢查 MERGE_PENDING 任務，發現這種情況就開一筆 critical attention `task:<id>:merge_unrecorded`；已有未 resolve 的紀錄就不重複開。
- owner 再按一次 approve，走原本的流程：已合併 → smoke → DONE 或 NEEDS_ATTENTION，並自動 resolve 這筆 attention。
- 不自動補記核准：merge 由 owner 授權，紀錄也要由 owner 的決定補上。

## 尚未處理（記錄在 REVIEW-S3-internal.md）
- cookie `Secure`：隔離 stack 是 http://127.0.0.1，等有 TLS 的部署（S6）再開。
- 其他項目：E9、E10、E12–E15、R2、R4、R6–R8、R10–R13、S8、S11–S15，依批次繼續處理。
- R6/R7/R8（證據與 gate 工具）：SPEC §6.2 規定 evidence verifier 的變更要經 owner + independent reviewer 特別核准，所以只提出方案，不擅自修改。
