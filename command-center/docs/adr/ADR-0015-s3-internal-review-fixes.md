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

## 尚未處理（記錄在 REVIEW-S3-internal.md）
- cookie `Secure`：隔離 stack 是 http://127.0.0.1，等有 TLS 的部署（S6）再開。
- 其他項目：E4–E10、E12–E15、R2–R13、S8、S11–S15，依批次繼續處理。
