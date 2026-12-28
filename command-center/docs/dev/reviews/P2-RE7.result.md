# P2-RE7 審查報告：工作包 E7（F7 帳號與權限管理後端，ADR-0026）

審查者：claude-mis（獨立審查，未參與開發）｜日期：2026-12-26
範圍：`b99288b9`（測試）、`0dcb7f22`（實作）、`e41e4359`（整合：migration 編號、OpenAPI）。

**結論：`changes_requested`** — 2 個 major、7 個 minor、5 個待確認。沒有 blocker。

執行過的檢查：
- `tests/unit/engine/test_users.py`：24 passed。
- `tests/integration_p2/test_users.py`：**未執行**（沒有測試資料庫）。SQL 與 migration 只做了人工閱讀，以下凡涉及 SQL 的「符合」都是讀程式的判斷，不是執行結果。
- 沒有跑 ruff／mypy／全部單元測試。

路徑省略前綴：`users.py` = `engine/cc_engine/domain/users.py`、`p2_users.py` = `engine/cc_engine/api/p2_users.py`、`app.py` = `engine/cc_engine/api/app.py`、`auth.py` = `engine/cc_engine/auth.py`、`admin.py` = `engine/cc_engine/admin.py`、`0024` = `engine/cc_engine/db/migrations/versions/0024_p2_users.py`。

---

## 1. 問題清單

### major

**M1　建立帳號時，密碼的可離線驗證值寫進唯讀角色讀得到的 `engine.idempotency`**
- 位置：`p2_users.py:62-65`、`p2_users.py:77`（`service.remember`）；`deploy/s1/compose.yml:126`（`cc_engine_ro` 對新表預設有 SELECT，`engine.idempotency` 沒有被 revoke）。
- 情境：`POST /users` 把 `scrypt(密碼, salt=Idempotency-Key)` 放進請求摘要，`sha256` 後存成 `request_digest`。同一列有 `idempotency_key`（就是 salt），帳號、顯示名稱、Email 在 `engine.audit` 的 `user.create` 那筆裡。拿到唯讀連線的人可以用與 `password_hash` 相同的成本（scrypt N=2^14）離線猜密碼。這等於把雜湊交給了 migration 特地擋掉的角色（`0024:30-32`、契約 §2「帶密碼雜湊的欄位不可給唯讀角色」）。
- 建議：密碼不要進摘要（摘要只含 `username`／`display_name`／`email`）。同一把 key 換密碼重送會回放第一次的結果，可以接受。這樣也省掉交易內多做的一次 scrypt。

**M2　專案 owner 實際上無法「加」成員：沒有任何方法查到對方的 `user_id` 與 `version`**
- 位置：`p2_users.py:137-150`（PUT 只收 `user_id` 路徑參數與該使用者的 `expected_version`）、`p2_users.py:35-38`（`GET /users` 只給 `user_admin`）、`p2_users.py:125-130`（成員清單只列已有授權的人）。
- 情境：owner 想把同事 `bob` 加進自己的專案。他不是 `user_admin`，查不到 `bob` 的 UUID；`GET /projects/{id}/members/{user_id}` 要先知道 UUID 才能用。結果 owner 只能改或移除既有成員。ADR §2.2 與 §4 第 2 題（「專案 owner 可以自己加成員」）定案要能加；第二波的「成員」區塊會接不起來。
- 建議：加一個給專案 owner 用的精確帳號查詢（例如 `GET /projects/{id}/members?username=bob`，完全相符才回 `user_id`、`username`、`display_name`、`version`），不提供模糊搜尋以免變成帳號列舉。
- 測試沒抓到的原因：`test_permissions` 的 owner 直接拿 fixture 裡 `user_admin` 建帳號時得到的 id（`tests/integration_p2/test_users.py:117,132`）。

### minor

