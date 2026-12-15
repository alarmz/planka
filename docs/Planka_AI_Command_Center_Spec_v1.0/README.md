# Planka AI Command Center — Agent 開發規格包 v1.0

- `SPEC.md`：完整產品、架構、API、狀態機、排程、八 Agent 派工、測試與證據、Stage gate 規格。
- `ACCEPTANCE.md`：72 條 Given/When/Then 驗收案例（53 UI、19 terminal）。
- `acceptance-cases.json`：同源機器可讀 catalog，供拆票、test registry、CI gate 匯入。
- `AGENTS.md`：每個 Agent 必須遵守的開發及驗收規則。
- `KICKOFF.md`：交給主控 Agent 的開工指令。

使用方式：把五份文件及本 README 複製到隔離開發 repo，先由人審查 AGENTS.md 與原規則相容性，再讓主控 Agent 讀取 KICKOFF.md 執行 S0。各 workstream 以同一份版本化規格、case catalog、frozen contracts 為準。不要直接覆蓋現有 production repo。

所有案例目前為 PLANNED；本包是規格、不是軟體或已執行測試報告。既有 Planka/GitLab/CLI 版本、授權與基礎設施仍需 Phase 0 實測；門檻及角色分配為待核准的初始設計。未授權 live 驗證不得用 fake 結果替代。
