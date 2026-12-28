# FIX-E5 回報（E5 匯入精靈後端：審查 P2-RE5 的修正）

2026-12-26。依 `docs/dev/tickets/p2/FIX-E5.md`、`docs/dev/reviews/P2-RE5.result.md`、`docs/dev/P2-CONTRACT.md` §1 做完整張修正單。沒有 commit。

## 驗證結果（我能跑的）

| 指令 | 結果 |
|---|---|
| `pytest tests/unit tests/contract`（輸出 `.cc-dev/GREEN.txt`） | 1658 通過，**1 失敗：`tests/contract/test_engine_routes.py::test_every_served_route_is_in_the_contract`**，原因是新端點 `GET /imports/targets` 還不在 `contracts/openapi/engine-v1.yaml`（我不能改 `contracts/`）。整合者併入 `.cc-dev/openapi.yaml` 後就會通過。 |
| `pytest tests/unit/engine/test_imports.py` | 90 通過（原本 43 個，加上新的） |
| `ruff check engine runner tools tests` | 通過 |
| `mypy` | 通過（130 個檔） |
| `bash -n scripts/import-repo.sh` | 通過 |
| 整合測試 `tests/integration_p2/test_imports.py`（27 個） | **未執行**（這個環境連不到測試資料庫）；`--collect-only` 可以收集 |

RED：`.cc-dev/RED.txt`。新測試在修正前共 48 個失敗，每個都是因為要的行為還沒做（不是語法錯）。其中 `import-repo.sh` 的五個情境裡，舊腳本在 insteadOf、pushInsteadOf、global、env 四種情境**真的把 commit 推到了改寫後的本機假目的地**；pushurl 那個情境失敗，則是因為舊腳本在來源 repo 裡執行 push。

## 逐項：審查項 → 做法 → 測試 → 結果

測試名稱的註解標了 `RE5-<審查項>` 或 `I7-R<n>`。〔單〕＝`tests/unit/engine/test_imports.py`，〔整〕＝`tests/integration_p2/test_imports.py`。

