# FIX-E7 修正回報

已依修正單完成 M1、M2、m1–m7、表 3／10／11／12 缺口與 Q5。未 commit。工作樹與 Git HEAD 根目錄都沒有契約指定的 AGENTS.md，依 P2-CONTRACT、ADR-0026、PHASE2-SUMMARY、P2-RE7.result 與 FIX-E7 執行。

## 驗收對照

下表單元測試均通過。整合測試均已寫入 tests/integration_p2/test_users.py，依契約 §1 未執行，需整合者以隔離測試資料庫執行。單元測試使用假連線及記憶體 SQLite，未驗證 PostgreSQL 實際鎖競爭。

| U7 | 單元通過 | 整合未執行 |
|---|---|---|
| R1 | test_username_whitespace、test_create_metadata | test_access（含大小寫衝突）、test_search_and_replay |
| R2 | test_login_rechecks_after_verification | test_access |
| R3 | test_reset_audit、test_password_gate、test_planka_password_gate、test_ad_change_password | test_reset（含舊密碼錯、相同、過短及失敗後仍受限） |
| R4 | test_admin_check_before_payload、test_change_password_rejects_agent、test_admin_revoked_during_lock（8 種寫入） | test_permissions |
| R5 | test_exact_member_lookup、test_owner_losing_authority_while_waiting、test_disabled_owner_does_not_count | test_permissions（owner 先查名稱，使用回傳 id 與版本加人，再驗角色、跨專案拒絕與停用 owner） |
| R6 | test_last_admin_cannot_be_revoked_even_by_cli | test_last_admin_cli、test_permissions |
| R7 | — | test_access |
| R8 | — | test_defaults（含清除回填授權） |
| R9 | test_ad_never_checks_local_hash、test_ad_change_password | test_ad_and_pages |
| R10 | — | test_access、test_ad_and_pages、test_search_and_replay（顯示名稱與 Email） |
| R11 | test_create_metadata、test_reset_audit | test_access、test_reset、test_defaults（建立及刪除各一筆，含前後值）、test_search_and_replay |
| R12 | test_stale_write（經 PATCH 驗證 409 version_conflict、確實鎖列且全程只有 SELECT） | test_reset |

## 改動與 API

- engine/cc_engine/api/p2_users.py 處理 M1、M2、m2、m5、Q5。管理寫入取得冪等鎖、帳號名稱鎖或目標使用者列鎖後重驗 session 與權限。建立 audit 保留帳號與有提供的顯示名稱，不寫 Email。
- engine/cc_engine/domain/users.py 的最後 owner 判斷排除已停用帳號（m3）。engine/cc_engine/adapters/planka/sync.py 僅變更拖卡和留言兩處認人 SQL（m4）。
- engine/cc_engine/auth.py 先無鎖驗證，再鎖定同一帳號並核對 id、來源、停用狀態與儲存的密碼雜湊，一致才更新登入時間及建立 session（m7）。
- tests/unit/engine/test_users.py、tests/integration_p2/test_users.py 見上表。m1 透過 engine-admin.sh revoke 驗證退出碼、拒絕原因及角色仍存在。m6 在 fixture 的 finally 依新建帳號 UUID 刪除所有專案授權。
- 以下路徑前綴為 /api/v1。請合併 .cc-dev/openapi.yaml 的兩個 path，凍結契約與 migration 未動。
- POST /users 需要 Idempotency-Key，JSON 必填 username、password，選填 display_name、email。201 回傳 {id, version}。首尾空白回 400，依 PostgreSQL lower 比對已有帳號，衝突回 409。不同 key 由小寫名稱的交易鎖序列化。摘要只含非密碼欄位，同 key 只換有效密碼會回放第一次結果，不會改密碼。既有帳號與歷史紀錄不動，舊格式摘要的 key 重送可能回 409。
- GET /projects/{project_id}/members?username=完整帳號 限該專案 owner 或 user_admin。200 回傳 {items: [{user_id, username, display_name, version, role}]}。區分大小寫，未授權成員的 role 為 null，查無帳號時 items 為空陣列。省略 username 仍列目前成員。PUT /projects/{project_id}/members/{user_id} 沿用 {expected_version, role}，200 回 {version, role}。

## 整合與保守選擇

請在同一測試堆疊循序執行 E7 整合案例。CLI 案例使用現有唯一有效管理者，若沒有才暫授 operator 並還原。若有效管理者超過一位會明確失敗，以免改動其他管理者。全專案套用會執行堆疊所有預設規則，請使用隔離資料。Q5 限本機建立 API，CLI 與 AD 建帳未改。依補充保留 Q1 自我授權、Q2 一次性密碼期限給 owner，Q3 待 AD 接入再量，Q4 保留既有 CLI 行為。無新增 ADR 疑問。

## 驗證紀錄

- .cc-dev/RED.txt 記錄摘要、Email、空白、權限競態、登入、成員查詢、最後 owner 與兩條 Planka 路徑在修正前失敗。既有功能的覆蓋缺口補測即通過，資料庫專屬案例未跑 RED。
- .cc-dev/GREEN.txt 記錄 E7 單元 44 項通過。Ruff 通過，mypy 125 個來源檔通過，git diff --check、整合檔語法與 OpenAPI YAML 解析通過。
- 全部 tests/unit 與 tests/contract 共 1473 通過、1 個棄用警告、2 個 setup 錯誤。原始 pytest 在 TestClient 等待事件迴圈時停滯（insights.txt）。完整重跑由程序內 asyncio policy 每 50 ms 喚醒一次，未變更套件、測試或斷言，結果見 heartbeat.txt。兩個 test_netproxy.py 案例建立本機 socket 時被沙箱拒絕（PermissionError，proxy.txt）。沙箱外重跑的核准請求失敗，需整合者在可使用 loopback 的環境複驗。回歸產生的 work/ 暫存檔移至 .cc-dev/runner-output/。
