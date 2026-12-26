# PM-RX3 審查報告：工作包 X3

審查者：claude-alarmchang（獨立審查，程式非本人撰寫）
日期：2026-12-24
對象：`0abb21fb test(pm/X3)`、`c0c86e88 feat(pm/X3)`，以及整合 commit `295be87d` 中與 X3 相接的部分（`inbox.tsx` 的 `#questions` 連結）。

## 結論：`approve`

沒有 blocker 或 major。X3 負責的四條驗收條件與提問定位都確實做到，範圍守在契約 §4 列的檔案內，沒有 overdesign。
下面有 4 個 minor，其中 2 個不在 X3 擁有的檔案裡，要由整合者決定是否處理；都不擋合併。

## 我做了什麼、沒做什麼

- 讀過：`README.md`、`PM-7.md`、`PM-9.md`、`ADR-0028`、`PM-CONTRACT.md`；兩個 X3 commit 的完整 diff；目前分支上的 `web/src/App.tsx`、`overview.tsx`、`milestones.tsx`、`inbox.tsx`、`common.tsx`、`route.ts`、`questions.tsx`（面板部分）、`pm-project.css`；五支 X3 的畫面測試，以及相接的 `PM5-12`、`PM8-006`；後端接點 `domain/milestones.py`、`domain/overview.py`、`scheduler/claim.py`、`domain/guidance.py`、`domain/runner_gateway.py`、`api/app.py` 的 `attempt_json`。
- 執行：`PYTHONPATH=tools:engine:runner .venv/bin/pytest tests/unit -q -p no:cacheprovider` → **1302 passed**。
- **未執行**：`npx tsc -p web`（這個環境不允許執行該指令）、所有畫面測試與整合測試（需要完整環境，依審查單由整合者執行）。所以下面「符合」的判定是讀程式得到的，不是看到測試通過。
- X3 沒有動後端、SQL 或 API；審查單第 3 點的 SQL／交易／分頁在這一包沒有對象。

## 1. 逐條驗收條件

| 條件 | 判定 | 依據 |
|---|---|---|
| PM7-R8 總覽：有「需處理」任務的專案顯示「落後」並排最上面；移上去看得到原因 | 符合 | 排序 `web/src/overview.tsx:8-17`、`:182`（落後→有風險→正常→沒有活動，同級依 `last_updated` 新到舊，`null` 排最後）；標記與原因 `overview.tsx:188` 用 `HealthBadge`（`milestones.tsx:61-71`，hover、focus 與 `title` 都顯示原因）；「下一個里程碑」欄 `overview.tsx:189`；空白列的 `colSpan` 已改成 6（`:212`）。後端：有 `NEEDS_ATTENTION` 任務時 `health` 為 `off_track`（`domain/milestones.py:29-31`、`:44`），而且健康度不受總覽的篩選條件影響（`domain/overview.py:42-47` 只傳專案 id）。 |
| PM7-R10 任務頁改里程碑後，里程碑頁籤的進度跟著變 | 符合 | `web/src/App.tsx:240-242` 掛 `MilestoneSelect`，`canEdit={canWrite(role)}`，存檔後 `task.reload`；`GET /tasks/{id}` 確實回 `milestone_id`（`domain/service.py:48`）。里程碑頁每次進入都重新讀取，數字會更新。viewer 只看到文字（`milestones.tsx:95-98`）。 |
| PM7-R14 專案頁籤列出現在專案底下每一頁、目前頁有標示；UI-001～003 回歸 | 符合（回歸未執行） | 頁籤由 `Crumb` 的 `tab` 參數提供（`common.tsx:103-110`，第一波已做），X3 只補測試 `PM7-202`。總覽列上既有的連結與 `data-testid` 都保留（`overview.tsx:205-207`）。我查過既有測試：用到 `dashboard-project` 的都以 `data-project-id` 選列（`tests/e2e/s3/P3-006/007/008`），沒有依賴列的順序，所以改成依健康度排序不會弄壞它們。 |
| PM9-R13 任務頁的 attempt 顯示用到的指引版本 | 符合 | `App.tsx:279`，`guidance_revision != null` 才顯示「指引 第 N 版」。後端 `attempt_json` 有回這個欄位（`api/app.py:181`）；指引被清空（空字串）時 claim 記的是 `null`（`domain/guidance.py:24-26`、`scheduler/claim.py:95`），所以不會出現「第 N 版」卻其實沒有指引的情況。 |
| 契約 §4.2：網址帶 `#questions` 時，提問面板掛載時捲動定位一次 | 符合（有一個邊界情況，見 minor 1） | `App.tsx:196-202`、`:265`。用 callback ref 加 `revealed` 旗標，面板因輪詢重畫不會再捲；新分頁與直接貼網址都會定位。`inbox.tsx:40` 與 `peek.tsx:129` 產生的連結都帶 `#questions`。 |