| 項 | 做法 | 測試 | 結果 |
|---|---|---|---|
| 1 blocker | 測試指令只回固定白名單的工具名稱 `TEST_TOOLS`（pytest、unittest、npm test、pnpm test、yarn test、go test、cargo test、mvn、gradle、make test、dotnet test、tox、ctest、phpunit、rspec），不會回指令那一行原文。`public_assessment()` 只用已知欄位重建評估結果，**保存前**（`save_assessment`）和**回傳前**（`view`）各做一次，所以舊格式的資料列也會被清掉。Migration 0026：`revoke all … from cc_engine_ro`，再只 `grant select (id, created_by, repo_target_id, project_id, created_at, updated_at)`，不含 `assessment`、`steps`。 | 〔單〕`test_test_command_never_carries_repo_text`×3、`test_a_stored_assessment_is_cleaned_before_it_is_shown_or_saved`、`test_saving_cleans_the_result_again`、`test_migration_0026_hides_assessment_from_the_read_only_role`。〔整〕`test_a_password_in_the_ci_test_command_is_never_stored_or_shown`：在 sandbox GitLab 開一個新 project，CI 寫 `pytest -q --db-password=<秘密>`，走真的評估流程，檢查回應、清單、DB 的 `assessment`／`steps`、audit 都找不到。另有 `test_the_read_only_role_sees_no_assessment`、`test_an_older_stored_assessment_is_cleaned_when_shown` | 單：通過；整：未執行 |
| 2 blocker | `import-repo.sh` 改寫。來源 repo 只用來讀：先把 main fetch 進一個 `mktemp` 建的乾淨暫存 bare repo，再從那裡 push。所有 git／curl 子程序都經 `env -i` 執行，只帶 PATH、HOME（暫存目錄）、`GIT_CONFIG_GLOBAL=/dev/null`、`GIT_CONFIG_NOSYSTEM=1`、`GIT_TERMINAL_PROMPT=0`。目的地固定是 `https://<已驗證的 host>:<port>/<path>.git`；認證用 `http.<那個網址>/.extraHeader`，只對那個網址有效，而且從環境變數帶、不放在 argv。`protocol.allow=never` 只開 https、`http.followRedirects=false`、`core.hooksPath=/dev/null`、`--no-verify`。curl 也加了 `-q`（不讀 curlrc）、`--proto =https`、`--max-redirs 0`。Stage 改成 `CC_STAGE="${CC_STAGE:-S1}"`：明確指定但不認得的值由 `lib.sh` 拒絕；S0 雖然 `lib.sh` 認得，但不是 Engine 堆疊，也拒絕。 | 〔單〕`test_import_repo_pushes_only_to_the_sandbox_whatever_git_config_says`×5（來源 repo 的 insteadOf／pushInsteadOf／pushurl、HOME 的全域設定、繼承的 `GIT_CONFIG_PARAMETERS`）。測試用真的 git，只攔下 push：記錄 `ls-remote --get-url` 解析出的實際目的地和環境變數，再在關閉 https 的情況下真的 push，所以如果目的地被改寫成本機路徑，那個路徑真的會收到 commit。另有 `test_import_repo_refuses_an_explicit_stage_it_does_not_serve`×4（S9、PROD、s1、S0） | 通過（離線） |
| 3 | `imports.access()` 每次請求都重查：repo_admin → 全部；發起人仍有 project_creator／repo_admin，或對該專案有授權 → 全部；否則若是 fleet_admin → `fleet_view`（只有 `id`、`view`、`project_id`、`project_name`、第 6 步）；其他一律 404。清單在 SQL 裡套同樣條件，所以翻頁也正確。第 6 步 PUT 的回應同樣依呼叫者決定給哪種內容。 | 〔單〕`test_reading_rechecks_what_the_caller_may_do_now`、`test_fleet_admin_sees_only_what_step6_needs`。〔整〕`test_losing_the_role_hides_the_import_unless_still_on_the_project`、`test_fleet_admin_gets_only_what_step6_needs` | 單：通過；整：未執行 |
| 4 | 新端點 `GET /imports/targets`（限 project_creator 或 repo_admin，否則 403）。只回 `id、connection_name、project_path、gitlab_project_id、selectable、reason、checked_at`。 | 〔單〕`test_target_choice_has_only_what_choosing_needs`。〔整〕`test_a_new_project_creator_finds_the_target_without_knowing_its_id`（outsider 只有 project_creator，target id 從清單取得），R1 測試另外確認 viewer／operator 是 403、agent token 是 401／403 | 單：通過；整：未執行 |
| 6 | 先檢查 `list_mapping` 的形狀（400），才碰看板。接著讀呼叫者的 `engine.users.planka_user_id`；用 service user 讀看板，檢查 `included.boardMemberships` 裡有沒有這個人、角色是否為 `editor`。沒綁定 Planka 身分、不是成員、只有 viewer 權限、看板不存在、service user 看不到，一律回同一個 409 `board_not_available`（訊息相同；details 只回傳呼叫者自己送來的 board_id）。 | 〔單〕`test_mapping_shape_is_checked_without_the_board`、`test_only_an_editor_of_the_board_may_bind_it_and_every_refusal_looks_the_same`。〔整〕`test_an_existing_board_needs_an_editor_and_every_refusal_looks_the_same` | 單：通過；整：未執行 |
| 7 | 第 7 步讀 E3 提案的狀態，分成 `requested`／`planning`（有進行中的 attempt）／`needs_input`／`failed`／`drafted`（提案狀態是 `drafted` 或 `created`），**只有 drafted 才算完成**，並回傳 `revision_id`。專案沒有可接工的 `plan` agent 時，`plan_agent_available=false` 並附提示。失敗後選 ai 會發新的請求，選 self 直接完成；起草還在進行時選 self 回 409 `spec_draft_in_progress`，再選一次 ai 則回同一筆請求。 | 〔單〕`test_ai_draft_is_done_only_when_the_draft_exists`、`test_no_plan_agent_is_pointed_out`、`test_step7_after_a_failed_draft_ask_again_or_write_it_yourself`、`test_step7_cannot_switch_to_self_while_the_ai_is_still_drafting`。〔整〕`test_first_spec_ai_is_done_only_when_a_plan_agent_drafted_it`：plan agent 由第 6 步指派，實際領取並交回，再查草稿版本的 `author_kind=agent`、`author_agent_id`，並確認 DB 裡 request_id 對應的提案屬於這個專案、提案人是匯入者（固定假 ID 過不了這關）。另有 `test_a_failed_draft_can_be_asked_again_or_written_by_hand` | 單：通過；整：未執行 |
| 8 | 評估分兩段交易。`begin_assessment` 確認 target 仍可選，並發一張票 `{seq, target_version}`（seq 存在 `steps.assess_seq`）。`save_assessment` 鎖住匯入列，並以 `for share` 鎖 target 列；如果 seq 已被更新的評估取代 → 409 `assessment_superseded`；如果 target 版本變了或已不可選 → 409 `target_changed`。兩種情況都不保存。 | 〔單〕`test_assessment_ticket_refuses_a_target_that_cannot_be_chosen`、`test_a_stale_assessment_is_dropped_with_409`。〔整〕`test_a_check_voided_after_start_blocks_binding_and_assessment` | 單：通過；整：未執行 |
| 9 | 缺少能力只算可接工的 agent（狀態不在 `fleet.HELD` 裡）。回傳分成 `assigned_agents`（每個帶 `state`、`available`）和 `available_agents`。 | 〔單〕`test_only_agents_that_can_take_work_count`×4。〔整〕R7 測試最後停用一個 agent 再重讀 | 單：通過；整：未執行 |
| 10 | 先取 `pg_advisory_xact_lock('board:<id>')` 讓同一看板的綁定排隊；寫入包在 savepoint 裡，萬一撞到 `UniqueViolation` 也轉成 409 `board_already_bound`。 | 〔單〕`test_a_board_taken_meanwhile_is_409_not_500`。〔整〕`test_two_imports_racing_for_one_board_get_200_and_409`（兩個執行緒同時送） | 單：通過；整：未執行 |
| 11 | 未合併 MR 改成翻頁計算真正的總數：每頁 100 筆，最多 100 頁；超過時 detail 寫「至少 N」。匯入清單改成游標分頁，依 `(created_at desc, id desc)` 排序，加 `cursor`、`limit`（1–100，預設 50）參數，回應多 `next_cursor`。Migration 加了對應索引。 | 〔單〕`test_open_merge_requests_are_the_real_total`×3、`test_list_cursor_round_trip_and_bad_cursor`。〔整〕`test_the_list_pages_with_a_cursor` | 單：通過；整：未執行 |
| 12 | 測試指令只從 CI 的 `script`／`before_script`／`after_script` 找（行內、flow list、block list、block scalar 都支援），並去掉 `#` 註解。說明文字、variables 不算。 | 〔單〕`test_test_command_detection`：新增 5 個反例、4 個正例 | 通過 |
| 測試缺口 | 開始後檢查失效、新增另一位 owner 與改角色、停用 agent 後重讀、R8 整合測試能分辨固定假 ID | 〔整〕`test_a_check_voided_after_start_blocks_binding_and_assessment`、`test_a_second_owner_and_a_changed_role`、R7 測試結尾、`test_first_spec_ai_is_done_only_when_a_plan_agent_drafted_it` | 未執行 |
| 整合者補充：待確認 1 | 第 1 步改成只看「連線類」項目（見下方判斷 1）；`main_protected`、`ci` 等只擋第 4 步：第 4 步狀態 `blocked`、code `target_not_checked`，原因列出沒通過的項目。第 4 步仍走 `repos.bind(require_check=True)`。`repos.py`、`repo_check.py` 沒改。 | 〔單〕`test_a_target_is_selectable_once_the_connection_items_passed`、`test_step4_shows_why_binding_waits_for_a_full_check`。〔整〕`test_a_repo_without_ci_can_be_imported_and_only_binding_waits` | 單：通過；整：未執行 |
| 整合者補充：待確認 2 | 第 5、6 步回應加上 `additive_only: true` | 〔單〕`test_grants_and_agents_say_they_only_add`；〔整〕`test_grants_take_effect`、`test_a_second_owner_and_a_changed_role` | 單：通過；整：未執行 |
| 審查項 5 | 照整合者說明，屬於 E3 的 `board_factory`，**這次沒有處理** | — | — |

