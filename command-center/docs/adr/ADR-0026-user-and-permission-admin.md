# ADR-0026：帳號與權限管理頁（F7）

狀態：Accepted（owner 2026-12-17：「照建議，核准」；待決事項依本文建議定案｜原提案：owner 2026-12-17；本項是我建議的配套）｜日期：2026-12-17｜階段：第二階段

相關：ADR-0010（獨立登入）、ADR-0011 §4（`fleet_admin`）、ADR-0019 §2.3（`repo_admin`）、ADR-0023（AD）、SPEC §3（角色）、§11（稽核）。

## 1. 背景

帳號與權限現在只能在主機上用 `engine-admin ensure-user／disable-user／grant／revoke` 處理。實際碰到的問題：
- Owner 要一個管理帳號，得由我用一次性腳本建立並對 2,143 個專案逐一給 owner。
- 新建的專案不會自動讓管理帳號看得到。
- 接 AD 之後，使用者自動建立但沒有權限，需要有人在畫面上開。

## 2. 決定

### 2.1 新全域角色 `user_admin`
- 能管理使用者、全域角色、專案授權、預設授權規則，以及看 `/settings/auth`（ADR-0023）。**本身不帶任何專案權限**。
- 既有的 `root`（本測試環境）在 migration 後由管理指令給 `user_admin`；正式環境由 `engine-admin grant --role user_admin` 指定第一位。

### 2.2 `/settings/users`
- 使用者列表：帳號、顯示名稱、來源（本機／AD）、狀態、全域角色、專案授權數、最後登入。可搜尋、分頁（每頁 50）。
- 本機帳號：建立（密碼 ≥ 12 字元，沿用現有規則）、重設密碼（產生一次性密碼，下次登入必須更換）、停用／啟用。
- AD 帳號：沒有密碼操作；可停用（停用後即使 AD 可登入也擋）。
- 權限：加／移除全域角色（`fleet_admin`、`repo_admin`、`user_admin`、`project_creator`）；加／改／移除某專案的 owner／operator／viewer。
- 專案頁加「成員」區塊：該專案 owner 可以管理自己專案的成員（只限該專案）。

### 2.3 預設授權規則
- `engine.default_grants`（新 migration，編號於實作時依序取）：對象（使用者，或 ADR-0023 §2.5 做了之後的 AD 群組）→ 新專案建立時自動給的角色。
- 另有「套用到全部既有專案」的一次性動作（需二次確認，寫一筆彙總 audit）。
- 解決「管理帳號看不到新專案」。

### 2.4 防呆與安全
- 不能移除最後一位 `user_admin`；不能改自己的全域角色、不能停用自己。
- 停用、重設密碼、移除角色或授權 → 立即撤銷該使用者的 session（現有機制）。
- 所有檢查在 server 端；非 `user_admin` 打這些端點 403，畫面不顯示入口。
- 每個動作寫 audit（操作者、對象、前後值、時間、correlation id）；一次性密碼只顯示一次、不進 log。
- 測試環境需要短密碼時，維持由主機上的管理指令處理，畫面不提供降低密碼長度的選項。

### 2.5 API
`GET/POST /users`、`PATCH /users/{id}`（停用／啟用）、`POST /users/{id}/reset-password`、
`PUT/DELETE /users/{id}/roles/{role}`、`GET/PUT/DELETE /projects/{id}/members/{user_id}`、`GET/POST/DELETE /default-grants`。
全部要求 `expected_version` 或 Idempotency-Key（沿用現有慣例）。

## 3. 驗收（U7-*，開發回歸）

| 案例 | 內容 |
|---|---|
| U7-001 | `user_admin` 建本機帳號、給專案 operator → 該帳號登入看得到那個專案；停用後既有 session 立即失效 |
| U7-002 | 非 `user_admin` 對所有管理端點 403、看不到入口；專案 owner 只能管自己專案的成員 |
| U7-003 | 不能移除最後一位 `user_admin`、不能改自己的角色；重設密碼後必須更換才能使用 |
| U7-004 | 預設授權：規則建立後的新專案自動授權；「套用到既有專案」正確且只寫一筆彙總 audit |
| U7-005 | AD 帳號沒有密碼操作；被本機停用的 AD 帳號無法登入 |

凍結案例影響：無（既有管理指令照舊可用）。

## 4. 待 owner 決定（2026-12-17 已依建議定案）
1. `user_admin` 要獨立成一個角色，還是併入 `repo_admin` 變成單一「系統管理員」（建議：獨立，權限分開）。
2. 專案 owner 是否可以自己加成員（建議：可以，只限自己的專案）。
