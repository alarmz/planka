# FIX-E4 回報：E4（F4 AD 登入後端與測試 LDAP）審查後的修正

依據：`docs/dev/tickets/p2/FIX-E4.md`、`docs/dev/reviews/P2-RE4.result.md`、`docs/dev/P2-CONTRACT.md` §1、ADR-0023。
未 commit。RED 輸出在 `.cc-dev/RED.txt`（88 failed、8 errors），GREEN 在 `.cc-dev/GREEN.txt`。

## 1. 結果總覽

| 驗證 | 結果 |
|---|---|
| `pytest tests/unit tests/contract` | **1711 passed** |
| 其中 E4 三個檔（`test_ad.py`、`test_ad_login.py`、`test_auth_ad.py`） | **193 passed**（修正前 125） |
| `ruff check engine runner tools tests` | 通過 |
| `mypy` | 通過（130 個檔） |
| `tests/integration_p2/test_ad_login.py` | **未執行**（15 個案例可收集；我的環境連不到測試資料庫與 Docker） |
| 測試 LDAP 映像檔的 build 與 healthcheck | **未執行**（沒有 Docker）；只用單元測試固定路徑存在 |

沒有刪測試、沒有 skip／xfail。改動過的既有斷言只有三處，都是變嚴：
`test_tls_wrap_uses_the_verifying_context_with_the_server_name`（假 socket 由字串改成物件，多驗 handshake 逾時）、
`test_passwords_are_not_stored_returned_or_logged` 結尾的恆真斷言（見 §2 R10）、整合測試（見 §2 第 8、9、11、12 項）。

## 2. 逐項對應

| 修正單項目 | 做了什麼 | 測試 | 結果 |
|---|---|---|---|
| 2 compose 能 build | `deploy/s1/ldap/compose.yml` 的 build context 改成 `./ldap`（以第一個 compose 檔所在的 `deploy/s1` 為基準），`dockerfile: Dockerfile` 相對於 context | `test_ad.py::test_overlay_build_paths_exist_from_the_first_compose_file`：確認 `ldap-up.sh` 先傳 S1 compose 再傳 overlay、context 與 Dockerfile 真的存在、Dockerfile 每個 `COPY` 來源都在 context 裡、overlay 沒有其他相對路徑 | 通過；實際 build 未執行 |
| 5 截斷的搜尋 | 只有結果碼 0 算完整。3／4／11（time、size、admin limit）→ 新例外 `ad.SearchIncomplete`（`AdUnavailable` 的子類）。登入 → `None`，不對那一筆送使用者密碼；探測 → search `fail`、detail `incomplete`；`lookup`／`recheck` → 當成「無法確認」續用。其他非 0 結果碼仍是 `AdUnavailable("search")` | `test_adapter_reports_a_truncated_search[3,4,11]`（一筆 entry 加結果碼）、`test_adapter_reports_other_search_failures_as_unavailable`、`test_truncated_search_refuses_the_login_without_sending_the_password`、`test_truncated_search_fails_the_connection_test`、`test_truncated_search_is_cannot_confirm_for_a_lookup`；`test_ad_login.py::test_recheck_keeps_the_session_when_the_search_was_cut_short`、`test_login_is_refused_when_the_search_was_cut_short` | 通過 |
| 6 共用截止時間 | 一次登入、一次重查、一次探測各有一個單調時鐘的截止時間（`min(timeout_s, 10)` 秒）。每個階段只拿剩下的時間；呼叫端在截止時間一到就不再等（涵蓋沒有逾時參數的名稱解析） | `test_stages_that_each_stay_under_the_timeout_still_share_it`（6 秒＋6 秒的分段延遲）、`test_a_login_inside_the_budget_succeeds`、`test_budget_is_spent_before_the_search`、`test_configured_timeout_is_capped_for_the_whole_login`、`test_default_factory_gives_each_stage_only_what_is_left`、`test_no_connection_is_opened_after_the_deadline`、`test_a_stage_that_never_returns_is_given_up_at_the_deadline`、`test_connection_test_shares_one_deadline`、`test_lookup_shares_one_deadline`；整合 `test_d7_003…` 加一段「本機只接受 TCP、不回應 TLS」的實測 | 單元通過；整合未執行 |
| 7 併發 | 第一次登入的 INSERT 沒插入時，依 objectGUID 重新鎖定讀取，再照已知帳號檢查來源、停用、名稱。改名的 UPDATE 包在 savepoint，撞到唯一鍵就保留舊名稱 | `test_simultaneous_first_logins_of_one_account_both_succeed_with_one_row`、`test_losing_the_insert_to_someone_else_with_that_name_is_a_refusal`、`test_row_found_after_a_lost_insert_is_checked_like_any_known_row`、`test_rename_onto_a_local_name_created_meanwhile_keeps_the_old_name`、`test_a_row_that_is_not_an_ad_account_is_never_returned_by_object_guid`；整合 `test_d7_001_simultaneous_first_logins_make_one_user`（6 個同時登入） | 單元通過；整合未執行 |
| 8 整合測試只清自己的資料 | 追蹤本次建立的使用者 id（本機帳號用 `ensure-user` 回傳的 id；AD 帳號用「測試前不存在、帶種子 objectGUID」的列），清理只針對這些 id。同名本機帳號改用隨機名稱並把目錄帳號改名過去，不再碰 `carol`。每個測試前後比對所有既有帳號，有變動就失敗 | `directory` fixture、`Created`、`test_d7_005…` | 未執行 |
| 9 權限測試 | agent 改用只有 `plan` 能力註冊（CLI 接受沒有專案）；加「有效的管理員 cookie 同時帶 Bearer → 401／403，拿掉 Bearer 仍是 200」；測試結束把這個 agent 設為 `disabled` | `test_settings_page_is_for_user_admin_only` | 未執行 |
| 11 密碼不進程序參數 | 密碼不再當 psql 變數傳。改成把欄位讀進測試程序內比對；斷言只比較 `{位置: 筆數}`，失敗訊息不會印出密碼或被搜尋的內容 | `leaks()`、`column()`、`test_d7_006…` 與設定頁、探測兩個案例 | 未執行 |
| 12 D7-001 格式 | 查詢改用 `case when password_hash is null then 't' else 'f' end` | `user_rows()` | 未執行 |
| 13 密碼檔 | `_read_bind_password` 一次開檔同時得到狀態與內容，設定頁與 bind 都用它。空檔與只有換行的檔是 `missing`；只去掉結尾的 `\r`、`\n`，前後空白保留 | `test_password_file_state_is_what_the_bind_uses`（7 種）、`test_password_file_the_engine_may_not_read`、`test_only_the_line_ending_is_removed_from_the_password`（4 種）、`test_password_file_swapped_for_a_link_is_never_followed`；整合加 `empty`、`newline_only` | 單元通過；整合未執行 |
| ADR §2.6 | 見 §3 | `test_ad_login.py` 的 `ADR-0023 §2.6` 區段共 21 個案例；整合 `test_ad_user_is_bound_to_the_planka_user_with_the_same_email` | 單元通過；整合未執行 |
| R10 恆真斷言 | 換成四個有效斷言：回傳列是 alice 的 objectGUID、被檢查的內容裡沒有 bob 的 GUID、確實含有 INSERT 與離線錯誤、只建立一列且沒有雜湊 | `test_passwords_are_not_stored_returned_or_logged` | 通過 |
| R12 audit | 用回應的 `X-Correlation-Id` 查，只算這一次請求：成功一筆 `ok`、失敗一筆 `failed`、400 沒有任何一筆 | `test_connection_test_reports_each_step` | 未執行 |
| 顯示名稱（整合者建議） | 有 `displayName` 就用，沒有或只有空白才用「名 姓」 | `test_display_name_attribute_wins_over_given_name_and_surname` | 通過 |