原有測試的調整，都是行為依修正單改變，沒有弱化：
- 測試指令的期望值 `pytest -q` → `pytest`、`go test ./...` → `go test`（第 1 項）。
- 既有看板的 409 code `board_not_visible` → `board_not_available`，而且改由有 Planka 身分的 operator 匯入（第 6 項）。
- 第 7 步選 ai 後的狀態從 done 改成 todo＋`spec_state`（第 7 項）。七步走完的測試第 7 步改選 self；AI 路徑由新的整合測試涵蓋。
- 原單元測試在 ai 重複請求前補了提案狀態。

## 改了哪些檔（都在 E5 擁有範圍）
- `engine/cc_engine/domain/imports.py`
- `engine/cc_engine/api/p2_imports.py`
- `engine/cc_engine/db/migrations/versions/0026_p2_imports.py`
- `scripts/import-repo.sh`
- `tests/unit/engine/test_imports.py`
- `tests/integration_p2/test_imports.py`
- `.cc-dev/`：`RED.txt`、`GREEN.txt`、`openapi.yaml`、`REPORT.md`

## API 形狀（新增或改動；完整定義見 `.cc-dev/openapi.yaml`）
- `GET /imports?cursor=&limit=` → `{items: ProjectImport[], next_cursor: string|null}`。無效的 cursor、或 limit 不在 1–100 → 400。
- `GET /imports/targets` → `{items: [{id, connection_name, project_path, gitlab_project_id, selectable, reason, checked_at}]}`。非 project_creator／repo_admin → 403。
- `GET /imports/{id}`、`PUT /imports/{id}/agents` 回傳以下兩種之一：
  - `ProjectImport`：`view: "full"`，`repo_target` 多一個 `selectable`，`assessment` 已清理過。
  - `{id, view: "fleet_admin", project_id, project_name, steps: [第 6 步]}`。
