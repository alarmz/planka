# ADR-0024：匯入既有專案（F5）

狀態：Accepted（owner 2026-12-17：「照建議，核准」；待決事項依本文建議定案｜原提案：owner 2026-12-17）｜日期：2026-12-17｜階段：第二階段

相關：ADR-0019（Repo 設定、測試連線）、ADR-0022（AI 起草規格）、ADR-0020（六欄看板）、ADR-0026（權限）。

## 1. 背景

Owner 手邊有開發中的專案要搬進來。現在要靠多個指令：把 repo 放上 GitLab、設保護與 webhook、登記 repo target、建看板、
`bind-board`、`repo-bind`、`grant`、`register-agent`，然後手寫第一份規格。沒有一個地方能看到「還差哪一步」。

## 2. 決定

### 2.1 匯入精靈（`/projects/import`，限 `project_creator` 或 `repo_admin`）
每一步都可重跑、不重複建立；狀態存在 `engine.project_imports`（新 migration，編號於實作時依序取），中途離開可接續。

| 步驟 | 內容 | 由誰執行 |
|---|---|---|
| 1 選 repo | 從已登記且檢查通過的 repo target 選（ADR-0019）；沒有就導去 Repo 設定 | 人 |
| 2 評估 | broker 唯讀檢查並逐項回報：有 `main`、`main` 受保護、有 CI 設定、有測試指令、repo 大小、未合併的 MR 數 | Engine |
| 3 建看板 | service user 建 Planka 看板（六欄範本）並綁成專案；或選一個既有看板並對應欄位 | Engine |
| 4 綁 repo | 等同專案 Repository 頁的綁定 | Engine |
| 5 權限 | 指定 owner／operator／viewer | 人 |
| 6 agent | 選哪些 agent 可接這個專案（需要 dev、review、validation 各至少一個，否則提示） | 人（`fleet_admin`） |
| 7 第一份規格 | 「請 AI 起草現況與下一步」（ADR-0022 入口 B）或「我自己寫」 | 人／規劃 agent |

- 評估項目不合格不擋匯入，但標示後果（例如沒有 CI：驗證階段無法自動驗證），並建議把「補 CI 與基本測試」列為第一個任務。
- 每一步的權限分開檢查：做第 6 步要 `fleet_admin`，沒有就顯示「請管理員完成」，其他步驟可先做。

### 2.2 不由精靈做的事
- **不在 GitLab 上建立 project、不代推程式碼**（公司 GitLab 的建立權限不交給 Command Center）。repo 要先在 GitLab 上。
  本機測試用 GitLab CE 另附 `scripts/import-repo.sh`（把一個本機 repo 推上 sandbox 並設好保護、webhook），只限非正式環境。
- 不改 repo 既有的分支、MR、tag。agent 的工作分支沿用現有命名，不與人的分支衝突。

### 2.3 既有待辦（F5.4，第二步）
- 第一版：看板上人手建的卡片維持「未受管」，系統不動它們。
- 第二步：從 GitLab issues 匯入成「規格草稿裡的任務提案」（不是直接變任務；一樣要 owner 核准規格）。
  Trello／Jira 以 CSV 匯入。等第一版用過再決定要不要做。

### 2.4 畫面
- 「專案」頁加「匯入既有專案」。精靈每步顯示完成／待辦／被擋的原因；最後一頁是檢查表與「開啟專案」。

## 3. 驗收（I7-*，開發回歸）

| 案例 | 內容 |
|---|---|
| I7-001 | 從一個已有程式碼的 sandbox repo 走完七步 → 專案可見、看板六欄、repo 已綁、權限與 agent 生效；AI 起草的規格出現在草稿 |
| I7-002 | 任一步重跑或中途重新整理 → 不重複建立看板／專案；狀態正確接續 |
| I7-003 | 沒有 CI／`main` 未保護 → 評估標示並說明後果；repo target 未通過檢查 → 不能選 |
| I7-004 | 各步驟權限：沒有 `fleet_admin` 不能做第 6 步；viewer 進不了精靈 |

凍結案例影響：無。

## 4. 待 owner 決定（2026-12-17 已依建議定案）
1. 第一個要搬的專案是哪一個（建議先挑小的試走一遍）。
2. 公司 GitLab 上的 project 由誰建立、Command Center 的 broker 帳號由誰加入（ADR-0019 §5 的流程）。
3. 是否需要既有待辦匯入（2.3），來源是什麼。