## 2. 權限與資料外洩

沒有發現問題。

- X3 沒有新增任何 API 呼叫的路徑；任務頁多出的 `GET /projects/{id}/milestones` 是第一波已有的、有專案權限才讀得到的端點。任務本身 403／404 時整頁在 `App.tsx:217` 就結束，不會畫出里程碑或 attempt。
- 里程碑下拉是否可編輯只看前端的 `role`，但真正的把關在後端 `PUT /tasks/{id}/milestone`；前端判斷錯最多是多顯示一個會被 403 的下拉。
- 指引版本號對 viewer 可見，符合 PM-9（有專案權限的人都能讀指引）。
- `#questions` 是網址片段，不會送到伺服器。
- 四眼原則：X3 沒有碰核准、派工或狀態；改里程碑不遞增 `version`、不影響核准（後端第一波已驗）。

## 3. 問題清單

### minor 1：`#questions` 留在網址上，之後才出現的提問面板會把頁面捲走
- 位置：`web/src/App.tsx:196-202`、`:265`
- 情境：使用者從收件匣開啟提問並回答，之後在同一個分頁按重新整理（網址仍帶 `#questions`，`revealed` 重設為 false），往下捲去看執行紀錄。幾分鐘後 agent 又提了一個問題，面板掛載，頁面被捲回面板，使用者正在讀的位置跑掉。進頁時提問已被別人答掉、或提問資料回得慢而使用者已先自己捲動，也是同樣結果。
- 這是整合時拿掉的舊做法原本有防的：`inbox.tsx` 舊版的 `revealQuestion` 在使用者按鍵、滾輪或點擊之後就放棄定位（見 `295be87d` 的 diff）。README UX 規則 7 要求更新時不跳動捲動位置。
- 建議：兩者擇一。(a) 第一次拿到 `questions` 資料後就把 `revealed` 設為 true，不論當時有沒有面板，這樣只有進頁時就存在的提問會定位；(b) 沿用舊做法，使用者一有 `wheel`／`keydown`／`pointerdown` 就設為 true。
- 測試：`PM7-204` 只測「定位後輪詢不再搶捲動」，沒有這個情境。

### minor 2：別人把任務指到新建的里程碑時，開著的任務頁顯示「（已刪除的里程碑）」
- 位置：`web/src/milestones.tsx:88`（清單只讀一次，`usePoll(..., 0, ...)`）、`:97`、`:112`；掛載點 `web/src/App.tsx:240-242`（任務每 2 秒輪詢）。**不在 X3 擁有的檔案**，是兩個元件接起來才出現的。
- 情境：A 開著任務頁。B 新增里程碑「v2」並把這個任務指過去。2 秒內 A 的任務輪詢拿到新的 `milestone_id`，但 A 手上的里程碑清單是進頁時讀的，沒有「v2」：operator 看到下拉選著「（已刪除的里程碑）」，viewer 看到「…」而且不會恢復，直到重新整理。里程碑被改名時也會一直顯示舊名稱。
- 建議：在 `MilestoneSelect` 裡，`value` 不在已讀到的清單中時重新讀一次清單（把 `value` 是否在清單內放進 `usePoll` 的 deps，或直接改成 5 秒輪詢）。

### minor 3：未登入時貼上 `…/tasks/<id>#questions`，登入後不會定位
- 位置：`web/src/common.tsx:57`（`/login?next=` 只帶 `pathname`）。**不在 X3 擁有的檔案**，是既有行為，但它讓契約 §4.2 要的「直接貼網址也能定位」在登入逾期時失效；query string 也同樣會掉（影響任務頁的篩選連結）。
- 情境：同事把收件匣的提問連結貼給 owner，owner 的登入已逾期 → 被導到登入頁 → 登入後回到 `/tasks/<id>`，沒有 `#questions`，不定位。
- 建議：`next` 改帶 `pathname + search + hash`；`Login` 既有的 `next.startsWith('/') && !next.startsWith('//')` 檢查照樣適用。