- 步驟物件新增的欄位：
  - 第 4 步：code 可能是 `target_not_checked`。
  - 第 5、6 步：`additive_only`。
  - 第 6 步：`assigned_agents[]`、`available_agents[]`，每個 agent 是 `{id, unix_user, capabilities, state, available}`；**原本的 `agents` 欄位已改名**。
  - 第 7 步：`spec_state`、`revision_id`、`plan_agent_available`、`hint`；code 可能是 `spec_requested`、`spec_planning`、`spec_needs_input`、`spec_failed`。
- 新的 409 code：
  - `POST /assess`：`target_not_checked`、`target_changed`、`assessment_superseded`。
  - `PUT /board`：`board_not_available`。
  - `PUT /spec`：`spec_draft_in_progress`。

## 需要整合者配合
1. **併入 `.cc-dev/openapi.yaml`**。在那之前 `test_every_served_route_is_in_the_contract` 會失敗（只差 `get /imports/targets`）。原本的 `ImportStep.agents` 已改成 `assigned_agents`／`available_agents`，第二波畫面要照新欄位做。
2. **Migration 0026 內容改了**（新增 revoke／欄位 grant、分頁索引，沒有改欄位）。測試資料庫如果已經跑過舊版 0026，需要擇一處理：
   - 降版到 0025 再升回來。這會連帶移除 0027 notion、0028 ad 的資料，只適合測試環境。
   - 手動執行這三行：`revoke all on engine.project_imports from cc_engine_ro; grant select (id, created_by, repo_target_id, project_id, created_at, updated_at) on engine.project_imports to cc_engine_ro; create index project_imports_page on engine.project_imports (created_at desc, id desc);`
   
   舊資料列裡的評估原文，程式在回傳和重新保存時都會清掉，但**已經存在資料庫裡的舊值不會被改寫**。表是 0026 自己建的，所以重新跑過 0026 就沒有舊資料；如果只手動補 grant，建議也執行 `update engine.project_imports set assessment = null;` 清掉舊評估（第 2 步會回到 todo，重新評估即可）。