另外照審查表 R13 的缺口，把空密碼放進 D7-002 的同一組比較（狀態、代碼、訊息都要相同）。

## 3. ADR-0023 §2.6：同 Email 自動對應 Planka 身分

`ad_login.login(conn, settings, username, password, connect=..., planka_ids=None)`，多一個可注入的參數：

- `planka_ids(email) -> list[str]`：回傳 Email 相同（不分大小寫）的 Planka 使用者 id。
- 預設實作 `ad_login.planka_ids_by_email`：用 `config.from_env()` 的 Planka URL 與 service user 的 API key，`GET /api/users`，逾時 3 秒。只讀，不寫 Planka。URL 或 key 沒設定就不問。
- 只在以下條件都成立時寫入 `engine.users.planka_user_id`：AD 登入成功、有 Email、這個帳號還沒綁定、Planka 剛好一位、而且沒有別的帳號綁那個 Planka 身分。寫入時用同一句 UPDATE 再確認一次，並寫一筆 audit（`user.link_planka`，`user:<id>`）。
- Planka 回錯誤、連不上、回傳格式不對：只記一行 warning（只有例外類別名稱），登入照常成功。
- Planka 是在鎖定任何資料列之前問的；確定不會成功的登入（密碼錯、同名本機帳號、本機停用、未開自動建立）不會問。

**`auth.py`、`api/app.py` 不用改**：整合者現在的呼叫 `ad_login.login(conn, ad_settings, username, password)` 會直接用預設實作。

## 4. 改了哪些檔

- `engine/cc_engine/domain/ad.py`
- `engine/cc_engine/domain/ad_login.py`
- `deploy/s1/ldap/compose.yml`
- `tests/unit/engine/test_ad.py`、`tests/unit/engine/test_ad_login.py`
- `tests/integration_p2/test_ad_login.py`
- `.cc-dev/openapi.yaml`（片段）