**m1　最後一位 `user_admin` 的 SQL 沒有在真的資料庫上被測到**
- 位置：`users.py:70-82`；測試 `tests/unit/engine/test_users.py:86-92` 只用 Mock 排 `fetchone` 的回傳順序。
- 情境：`u.id<>%s`、`not u.disabled`、`lock table` 任何一處寫錯，單元測試照樣通過。契約 §4 第 6 條標的是〔整〕。從 API 走不到這條（操作者自己一定是另一位有效的 `user_admin`），所以整合測試要用 `admin("revoke", "--role", "user_admin")` 對唯一的管理者驗證被拒。
- 建議：補一條整合測試。

**m2　`user_admin` 端點在等鎖之後沒有重新檢查操作者的權限**
- 位置：`p2_users.py:83-94`（停用）、`99-102`（重設密碼）、`107-114`（角色）、`162-196`、`201-212`。只有成員寫入有重查（`p2_users.py:147-148`）。
- 情境：A 移除 B 的 `user_admin` 與 B 的請求同時進行；B 的交易已通過 `authorize`，等 A 提交後仍會完成那一次動作（例如移除 C 的角色、重設 C 的密碼）。不會造成零管理者（`protect_admin` 有表鎖），影響限於一筆進行中的請求。
- 建議：`lock_user` 之後再呼叫一次 `authorize`，與成員寫入一致。

**m3　「最後一位 owner」把已停用的帳號也算成 owner**
- 位置：`users.py:109-113`。
- 情境：專案有 owner A 與已停用的 owner B；A 可以把自己降級或移除，專案就沒有能登入的 owner。
- 建議：查詢 join `engine.users` 並加 `not disabled`（與 `protect_admin` 一致）。

**m4　`must_change_password` 的人仍可用 Planka 卡片指令操作**
- 位置：`engine/cc_engine/adapters/planka/sync.py:255,345` 只檢查 `not disabled`。
- 情境：被重設密碼、尚未更換的人在 Planka 留言 `/cc ...` 仍會被受理。契約 §3.2 的字面是「端點」，這條路不是端點，所以列 minor；但 ADR §2.2「下次登入必須更換」的用意是換之前不能用。
- 建議：兩處查詢加 `and not must_change_password`（這兩個檔案不在 E7 的擁有清單，需要整合者決定由誰改）。

**m5　Email 不給唯讀角色看，卻原文寫進唯讀角色看得到的 audit**
- 位置：`0024:31-32`（`email`、`external_id` 沒有 grant）對 `p2_users.py:76`（`after` 是含 `email` 的整個 `b`）。
- 建議：兩邊取一致：audit 不記 Email，或 migration 把 `email` 也開給唯讀角色。

**m6　整合測試把測試帳號的 viewer 授權留在共用資料庫的每一個專案上**
- 位置：`tests/integration_p2/test_users.py:155-163`：`/default-grants/apply` 對全部既有專案寫入，`finally` 只刪規則。
- 情境：每跑一次，就多「專案數」筆 `project_grants`（測試環境約 2,143 個專案），並且永久留著；`added > 0` 的斷言也依賴資料庫裡別的規則的狀態。
- 建議：`finally` 裡刪掉該測試帳號的 `project_grants`。

**m7　登入時在持有使用者列鎖的情況下做 scrypt**
- 位置：`auth.py:36-39`（這次新增的 `for update`）。
- 情境：對某帳號連續送登入（限流是每帳號每分鐘 60 次），每次持鎖約一次 scrypt 的時間；同一時間 `user_admin` 對該帳號的停用／重設會排在後面等。不會出錯，只是變慢。
- 建議：先不加鎖驗證密碼，通過後再 `for update` 重讀 `disabled` 並寫 `last_login_at`。

---

## 2. 逐條驗收條件（契約 §4 E7）