3. **整合測試要在完整堆疊上跑**。`test_a_password_in_the_ci_test_command_is_never_stored_or_shown` 會用 sandbox root token 在 `cc-sandbox` group 下新增一個 GitLab project，並把它加成 repo target。兩個 AI 起草的整合測試會把「狀態為 planning、還沒有專案」的其他遺留提案標成 failed（reason `i7-test-cleanup`），否則任何 plan agent 都會先領到那些遺留工作。只會發生在測試堆疊。
4. 審查項 5（Planka 建到一半失敗後重跑會重建看板）留給 E3 的修正單。

## 不確定時做的判斷（都選比較保守的做法）
1. **「連線類」檢查項目＝`secrets`、`tls`、`token`、`project`**（`repos.run_check` 的 secrets 加上 `repo_check.ORDER` 的前三項），依整合者說的「連線、認證、專案存在」。`permission`（broker 是否 Maintainer）、`main_protected`、`webhook`、`ci` 只擋第 4 步。整份 `last_check.ok=true` 也算可選。另外，`repo_check` 在 `project` 失敗時會直接停下，後面各項都是 skipped，所以不會出現「project 失敗但後面項目通過」的組合。
2. **「可接工」＝狀態不在 `fleet.HELD`**（draining、disabled、quarantined、auth_required）。`fleet.assignment_reasons` 只排除 disabled／draining，我多排除了 quarantined、auth_required。offline、busy 仍算可接工，因為它們回來就會接工，而且指派資格本來就和是否在線無關。
3. 看板權限**只認看板成員且角色為 `editor`**；Planka 的專案管理者如果不是看板成員，不算。
4. 發起人失去資格後，**讀取**回 404。**執行步驟**則照舊回 403：原有測試要求 403，而且發起人本來就知道這筆匯入存在。
5. AI 起草還在進行時改選「我自己寫」→ 409（不讓兩份草稿互相競爭）。如果先選了「我自己寫」再改選 AI，照原行為會發出請求。找不到對應的提案時當作失敗，可以重新請求。
6. 測試指令**只從 CI 的 script 段落找**，不追 `include:`／`extends` 引用的模板。如果測試指令放在模板裡，會顯示「找不到測試指令」；這項不擋流程，只會建議第一個任務補 CI。
7. MR 總數最多翻 100 頁（10,000 筆），超過就寫「至少」，避免對 GitLab 送出沒有上限的請求。沒有用總數標頭，因為 `git_gitlab.GitLabClient.request` 不回傳標頭，而那個檔不是我的。
8. `limit` 參數是為了讓清單分頁可以測試而加的最小選項（預設 50，上限 100）。
9. 評估序號放在 `steps.assess_seq`（jsonb），不另加欄位，減少 migration 的變動。唯讀角色看不到 `steps`；這欄本身不含 repo 內容，不給它是比較保守的做法。
10. `import-repo.sh` 從來源 repo fetch 時，git 仍會在來源目錄執行 upload-pack。git 只從受保護的設定檔讀 `uploadpack.packObjectsHook`，所以來源 repo 的設定不能藉此執行指令；推送目的地與認證和來源 repo 完全無關。

## 對 ADR 的疑問
- 契約 I7-R2 寫「第 1 步只能選檢查通過的 repo target」，但 ADR-0024 §2.1 說評估不合格不擋匯入。這次照整合者建議放寬成只看連線類項目，請整合者確認這樣符合 ADR 的本意。
- ADR 沒有定義第 5、6 步取消勾選的語意。目前維持只增不減，回應附 `additive_only: true`。
