# Command Center 使用說明書

> 適用版本：`master`（2026-12-16）。截圖都是從測試環境（ccs1）的真實畫面拍的，示範專案是「會員登入功能」。
> 截圖可以隨時重拍，方法見文末〈附錄 C〉。
>
> 目前狀態：這是開發中的系統，各階段的驗收門禁（gate）都還是 BLOCKED，在等 owner 的核准項目。
> Agent 用的是模擬的 fake provider，不會真的呼叫 Claude 或 Codex。

## 目錄

1. [這套系統在做什麼](#1-這套系統在做什麼)
2. [開始使用](#2-開始使用)
3. [角色與權限](#3-角色與權限)
4. [主流程：從規格到合併](#4-主流程從規格到合併)
5. [總覽頁](#5-總覽頁)
6. [在 Planka 看板上操作](#6-在-planka-看板上操作)
7. [Agent 群組](#7-agent-群組)
8. [測試中心](#8-測試中心)
9. [Repo 設定與專案的 Repository](#9-repo-設定與專案的-repository)
10. [任務狀態一覽](#10-任務狀態一覽)
11. [常見問題與已知限制](#11-常見問題與已知限制)
12. [等待處理：agent 提問與回答](#12-等待處理agent-提問與回答)
13. [人工指定開發 agent](#13-人工指定開發-agent)
14. [專案管理畫面：任務、看板、收件匣、Insights](#14-專案管理畫面任務看板收件匣insights)
15. [附錄](#附錄)：指令速查、名詞、重新產生截圖、畫面檢查

---

## 1. 這套系統在做什麼

Command Center 是一個「AI 開發指揮中心」。人在 Planka 看板和 Command Center 網頁上下決定，AI agent 只負責做事。

- **Planka**：原本的看板，放卡片、日常協作。
- **Command Center Engine**：管任務狀態、依賴、派工、審查、驗證、核准、測試證據。
- **Git（本機或 GitLab）**：程式碼的權威來源。只有經過驗證、owner 核准的版本才會合併進 `main`。

```mermaid
flowchart LR
  S[寫規格] --> A[Owner 核准規格]
  A --> T[依規格建立任務]
  T --> R[放行]
  R --> D[Agent 開發]
  D --> V1[另一個 agent 獨立審查]
  V1 --> V2[第三個 agent 驗證]
  V2 --> M[Owner 核准合併]
  M --> G[合併進 main + smoke 測試]
  G --> F[完成 DONE]
```

幾條不會被繞過的規則：

- **四眼原則**：寫規格的人不能核准自己的規格。開發、審查、驗證由三個不同的 agent 身分負責。
- **Agent 不能宣告自己完成**：任務一定要經過審查、驗證、owner 核准合併，而且合併後 smoke 測試通過，才會變成「完成」。
- **改了就要重新核准**：規格核准後內容就固定了。要改就存新版本，重新核准。

## 2. 開始使用

### 2.1 啟動環境（管理員）

```bash
cd command-center
CC_STAGE=S1 scripts/env-up.sh      # 啟動 Planka + Engine + 資料庫；第一次會產生測試帳號
scripts/gitlab-up.sh               # （選用）啟動本機 GitLab CE sandbox
```

| 服務 | 網址 |
|---|---|
| Planka 看板 | http://127.0.0.1:47110 |
| Command Center | http://127.0.0.1:47210 |
| 本機 GitLab（選用） | https://127.0.0.1:47343 |

帳號密碼放在 `.state/s1.env`。這個檔案只有主機擁有者能讀，不要外傳。

### 2.2 登入

打開 Command Center，用 **Command Center 帳號**登入。它和 Planka 帳號是分開的兩套。

![登入畫面](user-guide/img/01-login.png)

上方選單有：

- **總覽**：所有專案的狀態、需要處理的事、agent。
- **專案**：專案和任務清單。
- **Agent 群組**：agent 狀態，以及排空、啟用。
- **測試中心**：驗收案例、執行紀錄、測試影片。
- **Repo 設定**：只有 `repo_admin` 看得到。

右上角的「已同步」表示 Command Center 和 Planka 資料一致。如果顯示「資料可能過期」或「Engine 離線」，畫面上的狀態可能不是最新的。

### 2.3 畫面配置與導覽

- **上方選單**：總覽、專案、Agent 群組、測試中心；有 `repo_admin` 角色的人另外會看到「Repo 設定」。右上角是同步狀態和登出。
- **麵包屑**：專案底下的每一頁（依賴圖、規格、任務、Repository）最上面都有一行「**專案 › 專案名稱 › 目前頁面**」，看得出現在在哪個專案。點「專案」或上一層可以回去。
- **專案入口**：「專案」頁每個專案右邊有「依賴圖・規格・Repository」三個連結；點專案名稱（▸）可以展開任務清單。總覽的專案表也有同樣的連結。
- **寬度**：視窗寬 1024px 以上都不會出現橫向捲動；表格內容太長時會在欄位內換行。

![專案頁：展開任務與各專案入口](user-guide/img/07-projects.png)

任務頁最上面的麵包屑（「專案 › 示範… 看板 › 登入頁面」）見[步驟 4](#步驟-4放行檢查依賴)的截圖。

## 3. 角色與權限

權限是**每個專案分開給**的，伺服器會逐筆檢查，不只是把按鈕藏起來。

| 角色 | 範圍 | 可以做什麼 |
|---|---|---|
| `viewer` | 專案 | 查看專案、任務、測試證據 |
| `operator` | 專案 | viewer 能做的都能做，另外可以寫規格、建任務、放行、指定 agent、設定前置任務、取消任務 |
| `owner` | 專案 | operator 能做的都能做，另外可以**核准規格**、**核准合併**、決定專案用哪個 repository、受控 revert |
| `fleet_admin` | 全系統 | 管理 agent（排空、停用、隔離） |
| `repo_admin` | 全系統 | 管理 GitLab 連線（Repo 設定頁） |

授權指令（管理員在主機上執行）：

```bash
scripts/engine-admin.sh grant --username alice --project-id <專案 ID> --role owner
scripts/engine-admin.sh grant --username bob --role repo_admin      # 全系統角色不用給專案 ID
scripts/engine-admin.sh revoke --username bob --project-id <專案 ID>
```

撤銷權限後，對方的即時更新和證據下載會一起失效。

## 4. 主流程：從規格到合併

以下用「會員登入功能」走一遍完整流程。

### 步驟 1：寫規格（operator）

從總覽或「專案」頁點專案右邊的「**規格**」，輸入標題後按「建立規格」。

![規格列表](user-guide/img/04-spec-list.png)

進入規格頁後：

- **左邊「討論」**：用 Markdown 描述需求，可以附圖片和檔案，也可以和指定的 agent 討論釐清需求。
- **右邊「規格草稿」**：寫正式規格，包括目標、需求 ID、驗收條件、非目標。
- **「任務提案（JSON）」**：把工作拆成幾個任務，並寫出它們的依賴關係，例如 B 要等 A 完成。

按「儲存為新版本」就會多一個版本。每個版本都有內容摘要（digest）。

### 步驟 2：Owner 核准規格

Owner 打開同一個規格頁，填核准理由，按「**核准第 N 版**」。

![Owner 核准規格](user-guide/img/05-spec-approve.png)

- 作者不能核准自己寫的版本，系統會拒絕。
- 只能核准最新的版本。如果內容在你打開頁面後被改過，系統會要求你重新載入。

### 步驟 3：依核准版本建立任務

核准後按「**依核准版本建立任務**」，系統會依提案一次建好全部任務。

![已建立任務](user-guide/img/06-spec-materialized.png)

- 新任務都是「**暫停**」狀態，要放行才會開始做（見步驟 4）。
- 重按也不會重複建立。提案如果有循環依賴或寫錯 key，就會整批拒絕，一個任務都不會建。

這時 Planka 看板的 Backlog 也會出現對應的卡片。

### 步驟 4：放行，檢查依賴

在 Planka 把卡片**拖到 Ready**，就是「要求放行」。系統會檢查規格是否已核准、前置任務是否完成、你有沒有權限：

- 前置任務都完成了 → 變成「**可派工**」，等 agent 接手。
- 前置任務還沒完成 → 變成「**受阻**」，畫面會寫明在等哪個任務。

「專案」頁點專案名稱（▸）展開，可以看到每個任務目前的狀態；右邊是這個專案的依賴圖、規格、Repository 入口：

![專案與任務](user-guide/img/07-projects.png)

點專案的「**依賴圖**」可以看到任務之間的關係和關鍵路徑，下方另有表格檢視：

![依賴圖](user-guide/img/08-graph.png)

點受阻的任務，最上面是麵包屑和任務資訊，「受阻原因」會寫出在等哪一個前置任務（任務名稱）。任務資訊下方的「**操作**」區可以設定前置任務、改用最新核准規格、取消任務。操作區只會出現目前狀態能用的按鈕；沒有可做的操作時整塊不顯示。

![受阻的任務](user-guide/img/09-task-blocked.png)

> 可派工的任務也可以用「選擇 agent… → 指定」，手動指定由哪個 agent 來做。

### 步驟 5：Agent 開發、審查、驗證（自動）

放行後，系統會自動依序派給：

1. 有 `dev` 能力的 agent 開發。
2. 另一個有 `review` 能力的 agent 獨立審查。
3. 第三個有 `validation` 能力的 agent 驗證。

開發和審查一定是不同身分。期間可以到「Agent 群組」看誰在做什麼（見第 7 節）。

每一段的結果都會：

- 記在任務頁的「**執行紀錄**」，包括階段、agent 帳號（例如 `claude-ai01`）、結束碼、失敗分類、時間。
- 以留言寫回 Planka 卡片，例如「開發完成，等待獨立審查」、「審查通過」、「驗證通過，等待 owner 核准合併」。

### 步驟 6：Owner 核准合併

驗證通過後，任務會停在「**等待合併**」。頁面會顯示候選版本（candidate commit）和目標 `main` 的版本。只有 owner 會在「操作」區看到「**核准合併**」按鈕：

![等待合併](user-guide/img/10-task-merge-pending.png)

按下後，系統會：

1. 確認 `main` 沒有在這段時間被別人改動。
2. 把**驗證過的那一版**合併進 `main`。
3. 從 Git 讀回結果確認。
4. 跑合併後的 smoke 測試。

全部通過才會變成「**完成**」，「操作」區會留下這次操作的結果（例如「已核准合併。」）：

![已完成](user-guide/img/11-task-done.png)

- 如果 `main` 在這段時間被別人改了，任務會自動退回重新審查和驗證，不會直接合併舊的驗證結果。
- 如果用的是 GitLab，合併會走 MR，而且要求 CI pipeline 通過。CI 沒過，按鈕會被拒絕。
- 如果合併後 smoke 測試失敗，任務會進入「需處理」，不會標成完成。Owner 可以用「受控 revert」在 `main` 上新增一個 revert commit，不會改寫歷史。

A 完成後，等待它的 B 會自動被放行、開始執行。

## 5. 總覽頁

登入後的首頁，顯示你有權限的所有專案。

![總覽](user-guide/img/02-overview.png)

- **篩選**：可以依專案、狀態、優先度、agent、owner 篩選。
- **進度** = 已完成的任務數 ÷ 已核准且未取消的任務數。
  - 沒有已核准範圍時顯示 N/A，不會顯示 0% 或 100%。
  - 父任務不重複計算。
  - 進度只看實際狀態，不採用 agent 自己回報的百分比。
- **各狀態任務數**：例如受阻 2、等待合併 1。
- **需要處理**：認證失效、執行中斷、外部副作用不確定、超過重試次數、CI 或 E2E 失敗等。同一個問題只列一次；「確認（ack）」不等於「已解決」。
- **Agent**：每個 agent 的狀態（閒置、工作中…）、能力、目前的工作、最後心跳。
  - 一頁列 20 個。超過時表格下方會出現「上一頁／下一頁」和「第 1 / N 頁，共 M 個」。
  - 要看全部或排空 agent，請到「Agent 群組」頁。

  ![總覽：Agent 表分頁](user-guide/img/02c-overview-agent-pager.png)

- **最近事件**：右上角的「即時更新中」表示畫面會自動更新，不用重新整理。斷線重連後會補上漏掉的事件，不會重複，也不會倒退。

任務往前推進時，總覽也會跟著變。A 完成、B 開始執行後：

![總覽：進度更新](user-guide/img/02b-overview-progress.png)

## 6. 在 Planka 看板上操作

綁定到 Command Center 的看板有五個欄位：**Backlog / Ready / Running / Review / Done**。卡片的位置由 Engine 依任務狀態自動更新。

![Planka 看板](user-guide/img/03-planka-board.png)

| 你在 Planka 做的事 | 系統的反應 |
|---|---|
| 把卡片拖到 **Ready** | 要求放行（不是直接派工）。系統檢查規格、依賴、權限，不符合就把卡片移回去並說明原因 |
| 把卡片拖到 **Done** | 不能用這種方式跳過審查和驗證。卡片會被移回去 |
| 刪除還在執行中的卡片 | 不會默默取消工作。Command Center 會標示「已在 Planka 被刪除」，等 owner 決定要還原卡片還是取消任務 |
| 沒有綁定的一般手動卡片 | 完全不受 AI 控制，照原本方式使用 |

打開卡片，描述裡有「**在 Command Center 開啟任務詳情**」連結，留言區有每個階段的結果：

![Planka 卡片](user-guide/img/03b-planka-card.png)

看板可以再加第六欄「**等待處理**」，agent 有問題要問人時卡片會停在那裡，可以直接在卡片留言回答。見 [§12](#12-等待處理agent-提問與回答)。

Engine 停機時，Planka 看板仍然可以照常使用。Engine 恢復後會自動補抓事件並對帳。

## 7. Agent 群組

![Agent 群組](user-guide/img/12-agents.png)

- 每個 agent 是一個獨立的執行身分，例如 `claude-ai01`、`codex-ai01`，各有自己的 provider、能力（dev／review／validation）和可以做的專案。
- 狀態包括：閒置、工作中、排空中、已停用、離線、需重新認證、已隔離。
- **排空**（白色按鈕）：讓 agent 做完手上的工作後，不再接新工作。它會影響派工，所以刻意不用藍色主要按鈕，避免誤按。
- **啟用**：讓排空中、已停用、已隔離、需重新認證的 agent 恢復接工作。
- 停止一項工作時，畫面會先顯示「已送出取消要求」，等 runner 確認停止後才算停止。

新增 agent（管理員）：

```bash
scripts/engine-admin.sh register-agent --unix-user claude-ai01 --provider claude \
  --capability dev --project-id <專案 ID> --token-out <token 檔路徑>
```

## 8. 測試中心

### 8.1 案例總表

![測試中心](user-guide/img/13-tests.png)

- 上方可以依階段、需求、結果、commit 篩選。
- 表格列出每個驗收案例的狀態（「已登錄」＝已有測試程式；「尚未建立測試」＝還沒寫）、最近結果和 commit。
- 表格下方的「**未覆蓋的需求**」列出還沒有通過測試的需求。「尚未執行」表示有測試但還沒跑；「尚未建立測試」表示還沒寫測試。

### 8.2 單一案例

點案例編號，可以看到這個案例的**完整歷史**。失敗紀錄不會被後來的成功蓋掉。

![測試案例](user-guide/img/14-test-case.png)

「**重跑已登錄的測試**」只能選這個案例、已經執行過的 commit，以及核准的環境，**不能輸入任意指令**。重跑會產生新的 run ID，舊紀錄保留。

### 8.3 測試執行與證據

點 run 編號，可以看到這次執行的所有證據：

- 測試影片（可以直接播放）
- 每個檢查點的截圖
- Playwright trace（可下載）
- 斷言結果、console log、各服務 log

![測試執行](user-guide/img/15-test-run.png)

每個檔案都有 sha256 摘要，run 有簽章。

- 證據完整時，標示「**COMPLETE**」。
- 缺少必要證據（例如影片）時，會標示「EVIDENCE_INCOMPLETE」並列出缺什麼。這種 run 不能當作驗收依據。
- 測試產生的 HTML 報告或 trace 只能下載，不會在系統裡執行。

## 9. Repo 設定與專案的 Repository

### 9.1 Repo 設定（repo_admin）

設定 Command Center 可以連到哪些 GitLab，以及哪些 GitLab project。

![Repo 設定](user-guide/img/16-repo-settings.png)

- **Token、CA 憑證、webhook secret 不在畫面上輸入，畫面也不會顯示。** 它們由維運人員放在伺服器的檔案裡，畫面只顯示「已設定／缺少／權限錯誤」。
- 「**測試連線**」會逐項檢查 8 項：
  1. secret 檔案
  2. TLS 憑證
  3. token
  4. project 存在
  5. broker 帳號權限（至少 Maintainer）
  6. `main` 受保護
  7. webhook 設好
  8. `main` 上有 CI 設定
- 只有「連線正常」的 GitLab project 才能被專案選用。
- 允許連線的 GitLab 主機由伺服器設定限定（畫面最下方會顯示），不能指到任意網址。

> 截圖中除了 `sandbox`，下方那些標示「缺少」的連線是整合測試留下的，正好示範 secret 沒放好時的樣子。

接公司正式 GitLab 的完整步驟，見 `docs/adr/ADR-0019-repo-settings.md` §5。

### 9.2 專案的 Repository（owner）

從總覽或「專案」頁點專案的「**Repository**」，選這個專案要用 Command Center 內建的本機 Git，還是某個 GitLab project。

![專案 Repository](user-guide/img/17-project-repository.png)

**一旦開工就不能再改**，避免做到一半換了 repo。

## 10. 任務狀態一覽

| 狀態 | 意思 | 下一步 |
|---|---|---|
| 草稿 | 剛建立 | 送出核准 |
| 待核准 | 等 owner 核准 | Owner 核准 |
| 暫停 | 已核准、尚未放行 | 在 Planka 拖到 Ready |
| 受阻 | 前置任務還沒完成 | 等前置任務完成，會自動解除 |
| 可派工 | 等 agent 接手 | 自動派工，或手動指定 agent |
| 已指派／執行中 | agent 正在開發 | 等待 |
| 等待審查／審查中 | 獨立審查 | 等待 |
| 等待驗證／驗證中 | 驗證 | 等待 |
| 等待合併 | 驗證通過 | **Owner 核准合併** |
| 完成 | 已合併進 `main`，smoke 測試通過 | — |
| 取消中／已取消 | 已要求停止或已停止 | — |
| 復原中 | 執行中斷後安全復原 | 等待 |
| 需處理 | 需要人判斷，例如合併後 smoke 失敗、外部副作用不確定 | 看「需要處理」清單 |
| 失敗 | 重試用完 | 檢查原因後重新規劃 |

## 11. 常見問題與已知限制

**卡片拖到 Ready 卻跳回來？**
放行被拒絕了。打開 Command Center 的任務頁看原因，例如規格沒核准、沒有權限。

**任務一直「可派工」？**
任務頁會顯示等待原因，例如：

- 沒有閒置的 agent
- 沒有具備所需能力的 agent
- 已達專案同時執行上限

管理員可以用 `engine-admin.sh project-limit` 調整同時執行上限。

**「核准合併」按了被拒絕？**
如果是 GitLab 專案，可能是 CI pipeline 還沒通過。如果是內容已經變動，重新載入頁面後再試。

**右上角顯示「資料可能過期」？**
Engine 和 Planka 的對帳暫時落後，畫面可能不是最新的。等它恢復成「已同步」再操作。

**已知限制（目前版本）**

- Agent 用模擬 provider；真的接 Claude／Codex 需要 owner 核准（D-03／D-06）。
- GitLab 目前是本機 GitLab CE sandbox，公司正式 GitLab 尚未接上（ADR-0018）。
- 只能從主機本身（127.0.0.1）開啟。

## 12. 等待處理：agent 提問與回答

開發中的 agent 遇到規格沒講清楚的地方，可以停下來問人，不用自己猜。提問不算失敗，不扣重試次數。

### 12.1 會發生什麼事

1. Agent 提出一個問題（單選、多選或文字題），這次執行以「**等待回答**」結束。
2. 任務狀態變成「需處理」，總覽的「需要處理」區出現「**等你回答**」。
3. Planka 卡片移到「**等待處理**」欄，留言區貼出題目和選項。
4. 有人回答後，卡片離開「等待處理」，任務回到可派工，agent 帶著答案繼續做。

![看板的等待處理欄](user-guide/img/18b-planka-waiting-board.png)

目前只有**開發階段**的 agent 可以提問。同一個任務最多問 5 題，超過會改成一般的「需處理」，請人檢查規格。問題超過一段時間沒人回答，系統會再提醒一次。

### 12.2 在 Command Center 回答

打開任務頁，最上面會有「待回答的問題」：

![待回答的問題](user-guide/img/18-question-panel.png)

- 選一個（或多個）選項，需要的話在「補充說明」多寫幾句（最多 2000 字），按「送出」。
- 文字題直接在輸入框回答。
- 如果答案等於改了需求，勾「**這個回答會改變需求**」並寫下要改的內容。任務會留在「需處理」，不會讓 agent 照舊規格繼續做；請修改規格後再放行。
- Operator 和 owner 可以回答。Agent 標示「需要 owner 決定」的問題只有 owner 能答。

回答過的問題留在任務頁的「問答紀錄」，寫明誰在什麼時候答了什麼：

![問答紀錄](user-guide/img/18d-question-history.png)

### 12.3 在 Planka 卡片上回答

不想切到 Command Center 的話，直接在卡片留言：

![卡片上的問題](user-guide/img/18c-planka-question-card.png)

| 留言 | 作用 |
|---|---|
| `/cc answer 2` | 單選題選第 2 項 |
| `/cc answer 1,3` | 多選題選第 1、3 項 |
| `/cc answer 用 UTC+8 計算` | 文字題的答案 |
| `/cc retry`、`/cc hold`、`/cc ready`、`/cc cancel` | 重試、暫停、放行、取消任務 |
| `/cc assign codex-ai02`、`/cc assign auto` | 指定開發 agent、改回自動派工（見 §13） |
| `/cc help` | 列出可用指令 |

每則指令系統都會回一則留言，說明做了什麼或為什麼不能做。幾個規則：

- 你的 Planka 帳號要先對應到 Command Center 帳號（附錄 A 的 `link-planka-user`），權限跟在 Command Center 操作時一樣。沒有對應或權限不足，指令會被拒絕。
- 系統會回 Planka 重新讀取留言的作者和內容，不採信通知裡帶的資料。
- 回答只對「留言當時開著的那一題」有效。問題貼出之前的舊留言不會被當成答案。
- 不是 `/cc` 開頭的留言，系統不處理。

### 12.4 替看板加上「等待處理」欄（管理員）

新綁定的看板可以在 `bind-board` 的 `--list-mapping` 多給一個 `waiting`。既有看板用下面的指令補：

```bash
scripts/engine-admin.sh board-add-waiting --project-id <ID> --create   # 單一看板：沿用或建立「等待處理」欄
scripts/engine-admin.sh board-add-waiting --project-id <ID> --list-id <清單 ID>   # 指定看板上已有的清單
scripts/engine-admin.sh board-add-waiting --all                        # 所有還沒有這一欄的看板
```

新欄會放在 Running 和 Review 之間；已經在等待回答的卡片會立刻移過去。看板沒有這一欄時功能照常運作，卡片留在原欄位，問題一樣會貼在留言裡，也能在 Command Center 回答。

## 13. 人工指定開發 agent

預設由系統自動派工。想指定某個 agent 來做開發，在任務頁的「**指定開發 agent**」選一個，按「套用派工」：

![指定開發 agent](user-guide/img/19-assign-agent.png)

- 下拉選單只列出這個專案裡、有開發能力的 agent，並標示目前是閒置還是工作中。
- 任務在**草稿、待核准、暫停、可派工**時可以改；派工出去之後選單會鎖定。
- 選「自動派工」可以取消指定。
- 指定只影響開發階段。審查和驗證仍由系統挑另一個 agent（不會讓同一個 agent 審自己的東西）。
- 指定的 agent 只是在忙，任務會等它；如果它離線、被停用或被移出專案，等超過 15 分鐘，總覽會出現提醒，請改指定或改回自動派工。
- 需要 operator 或 owner 權限。在 Planka 卡片上留言 `/cc assign <帳號>` 效果相同。

## 14. 專案管理畫面：任務、看板、收件匣、Insights

這一組畫面讓你不用進到每個專案，就能回答三個問題：「現在有哪些工作、卡在哪裡」、「哪些事在等我」、「做得多快、多穩」。上方導覽列多了「收件匣」「任務」「Insights」，右上角多了「搜尋」。

所有清單都只包含你有權限的專案。篩選、分組、排序都寫在網址裡，複製網址給同事，對方看到的是同一個畫面（只限他有權限的部分）。

### 14.1 任務頁

「任務」頁列出你看得到的所有任務，跨專案。

![任務頁：清單](user-guide/img/20-tasks-list.png)

- **篩選**：專案、狀態、優先度、Agent、里程碑，可以多選；另有標題搜尋。選了什麼會以標籤顯示在工具列下方，按標籤上的 × 移除，「清除全部」回到預設。
- **分組**：依狀態（預設，照流程順序而不是字母順序）、專案、Agent、優先度、里程碑，或不分組。每一組的標題有數量，可以收合。
- **排序**：預設最近更新的在前。
- **欄位**：可以選要顯示哪些欄，這個選擇跟著你的帳號留在這台瀏覽器。
- 清單每 5 秒自動更新。更新時不會跳動，鍵盤焦點留在同一個任務上。
- 一次顯示 50 個，按「載入更多」再加 50 個，最多 200 個；超過時請用篩選縮小範圍。
- 總覽頁上各狀態的數字可以直接點，會開啟已套用該專案與該狀態篩選的任務頁。

**鍵盤**：`J`／`K`（或方向鍵）上下移動，`Enter` 開啟任務，`Space` 預覽，`?` 看所有快捷鍵。在輸入框打字時單鍵快捷鍵不會觸發。

#### 預覽

在清單的某一列或看板的某張卡片上按 `Space`（或按列尾的「預覽」），右側會出現預覽面板，不離開清單就能看任務的狀態、專案、Agent、里程碑、等待原因和未回答的提問。面板開著時用 `J`／`K` 換任務，面板內容跟著換；`Esc` 或再按一次 `Space` 關閉。面板是唯讀的，要操作請按「開啟任務頁」。

![任務頁：Space 預覽](user-guide/img/21-tasks-peek.png)

#### 看板

工具列的「清單／看板」可以切換。看板把任務照流程分成六欄：規劃、待開始、開發、審查與驗證、等待合併、完成。篩選與搜尋在兩種檢視之間保留。

![任務頁：看板](user-guide/img/22-tasks-board.png)

- 看板是**唯讀**的，卡片不能拖曳。任務的狀態只會由流程本身改變（核准、放行、agent 執行、合併），不能用拖的。
- 「需處理」與「失敗」的任務不放在欄裡，而是在看板上方的警示列，例如「2 個任務需要處理」，可以展開。
- 已取消的任務不顯示。
- 「完成」欄只顯示最近完成的 20 個，底部有「在清單檢視看全部」。

#### 儲存的檢視

任務頁左側是檢視清單。把常用的篩選、分組、排序和檢視方式存起來，之後一按就回到同一個畫面。

- **內建**：進行中、需要處理、等待放行、等待合併、最近完成。不能改名或刪除。
- **我的檢視**：只有自己看得到。調好畫面後按「儲存檢視」，取個名字。
- **專案共用**：專案的 owner 可以把檢視存成某個專案共用，該專案的成員都看得到；只有 owner 能改或刪。
- 套用檢視後又改了條件，名稱旁會出現「已修改」，可以「更新檢視」或「另存新檢視」。
- 檢視的選單裡有「複製連結」。連結指向的檢視被刪除時，開啟的人會看到「這個檢視已不存在」並回到預設畫面。

### 14.2 收件匣

「收件匣」只列出**需要你處理**的事，導覽列上的數字是未讀數。

![收件匣](user-guide/img/24-inbox.png)

| 類型 | 什麼時候出現 | 誰會看到 |
|---|---|---|
| 提問 | agent 在等人回答 | 專案的 operator、owner |
| 核准任務 | 任務在等核准 | owner（建立任務的人自己除外） |
| 核准規格 | 規格有草稿等核准 | owner（寫這一版的人自己除外） |
| 核准合併 | 任務在等核准合併 | owner |
| 放行 | 任務已核准但還在暫停 | operator、owner |
| 需要處理 | 認證失效、執行中斷、重試用盡等 | 專案層級的問題：operator、owner；agent 本身的問題：fleet_admin |

- 項目是從目前的狀態算出來的：事情處理完，項目就自己消失，不用手動封存。
- 點一個項目會把它標為已讀，並帶你到處理的地方（提問會直接捲到任務頁的提問區）。
- 可以依類型篩選；「全部標為已讀」會把所有未讀都標掉，不只是目前篩選的類型。
- 鍵盤：`J`／`K` 移動，`Enter` 開啟，`U` 切換已讀／未讀。

### 14.3 Insights

「Insights」顯示一段期間（7、30 或 90 天）內的交付情況，可以選一個或多個專案。

![Insights](user-guide/img/25-insights.png)

- **完成任務數**：可以點，會開啟已套用相同專案與「完成」狀態的任務頁。
- **Lead time 中位數**：任務從建立到完成花的時間。
- **一次通過率**：沒有重做就完成的任務比例；**平均開發次數**：每個完成的任務平均跑了幾次開發。
- **CI 失敗率**：期間內結束的 pipeline 中失敗的比例。
- **各階段停留時間**：規劃、待開始、開發、審查與驗證、等待合併各花多久（中位數），用來看時間卡在哪一段。
- **等人的時間**：等核准、等核准合併、等回答提問各花多久（中位數）。
- **Agent 表**：每個 agent 的開發、審查、驗證次數與成功數，以及最常見的失敗原因。

沒有資料的指標顯示「—」，不會顯示 0 或 100%。每個指標各自計算樣本，所以某段期間沒有完成任務時，CI 失敗率仍然可能有數字。時間一律以人看得懂的單位顯示（分鐘、小時、天）。

### 14.4 里程碑與專案健康度

每個專案的頁面上方有一排頁籤：依賴圖、規格、里程碑、Agent 指引、Repository。

「里程碑」頁可以替專案建立里程碑（名稱與目標日期），並寫一段「狀態備註」。

![里程碑](user-guide/img/26-milestones.png)

- operator 與 owner 可以新增、改名、改日期、刪除里程碑；viewer 只能看。
- 任務頁的資訊區可以把任務指到某個里程碑；任務頁的清單可以依里程碑篩選與分組。

  ![任務頁：依里程碑分組](user-guide/img/23-tasks-by-milestone.png)

- 里程碑的進度 = 已完成 ÷ 該里程碑內未取消的任務數。
- 日期以台灣時間計算。

**健康度是系統算出來的，不能手動設定**，總覽頁的專案表會顯示它和原因：

| 健康度 | 條件（符合任一項） |
|---|---|
| 落後 | 有任務失敗或需要處理；有里程碑已過目標日期但還沒完成 |
| 有風險 | 有提問超過 24 小時沒人回答；有核准等超過 48 小時；有任務受阻或暫停超過 72 小時；有里程碑 3 天內到期而完成度低於 80% |
| 正常 | 以上都沒有 |
| 沒有活動 | 專案沒有進行中的任務 |

把滑鼠移到健康度標記上（或用鍵盤聚焦）可以看到是哪幾個原因。總覽的專案表依健康度排序，落後的排最前面，並顯示下一個里程碑。

### 14.5 Agent 指引

「Agent 指引」頁讓專案 owner 寫給 agent 的長期要求，例如文字用語、不能動的地方、要遵守的慣例。

![Agent 指引](user-guide/img/26b-guidance.png)

- 只有 owner 能編輯，最多 4,000 字。儲存不需要第二個人核准，但每次儲存都會留下版本與稽核紀錄，可以看舊版本的內容。
- 指引會放進 agent 每次執行的提示裡，位置在規格與任務內容之後，標明是專案 owner 的要求。開發 agent 把它當成要遵守的要求；審查與驗證 agent 只把它當背景資訊。它不能改變系統規則，審查、驗證與核准合併一定會進行。
- 任務開始執行（agent 領到工作）的那一刻就固定用當時的版本；之後再改指引，只會影響之後才開始的執行。任務頁的執行紀錄會顯示每次執行用的是第幾版指引。
- 兩個人同時編輯時，後儲存的人會被告知內容已經被更新，可以重新載入最新版本再改，不會直接蓋掉別人的修改。
- 有未儲存的修改就離開頁面時會先詢問。
- 指引裡不要寫密碼或 token。疑似憑證的字串在送給 agent 前會被遮蔽。

### 14.6 指令選單與快捷鍵

按 `Ctrl+K`（macOS 為 `⌘K`）或右上角的「搜尋」開啟指令選單。

![指令選單](user-guide/img/27-palette.png)

- 沒有輸入時列出可以前往的頁面；輸入文字可以找專案（以及它的依賴圖、規格、里程碑等頁籤）、任務（依標題）、儲存的檢視。
- `↑`／`↓` 選擇，`Enter` 前往，`Esc` 關閉並回到原本的位置。
- 只會找到你有權限的東西；沒有對應角色時，「Repo 設定」等管理頁不會出現。
- 找不到時顯示「找不到符合的項目」；某一種資料暫時讀不到時會說明並可以重試，不會當成沒有結果。

在任何頁面按 `?`（不在輸入框裡時）會顯示所有快捷鍵。

---

## 附錄

### A. 管理員指令速查

指令都在 `command-center/` 下執行，先 `set -a; . .state/s1.env; set +a`。

| 目的 | 指令 |
|---|---|
| 建立／重設帳號 | `PW=... scripts/engine-admin.sh ensure-user --username alice --password-env PW`（密碼至少 12 字元） |
| 停用帳號 | `scripts/engine-admin.sh disable-user --username alice` |
| 綁定 Planka 看板 | `scripts/engine-admin.sh bind-board --planka-board-id <看板 ID> --list-mapping '{"backlog":"…","ready":"…","running":"…","review":"…","done":"…"}'` |
| 替既有看板加「等待處理」欄 | `scripts/engine-admin.sh board-add-waiting --project-id <ID> --create`，或 `--all` 一次處理全部（§12.4） |
| 讓 Planka 使用者的拖曳和 `/cc` 留言算某個帳號的操作 | `scripts/engine-admin.sh link-planka-user --username alice --planka-identifier <Planka 帳號或 email>` |
| 授權／撤權 | `grant --username … --project-id … --role owner\|operator\|viewer`、`revoke …` |
| 專案用哪個 repo | `scripts/engine-admin.sh repo-bind --project-id <ID> --kind local\|gitlab [--target <GitLab target ID>]` |
| 註冊 agent | `register-agent --unix-user … --provider claude\|codex --capability dev --project-id … --token-out …` |
| 改 agent 狀態 | `agent-state --agent-id … --state idle\|draining\|disabled\|quarantined\|…` |
| 專案同時執行上限 | `project-limit --project-id … --max-concurrency N` |
| 停止環境 | `CC_STAGE=S1 scripts/env-down.sh`（資料保留在 docker volume） |

### B. 名詞

| 名詞 | 意思 |
|---|---|
| Candidate | 驗證過、準備合併的那個 commit |
| Attempt | 一次執行（開發、審查或驗證各算一次），重試會產生新的 attempt |
| Smoke | 合併後的快速健康檢查 |
| Evidence | 測試證據：影片、截圖、trace、log，有 sha256 與簽章 |
| Gate | 每個階段的驗收門禁。所有必要案例通過，且 owner 核准項目都完成，才是 GO |

### C. 重新產生截圖

截圖由 `tests/e2e/docs/user-guide.shots.ts` 產生。它會在 ccs1 建一個新的示範專案，用兩個只看得到示範專案的帳號（`guide_dev`、`guide_owner`，密碼每次隨機產生），從規格一路做到合併，然後逐頁截圖。

```bash
cd command-center; set -a; . .state/s1.env; set +a
CC_STAGE=S1 CC_ENV_FILE=$PWD/.state/s1.env E2E_BASE_URL=http://127.0.0.1:$CC_PLANKA_PORT \
  npx playwright test -c tests/e2e/docs/playwright.config.ts
```

§12、§13 的截圖（`18*`、`19*`）由 `tests/e2e/docs/f1f2.shots.ts` 產生，指令最後加上 `f1f2` 就只跑這一支。

§14 的截圖（`20*`–`27*`）由 `tests/e2e/docs/pm.shots.ts` 產生，指令最後加上 `pm.shots` 就只跑這一支。它用自己的兩個示範帳號（`guide_pm_dev`、`guide_pm_owner`），並把幾個任務直接寫成指定的狀態（只限測試環境），所以這個示範專案的任務沒有真的執行紀錄。

截圖會寫到 `docs/user-guide/img/`。這不是驗收測試，不產生證據，也不影響 gate。測試中心的截圖會用主機上最新一次、簽章驗證通過、含 C1-001 的正式 run。

### D. 畫面檢查（開發回歸）

畫面有一組開發用的 Playwright 檢查，不在凍結的驗收 catalog 裡，不算正式驗收證據。`UI-*` 是排版巡檢；`PM2-*`…`PM9-*` 是 §14 各畫面的行為檢查（對應 `docs/dev/tickets/pm/` 的驗收條件）：

| 檢查 | 內容 |
|---|---|
| `tests/e2e/ui/UI-001.spec.ts` | 測試執行頁：案例很多時，案例清單在表格內換行，不超出版面 |
| `tests/e2e/ui/UI-002.spec.ts` | 走過每一頁：1440px 與 1024px 都沒有橫向捲動；專案子頁有麵包屑；專案頁有各專案入口；狀態顯示中文；任務操作區在任務資訊之後且有內距；受阻原因寫前置任務名稱；排空不是主要按鈕；重跑區塊有內距；核准理由輸入框夠寬 |
| `tests/e2e/ui/UI-003.spec.ts` | 總覽的 Agent 表分頁：一頁 20 個、顯示頁數與總數、第一頁不能按上一頁、換頁後是另一批 agent |

```bash
cd command-center; set -a; . .state/s1.env; set +a
CC_STAGE=S1 CC_ENV_FILE=$PWD/.state/s1.env E2E_BASE_URL=http://127.0.0.1:$CC_PLANKA_PORT \
  npx playwright test tests/e2e/ui
```

等待處理與人工指定另有三個開發用的端到端檢查（同樣不在凍結的 catalog 裡），把上面指令最後的路徑換成 `tests/e2e/q7 tests/e2e/a7`：

| 檢查 | 內容 |
|---|---|
| `tests/e2e/q7/Q7-001.spec.ts` | Agent 提問 → 卡片進「等待處理」並貼出題目 → 在任務頁回答 → 同一個 agent 續跑；沒選答案不能送出 |
| `tests/e2e/q7/Q7-002.spec.ts` | 在卡片留言 `/cc help`、`/cc assign`、`/cc answer`：每則都有系統回覆；不存在的選項被拒絕；正確答案讓任務續跑 |
| `tests/e2e/a7/A7-001.spec.ts` | 任務頁指定 agent、改回自動、再指定；放行後只有被指定的 agent 領取；派工後選單鎖定 |
