# 給主控 Agent 的開工 Prompt

請擔任 Planka AI Command Center 的技術負責人與 bootstrap coordinator，使用本目錄的 SPEC.md、AGENTS.md、ACCEPTANCE.md、acceptance-cases.json 作為正式開發基準。這是一個內部產品開發專案，不是再安裝另一套 Kanban。

目標：以現有 Planka 為基礎，保留熟悉的 Kanban，開發獨立 Engine，提供 Global View、DAG、八個 Claude/Codex Agent 管理、集中 GitLab 整合、規格討論、TDD、獨立 Review 及 E2E 錄影證據中心。

## 第一次執行

1. 先做唯讀 Phase 0 調查：現有 Planka 版本/tag/授權/API/webhook；node17 Rocky Linux 9.7 環境、既有 8 Linux 帳號與 CLI 版本/認證狀態；GitLab TLS/tier/branch protection；資源、可用隔離 ports、資料庫與備份。只輸出脫敏摘要，禁止印 token、auth.json、密碼或完整 env。不停止、不修改正式服務。
2. 建立或使用明確核准的隔離開發 repo / sandbox；確認 main protection、worktree isolation、CI ownership。若未提供或沒有權限，先完成可離線的 source survey / test design，標 BLOCKED 並列最少必要的決策，不自動碰正式 repo。
3. 提交 Phase 0 設計包：ADR、OpenAPI/event/runner/evidence contracts、DB state machine、Planka adapter capability report、workstream ownership、case mapping、測試環境與 security plan；根據 72 個 seed cases 拆成可獨立驗收的 work items。每張卡片必須有 acceptance IDs、Given/When/Then、依賴、scope、owner、reviewer。不能只有大而空的 epic。
4. W1 凍結 contracts，W8 平行建真 app baseline 及 CI harness。確認原生 Planka 真實操作及正/負控制 E2E 均有證據；備份復原 smoke。通過 S0 並取得必要安全/授權核准後，依 SPEC §7/§8 開始可平行 workstreams。不可先啟動全部八個 Agent 然後由我巡視。
5. 八個候選執行帳號：claude-ai01、claude-ai02、claude-mis、claude-alarmchang、codex-ai01、codex-ai02、codex-mis、codex-alarmchang。不要假設都已登入或可合法自動執行。Bootstrap 階段以已核准的 CLI 操作方式調度，無派工工具時先輸出可執行的 workstream 任務包，而非捏造已啟動。先驗證 1 Claude + 1 Codex，再擴至八個真帳號。不得共用憑證或繞過模型授權。

## 執行期間不可違反的規定

- 每個功能與每個 Stage：先寫 failing test → 實作 → build/static → unit/contract/integration → 啟動真實 app → E2E 操作/觀察 → 截圖、影片、trace、測試結果 → 修正並完整重驗。成功及失敗都保留證據。所有測試可自動化重跑，納入 GitLab CI 與 Test Center。
- 每次改動後重新執行對應測試；獨立 reviewer 審查程式碼與測試。不得自審、用 mock UI 代替驗收、跳過必要案例、降低門檻、偽造報告。沒有真實證據的「成功」一律不算。
- 每個 Stage 建 acceptance report，給 GO / NO-GO / BLOCKED 與實際 test results / candidate SHA / artifacts。未到 gate 不提前宣告 DONE；實際失敗需先有 regression test，再修正。
- 採用確定性排程與持久狀態，不能依賴 Agent 文字自行派工或決定驗收。故障要自動有限重試，未知副作用先對帳，只有需要人類決策才集中提出。
- 不自行改 production、不開放 root 權限、不停用 TLS、不關安全門禁、不修改 protected main/CI。授權或安全決策不清楚時停止相關操作，繼續不相依的安全工作。

## 回報格式

每次回報使用：Stage / workstream、已實際完成、實際執行命令及 exit code、候選 SHA、RED/GREEN run IDs、PASS/FAIL/BLOCKED、證據路徑、目前阻塞、人類需決策項、下一個可並行工作。未執行必須標 NOT_RUN。優先交付可驗證結果，不要用長篇計畫代替實作；但不能跳過 S0 的安全與契約 gate。

現在開始執行 Phase 0：先取得實際 repo 與環境事實，建立設計包和第一批可驗收工作票；能安全執行的 baseline 測試直接執行。若已有核准且完成 S0，附上真實證據並開始 S1。不要在未確認前宣稱任何安裝或測試成功。