`api/p2_auth.py`、migration、`scripts/ldap-up.sh`、其他 LDAP 檔沒有改。沒有動 `contracts/`、`auth.py`、`api/app.py`、`tools/`。

## 5. API 形狀

沒有新端點，請求與回應的形狀不變。唯一看得到的差異是 `POST /settings/auth/test` 的 `steps[].detail` 多兩個值：

- `timeout`：三步共用的截止時間在這一步用完（任何一步都可能出現）。
- `incomplete`：搜尋被伺服器截斷（只出現在 search）。

片段與建議的說明文字在 `.cc-dev/openapi.yaml`。第二波畫面若把 detail 對應成中文，請加這兩個值。

## 6. 需要整合者處理或確認

1. **實際執行整合測試與 build**。`scripts/ldap-up.sh` 之後跑 `tests/integration_p2/test_ad_login.py`。
2. **Planka service user 能不能列出別人的 Email，我無法確認**（不能讀工作目錄以外的 Planka 原始碼，也沒有可用的 Planka）。如果 `GET /api/users` 對 service user 回 403 或不帶 `email`，預設對應就什麼都不會做，登入不受影響。整合測試 `test_ad_user_is_bound_to_the_planka_user_with_the_same_email` 會直接驗出來；不通過的話需要決定 service user 的權限或改用別的查詢方式。
3. **對應的 audit 沒有 correlation id**（`ad_login.login` 拿不到 `request.state.cid`，寫 `NULL`）。若要帶上，需要 `auth.login` 多傳一個參數，我再加。
4. **Planka 查詢發生在登入的交易裡**（鎖定之前），帳號還沒綁定又有 Email 時，每次登入最多多等 3 秒。
5. **D7-002 的 NUL 案例**仍期待 401，要等審查項 3（`api/app.py` 的 audit 不寫入含 NUL 的帳號）完成才會過。
6. **整合測試遇到殘留資料會直接失敗、不清理**：如果 `engine.users` 已經有帶種子 objectGUID 的列，或名字是 `alice`／`bob`／`carol`／`dora`／`erin` 的帳號，`directory` fixture 會報筆數並停下來。這是照「不動不是自己建立的資料」做的最保守選擇；只有測試程序被強制中斷才會留下這種列，要手動處理或換乾淨的資料庫。
7. OpenAPI 的 detail 說明併入（§5）。

## 7. 我做的決定與沒做的事

- **截斷時登入回 `None`（當成帳號或密碼錯誤），不是「AD 無法連線」**，照修正單寫的「登入拒絕」。副作用：同名帳號有三筆以上時，探測顯示 `incomplete` 而不是 `ambiguous`（因為只要求最多兩筆，第三筆會讓伺服器回 size limit）。
- **截止時間的做法**：`AdSettings` 多一個 `deadline` 欄位（不是設定，`settings_from_env` 不會填），由 `_bounded` 放進交給單次操作的那份設定。這樣 `connect(settings, bind_dn, password)` 的簽名不用變。整個操作在一條背景執行緒裡跑，呼叫端最多等到截止時間；被放棄的執行緒會在下一個階段或 socket 逾時自己結束。DNS 一直不回的話，每次登入會留下一條等待中的執行緒，沒有另外設上限。
- **沒有讀 `ldap3` 的原始碼**（`.venv` 指到工作目錄以外，讀取被擋）。所以逾時不依賴它的內部行為：給 `ldap3` 的 `connect_timeout`、`receive_timeout`、`time_limit` 是剩餘秒數無條件進位的整數，另外在 handshake、bind、search 之前自己對 socket 設精確的剩餘時間。真實 socket 上的行為只有整合測試 D7-003 能驗，未執行。
- **密碼檔**：Engine 讀不到（權限不足）算 `bad_mode`；不是 UTF-8 算 `missing`。開檔用 `O_NOFOLLOW`，狀態看的是開到的那個檔。
- **改名撞到同時建立的本機帳號**：照修正單保留舊名稱並讓登入成功。注意這和非競爭情況不同：本機帳號先存在時，用那個名稱登入一律走本機驗證（AD 不接手）。
- **依 objectGUID 找到的列如果不是 `auth_source = 'ad'`**，登入拒絕。
- `displayName` 的屬性名稱是寫死的，沒有加設定。沒有改種子 LDIF。
- **沒做**：審查 §2.3 建議的「並行請求用條件更新協調重查」（修正單沒列）；設定頁的憑證到期日查詢（`_peer_not_after`）沒有納入共用截止時間，它不是登入流程；`0028_p2_ad.py` 裡過時的註解沒動（既有 migration 不改）。
- 契約 §1 要讀的 `AGENTS.md` 在工作樹的 `command-center/` 與 repo 根目錄都找不到，沒有讀到。