### minor 4：總覽沒有任何專案時，空白訊息叫使用者調整篩選
- 位置：`web/src/overview.tsx:212`
- 情境：剛建好帳號、還沒有任何專案權限的人打開總覽，沒有設任何篩選，看到「沒有符合的專案。請調整篩選條件。」，沒有可調整的東西。
- 建議：有篩選時維持現在的文字；沒有篩選時顯示「你目前沒有任何專案的權限。」（與專案頁 `App.tsx:142` 同一句）。

## 4. 測試

| 測試 | 實作拿掉或寫錯時會不會失敗 | 備註 |
|---|---|---|
| `PM7-201`（R8） | 會。排序拿掉時順序斷言失敗；標記、原因、里程碑欄各有斷言；另驗 1024px 不橫向捲動。 | dashboard 的回應是測試改寫的，所以它驗的是畫面，不是「真的有需處理任務 → 落後」。後端規則由 `tests/integration_pm/test_milestones.py` 驗（該檔有讀 `/dashboard`，`:137`、`:237`）。兩段合起來涵蓋 R8，但沒有一支測試從真的任務一路驗到畫面。可接受。 |
| `PM7-202`（R14） | 會（頁籤少一個或標示錯都會失敗）。 | — |
| `PM7-203`（R10、任務頁的 R11） | 會。走真的 `PUT`，再到里程碑頁看 0/0 → 0/1；viewer 沒有下拉。 | — |
| `PM7-204`（提問定位） | 會。320px 高的視窗下要求 `scrollY > 0`，定位拿掉就失敗；另驗輪詢不搶捲動。 | 缺兩個情境：網址沒有 `#questions` 時不捲動；minor 1 的「之後才出現的面板」。 |
| `PM9-101`（R13） | 會（有版本、`null`、沒有這個鍵三種都驗）。 | attempt 清單是測試給的假資料；API 真的回 `guidance_revision` 由 `tests/integration_pm/test_guidance.py:103`、`:131`、`:150` 驗。 |
| 相接：`PM5-12`（收件匣 → 定位） | 會。`inbox.tsx` 的連結若沒帶 `#questions`，`scrollY > 0` 失敗。 | 整合者改的 `hrefOf` 因此有測試保護。 |
| 相接：`PM8-006`（預覽 → 前往回答） | 定位拿掉時**多半不會**失敗。 | 視窗 1440×900，面板本來就在畫面內。不是 X3 的測試；定位已由 `PM7-204`、`PM5-12` 保護，僅供整合者參考。 |

沒有驗收條件完全沒有測試。

## 5. 超出或漏做

- 沒有超出工作單的功能。改動共 55 行，都在契約 §4 列給 X3 的範圍內（`App.tsx` 只動 `TaskPage` 的資訊區、attempt 清單與提問面板的外層）。
- 沒有漏做的驗收條件。

## 待確認（我沒有把握，沒有實際在瀏覽器驗證）

1. **總覽表格的圓角**：`overview.tsx:179` 為了讓原因提示不被裁掉，把表格設成 `overflow: visible`；`.table` 原本靠 `overflow: hidden`（`styles.css:18`）裁出圓角，表頭的底色可能因此在左上、右上角凸出卡片的圓角。請整合者看一眼畫面測試的截圖。
2. **用鍵盤改里程碑**：`MilestoneSelect` 一選就存，存檔期間把 `<select>` 設成 `disabled`（`milestones.tsx:109`）。在部分瀏覽器，有焦點的下拉用方向鍵每按一下就觸發一次存檔，而元件被停用時焦點可能遺失，鍵盤使用者要重新 Tab 回來。屬於第一波的元件，這一包才第一次掛到頁面上。
3. **定位後的鍵盤焦點**：定位只捲動，沒有把焦點移到提問面板；鍵盤使用者要從頁首一路 Tab 過去。工作單沒有要求，列出來供決定要不要做。
4. **`tsc` 未執行**：請整合者確認 `npx tsc -p web` 通過（我讀型別沒有看到問題：`Task & { milestone_id }`、`AttemptList`、`ProjectSummary` 都是在自己檔案內擴充，沒有改 `api.ts`）。
