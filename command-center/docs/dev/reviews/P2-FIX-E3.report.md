# FIX-E3 開發回報 · 2026-12-26

已讀 FIX-E3、P2-RE3 全文、P2-CONTRACT、ADR-0022、PHASE2-SUMMARY。此工作樹根目錄沒有 AGENTS.md，依票單、契約及 ADR 執行。沒有 commit，未修改 contracts、catalog、其他包或既有 migration。RED.txt、GREEN.txt 收錄分工與主線的測試紀錄，openapi.yaml 為待合併片段。

## 修正及驗證

下列單元測試均通過。所有整合案例均已寫入 tests/integration_p2/test_planning.py，依契約未執行。未連真實 Planka、PostgreSQL 或模型。

|項目|結果與測試|
|---|---|
|M1、G7-R2|test_plan_success_during_silent_provider 驗證無輸出也每 60 秒送無內容 progress，結束時先等執行緒退出。test_plan_question 驗證提問。整合 test_creation、test_question_and_lease 未執行。|
|M2、m9、G7-R10|test_allowed_read_commands、test_explicit_writes、test_read_only、test_plan_mutation、test_repo_metadata_change_rejected。命令判斷只辨識常見明確寫入，記錄原因，不記內容。沙箱與事後 workspace 檢查為主要防線，指令解析不保證辨識任意 shell 語法。|
|M3、G7-R11|test_spec_language_is_safe、test_reject_before_save、test_no_raw_secret、test_stream_rejects_intermediate_secret。使用既有 token／私鑰等高信心樣式，允許一般規格文字。整合 test_draft 未執行。|
|M4、G7-R9|test_reject_proposer 覆蓋五種狀態及 audit，test_rejection_survives_late_finish 防止遲到結果重啟。整合 test_creator_reject、test_initiative、test_retry、test_owner_question、test_reject_after_lease_loss 未執行，含名額釋放、指定 owner、提案人、全域角色、版本衝突。|
|M5|test_dev_suggestion_instructions、test_suggest_event。只在 dev 提示加單獨 JSON 建議格式和人受理後才開始的說明。|
|m1、m2|test_recovery_tree_unclear、test_expiry_alerts_fleet。租約過期開帶 agent 的 recovery attention，收到回報才結案。reject 終止提案，仍保留追蹤未確認停止的程序，未清乾淨仍隔離 agent。整合 test_reject_after_lease_loss 未執行。|
|m3、m7|test_blocked_instructions_close_attempt、test_engine_already_failed_instructions。新專案失敗通知只連 attempt，不連 project 或 agent，既有 fleet ACL 僅讓 fleet_admin 看見。整合 test_retry、test_blocked_instructions_are_terminal 未執行。|
|m4、Q2、G7-R12|test_template_and_replay、test_lost_board_response_then_renamed_retry 以 SQLite 實際執行同 key 查詢與插入，獨立資料庫保存進度。涵蓋專案、看板、欄回應遺失、回應截斷、外層回滾、改名重試、六欄、預設授權、已綁定及未綁定成員、service editor。|
|m5|test_downgrade_cleans_only_plan_attempts 以 SQLite 開啟 FK 執行 0025 的清理 SQL，驗證保留 dev。完整 PostgreSQL upgrade/downgrade 未執行。|
|m8、G7-R13|test_hidden_decision 驗證不可見回 404。整合 test_creation、test_creator_reject 未執行。|
|G7-R1、R4、R6、R7|整合 test_creation 未執行，含建立權限、重按、agent token、核准及 materialize。|
|G7-R3、R5|test_validation、test_failed_attempt_cannot_save_even_a_valid_document、test_planning_prompt_includes_feedback。整合 test_retry 未執行。|
|G7-R8、§2.4|整合 test_draft、test_owner_question、test_initiative 未執行，含 requires_owner、改派、owner_required、留言與核准版保留。|

## API 和決策

- POST /api/v1/proposals/{proposalId}/reject 使用 session，請求 `{"expected_version":3}`，200 回完整 ProjectProposal，含 `{"status":"rejected","version":4}`。pending、planning、awaiting_owner、needs_input、failed 可終止，仍須符合單筆可見權限。不可見 404，可見但無動作權限 403，版本或狀態不符 409。寫 proposal.reject audit。排除 rejected 名額，進行中的 attempt 下 cancel。
- POST /api/v1/attempts/{attemptId}/instructions 沿用 epoch 和 fencing_token。正常回 PlanningInstructions。指示遭拒時回 200 和 `{"stage_kind":"plan","failure_class":"secret_detected"}`，以便交易提交失敗原因、結束 attempt 並釋放 lease。其他原因包括 project_access_denied、attachment_unavailable、proposer_unavailable、artifact_tampered、unsupported_type。已拒絕的提案回 cancel。runner 不呼叫模型或再送 finish。原有 fencing 錯誤不變。
- 同一提案的人工作業用交易級 advisory lock 串行，create 不持有提案列鎖呼叫 Planka。建板沿用同 key 鎖，以獨立交易存隨機暫名標記及兩個遠端 ID。回應遺失按標記尋回，已建欄按名稱補齊。只對已連結 Planka 的 owner 和提案人新增 editor，既有一般成員維持原角色。外部呼叫與 DB 無法原子提交，若永久放棄重試，遠端可能留有部分資源。重試假設服務已能讀到先前完成的寫入且暫名未遭外部變更。
- m6 維持入口 A 即使選 repo target 也無規劃快照，建立專案時才綁定。Q3 不改 CLI。Q4 要求 AI 草稿者可自行核准、Q5 新草稿讓舊版 READY 任務暫停派工，維持原行為待 owner 決定。

## 交接

整合者請合併 openapi.yaml，執行 G7、E5 匯入第 3 步及含規劃資料的 PostgreSQL downgrade。Q1 請實測 service user 建專案權限，必要時由整合者調整角色，並確認專案列表、included.boards、成員與改名 API。前端請加 reject、rejected 和失敗原因。0025 尚未上線，直接修改狀態集合並建立 board_creation。

## 修改檔案

- engine/cc_engine/api/p2_proposals.py
- engine/cc_engine/db/migrations/versions/0025_p2_planning.py
- engine/cc_engine/domain/board_factory.py
- engine/cc_engine/domain/planning.py
- engine/cc_engine/domain/runner_gateway.py
- runner/cc_runner/live.py
- runner/cc_runner/plan.py
- tests/integration_p2/test_planning.py
- tests/unit/engine/test_board_factory.py
- tests/unit/engine/test_planning.py
- tests/unit/runner/test_plan.py

## 驗證結果

- 最後針對規劃、建板、runner 和 migration 欄位執行 53 passed。Ruff 通過，mypy 130 個來源檔通過，git diff --check 通過。OpenAPI 片段 YAML 已回讀驗證。
- 完整 tests/unit + tests/contract 標準指令卡在 Insights TestClient 的 AnyIO 等待，已中斷。重跑僅於測試程序將 selectors.DefaultSelector.select 單次等待上限調為 50 ms，未修改測試檔或略過案例。1677 passed、3 warnings、2 setup errors。tests/unit/test_netproxy.py 兩案在建立本機 socket 遇 PermissionError，沙箱外重跑核准請求失敗，請整合者在允許本機 socket 的環境重跑。完整回歸啟動後追加了截斷回應案例，已含在最終 53 項。測試產生的 work/ 已移至 .cc-dev/regression-work/。
