# ADR-0022：AI agent 開專案、起草規格（F3）

狀態：Accepted（owner 2026-12-17：「照建議，核准」；待決事項依本文建議定案｜原提案：owner 2026-12-17）｜日期：2026-12-17｜階段：第二階段

相關：SPEC §3.4（Specification Studio：「使用指定 agent 進行互動式需求釐清」「Agent 提出拆解…人確認後一次性建立任務」「未核准禁止派工」）、
ADR-0012（規劃 seams）、ADR-0020（問答）、ADR-0024（匯入專案）。

## 1. 背景

現在規格由人（operator）在 Spec Studio 撰寫，專案要管理員用 `bind-board` 綁定。Owner 希望 AI 像員工一樣：
能開專案、寫規格、把工作排上看板。SPEC §3.4 本來就允許 agent 提出拆解，前提是**人確認後才建立任務**。

## 2. 決定

### 2.1 新能力 `plan`（規劃型 agent）
- `register-agent --capability plan`。規劃 attempt 在**唯讀 workspace** 執行（SPEC §3.4：禁止改程式、禁止 Git 副作用），
  沒有 Git broker 權限，輸出只有結構化文件。
- 規劃 agent 不拿 Planka 或 Engine 管理權限。建看板、綁專案、存規格都由 Engine 依核准結果執行。

### 2.2 兩種入口
**A. 新專案提案**（`engine.project_proposals`，新 migration）
1. 人（具新角色 `project_creator` 或任一專案 owner）在「專案」頁按「請 AI 規劃新專案」，填構想（文字＋選填附件、既有 repo target）。
   agent 也可以在執行任務時用 `kind = proposal` 事件提出後續專案構想；這種提案進同一個佇列，但一律要人按「受理」才開始規劃。
2. 規劃 agent 產出：專案名稱、規格草稿（Markdown）、任務提案 DAG（沿用現有 `Proposal` schema）。
   Engine 做現有的 schema 驗證、循環檢測、scope／權限檢查（SPEC §3.4）；不合格退回 agent 重做，最多 3 次。
3. 提案進 `awaiting_owner`。**指定的 owner 按「建立專案」才會**：Engine 用 service user 建 Planka 看板（六欄範本，含「等待處理」）、
   綁定成專案、把規格存成草稿版本、把提案人設為 operator、核准者設為 owner。退回則附意見，agent 依意見修改。
4. 之後走現有流程：owner 核准規格版本 → 「依核准版本建立任務」→ 放行。**未核准不會派工**，這條不變。

**B. 既有專案的規格草稿**
- operator／owner 在規格頁按「請 AI 起草／修改」，附說明。規劃 agent 讀專案 repo（唯讀）與現有規格，存成新的草稿版本。
- 討論串（現有 spec messages）裡人留的意見會帶進下一次規劃 attempt。

### 2.3 作者與核准
- `spec_revisions` 加 `author_kind`（`user`｜`agent`）與 `author_agent_id`；畫面標示「由 claude-ai01 起草」。
- 核准端點只接受使用者 session（現況即如此）；agent token 打不到核准、materialize、專案建立端點。新增負向測試鎖住這一點。
- agent 起草的版本和人寫的一樣不可變、一樣要 owner 核准；不設「AI 草稿自動核准」。

### 2.4 規劃 agent 可以問問題
- 規劃 attempt 可用 ADR-0020 的 question 機制問提案人（例如範圍、優先順序）。新專案提案還沒有看板，問題只顯示在
  Command Center 的提案頁。

### 2.5 資料外送
- 構想與附件會送給模型供應商：沿用 SPEC §3.4 的附件規則（大小、類型、掃描、ACL、禁止秘密、可預覽及拒絕外送）。
- 規劃輸出經現有 secret 掃描後才存檔。

### 2.6 畫面
- 「專案」頁：新專案提案列表（規劃中／等你決定／已建立／已退回）。
- 提案頁：構想、AI 產出的規格與依賴圖預覽、問答、「建立專案」「退回」。
- 規格頁：作者標示、「請 AI 起草／修改」。

## 3. 驗收（G7-*，開發回歸）

| 案例 | 內容 |
|---|---|
| G7-001 | 人送出構想 → 規劃 agent 產出提案 → owner 按「建立專案」→ 看板、專案、草稿規格、權限都建立；重按不重複建立 |
| G7-002 | 提案有循環依賴／schema 錯 → 退回 agent，超過 3 次開 attention；owner 退回附意見 → agent 修改 |
| G7-003 | agent token 呼叫核准、materialize、建立專案端點 → 401／403；agent 起草的版本未經 owner 核准不能建立任務、不能派工 |
| G7-004 | 既有專案「請 AI 起草」→ 新草稿版本標示 agent 作者；舊的已核准版本與進行中任務不受影響 |
| G7-005 | 規劃 attempt 的 workspace 唯讀：嘗試寫檔或 push 被擋並記錄 |

凍結案例影響：無需修改。人寫規格的流程（P3-*）照舊；「人核准才建立任務、未核准禁止派工」不變。
（先前我說可能要改驗收前提；細讀 SPEC §3.4 後確認 agent 提出拆解本來就在規格內，只要核准仍由人做。）

## 4. 風險
- AI 大量開提案造成雜訊：提案要人「受理」才規劃；每個 agent 同時最多 2 個未決提案。
- 模型費用：規劃 attempt 沿用現有的時間與重試上限。

## 5. 待 owner 決定（2026-12-17 已依建議定案）
1. 誰可以要求 AI 開新專案：建議新角色 `project_creator`＋任一專案 owner。
2. agent 主動提出的專案構想，是否允許（建議：允許，但要人受理）。
3. 新專案的 owner 由誰擔任：建議由提案人在表單指定，預設是提案人的主管帳號或提案人自己。