| # | 判定 | 實作 | 測試會不會抓到實作錯誤 |
|---|---|---|---|
| 1 建帳號、<12 字元 400、給 operator 後看得到專案 | 符合 | `users.py:54-56`、`p2_users.py:53-78`、`137-150` | 會（`test_access`，未執行） |
| 2 停用 → session 失效、不能登入；啟用後可登入 | 符合 | `p2_users.py:87-92`、`auth.py:40,54` | 會（`test_access`，未執行） |
| 3 重設密碼、一次性密碼只出現一次、403 `password_change_required`、換完恢復 | 符合 | `users.py:59-67`、`app.py:120-121`、`app.py:293-317` | 會（`test_reset`、`test_password_gate`）。換密碼的負面情況（舊密碼錯、新舊相同、過短、AD 帳號 409）沒有測試 |
| 4 非 `user_admin` 403；agent token 401／403 | 符合 | `p2_users.py:20-26`、`app.py:115-116` | 會（`test_permissions`、`test_admin_check_before_payload` 逐一列舉 14 個端點） |
| 5 owner 管自己的專案；別的專案 404／403；不能移除唯一 owner | 部分符合 | `p2_users.py:25`、`users.py:106-115` | 會測到改與移除；「加新成員」見 M2 |
| 6 最後一位 `user_admin`、不能改自己的角色、不能停用自己 | 符合 | `users.py:70-82,88-89`、`p2_users.py:88-90,109-110` | 自己的部分會；最後一位只有 Mock 測試（m1） |
| 7 移除角色或授權 → session 失效 | 符合 | `users.py:93-95,124-125` | 會（`test_access`） |
| 8 預設授權、重複呼叫不重複、套用全部只一筆 audit | 符合 | `users.py:22-29`、`admin.py:186`、`p2_users.py:198-212` | 會（`test_defaults`；`seed_board` 走 `bind-board`）。有 m6 的副作用 |
| 9 AD 帳號重設密碼 409、可停用 | 符合 | `users.py:60-61`、`auth.py:37-38`、`admin.py:85-87` | 會（`test_ad_and_pages`、`test_ad_never_checks_local_hash`） |
| 10 列表：搜尋、每頁 50、欄位齊、不回雜湊 | 符合 | `p2_users.py:35-51` | 分頁與帳號搜尋會；顯示名稱、Email 的搜尋沒有測試 |
| 11 每個動作一筆 audit、含前後值、無密碼 | 符合 | `users.py:50-51` 及各呼叫處 | 帳號、成員、角色、重設、換密碼會；`default_grant.create／delete` 的 audit 沒有斷言。log 只在 domain 函式層用 `caplog` 檢查 |
| 12 `expected_version` 過期 409、資料不變 | 符合 | `users.py:37-47` | 部分：單元測試是 Mock（`row["disabled"] is False` 那句恆真，真正有效的是「只出現 select」）；真實 409 只在 `test_reset:90` 測到一個端點 |

## 3. ADR §2 逐項

| 決定 | 判定 | 說明 |
|---|---|---|
| §2.1 `user_admin` 不帶專案權限 | 符合 | `authorize` 只放行管理端點，不經過 `_grant`（`p2_users.py:20-26`）。但見待確認 Q1 |
| §2.2 列表、建立、重設、停用／啟用、AD 無密碼操作 | 符合 | 同上表 1、2、3、9、10 |
| §2.2 全域角色四種、專案 owner／operator／viewer | 符合 | `users.py:14,86,103` |
| §2.2 owner 管自己專案的成員 | 部分符合 | M2 |
| §2.3 `default_grants`、套用全部（二次確認、一筆彙總 audit） | 符合 | 伺服器端要求 `confirm: true`（`p2_users.py:203-204`）；AD 群組不在這次範圍 |
| §2.4 防呆 | 符合 | 見上表 6 |
| §2.4 立即撤銷 session | 符合 | 停用、重設、移除角色、移除或降級授權都有；`/events` 串流每次輪詢重查 session（`app.py:854`） |
| §2.4 檢查在 server 端、非 `user_admin` 403 | 符合 | |
| §2.4 audit（操作者、對象、前後值、時間、cid） | 符合 | 管理指令的 cid 為空（`admin.py:326`），屬預期 |
| §2.4 一次性密碼只顯示一次、不進 log | 符合 | 重設端點沒有走 idempotency，所以回應不會被存進 `engine.idempotency`；例外處理只記類別與 cid |
| §2.4 畫面不提供降低密碼長度 | 符合 | API 沒有任何參數可改 12 字元下限 |
| §2.5 API 與 `expected_version`／Idempotency-Key | 符合 | 每個寫入端點都有其一。另外多了 `POST /default-grants/apply`、`GET /projects/{id}/members`（清單），都是 ADR 文字需要的，不算超出 |

## 4. 其他檢查結果（沒有發現問題的部分）

- **注入**：所有 SQL 都用參數；搜尋用 `strpos` 而不是 `LIKE`，沒有萬用字元問題；NUL 字元在搜尋與建帳號時擋掉（`p2_users.py:39,60`）；路徑參數都先轉成 UUID。E7 沒有 LDAP filter 或檔案路徑。
- **agent token**：`_user` 一看到 Bearer 就回 401（`app.py:115-116`），所有 E7 端點與 `change-password` 都先經過它。
- **狀態碼洩漏**：非成員對別的專案一律 404（`access.require`），與既有慣例一致。
- **Migration 0024**：constraint 名稱與 0013 相符；唯讀角色只拿到不含雜湊的欄位；`user_roles` 維持不可讀；降版先撤欄位權限再刪欄位，並把無密碼、AD、待換密碼的帳號停用後才把 `password_hash` 設回 NOT NULL，順序正確。欄位名稱與契約 §3.2 一致（E4 依賴的 `auth_source`、`external_id`、`display_name`、`email`、`last_login_at` 都在）。
- **併發**：最後一位管理者用表鎖序列化；成員寫入先鎖使用者列再鎖專案列，兩位 owner 互相移除時第二筆會在重查時被擋；沒有看到鎖順序相反的路徑。
- **接口**：`apply_default_grants(conn, project_id) -> int` 簽名未變，`bind-board` 已接上；repo 內目前沒有其他建立專案的程式（`board_factory` 還是樁）。`/me` 多回的欄位齊全（`app.py:889-891`）。
- **overdesign**：除 M1 的 scrypt 摘要外沒有看到 ADR 以外的選項或抽象層。

## 5. 待確認

- **Q1　`user_admin` 可以把自己加成任何專案的 owner**（`PUT /projects/{id}/members/{自己}`，`p2_users.py:137-150` 沒有擋）。ADR §2.4 只禁止改自己的「全域角色」，但 §2.1 說這個角色「本身不帶任何專案權限」。要不要禁止自我授權，需要 owner 決定；不論如何它都能另建帳號繞過，所以這是政策問題而不是漏洞。
- **Q2　一次性密碼沒有期限**（`users.py:62-64`）。帳號沒人來換的話，那組密碼永久有效。ADR 沒有要求期限。
- **Q3　AD 帳號登入失敗比本機帳號快**（`auth.py:37-38` 不做 scrypt，是契約 §3.2 指定的）。可以從回應時間分辨某帳號是不是 AD 帳號。整合者接上 `ad_login.login` 之後 AD 那邊會有 bind 的時間，屆時再量一次。
- **Q4　管理指令 `engine-admin revoke --project-id` 不撤銷 session、也不遞增 `version`**（`admin.py:357-364`，既有程式，E7 依契約沒有動）。與 API 的行為不一致；是否要補由整合者決定。
- **Q5　帳號名稱沒有正規化**（`p2_users.py:60` 只擋空白與長度）：`Alice` 與 `alice`、前後帶空白的名稱都能各自建立。E4 的 `ad.normalize` 之後會拿名稱比對「同名本機帳號優先」，大小寫不同時會不會被當成不同人，要等 E4 接上後確認。

## 6. 結論

`changes_requested`。

必須處理：M1（密碼驗證值外洩給唯讀角色）、M2（owner 無法加成員）。
建議一併處理：m1（補整合測試）、m3、m6。其餘 minor 與待確認可以排到第二波之前。
整合測試請在修正後於真的資料庫上執行一次；這份審查沒有執行過它們。
