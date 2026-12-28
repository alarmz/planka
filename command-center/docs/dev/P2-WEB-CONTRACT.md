# Phase 2 第二波（畫面）開發契約

整合者維護。第一波（後端）已合併在 `cc/p2`。這份講五個畫面包各自擁有哪些檔案、怎麼接；每一包「要做到什麼」在 `docs/dev/tickets/p2/W*.md`。

## 1. 工作方式（每一包都一樣）
1. 必讀：你的工作單、工作單列出的 ADR 段落與後端回報（`docs/dev/reviews/P2-*.report.md`，API 的實際形狀以它和 `contracts/openapi/engine-v1.yaml` 為準）、這份契約。
2. **只改自己擁有的檔案（§2）**。需要動別的檔案時不要改，在回報寫出要改什麼、為什麼。
3. TDD：先寫測試、確認失敗，失敗輸出存 `.cc-dev/RED.txt`；再實作到通過，輸出存 `.cc-dev/GREEN.txt`。不可刪測試、弱化 assert、skip、xfail。測試名稱或註解標上驗收編號。
4. 測試放哪裡：
   - 純函式（訊息對照、表單檢查、狀態 → 可用動作、步驟判斷）→ `tests/web-unit/<你的檔名>.spec.ts`，照 `tests/web-unit/views.spec.ts` 的寫法；`npx playwright test -c tests/web-unit/playwright.config.ts`（不開瀏覽器，你可以執行）。畫面裡的判斷盡量抽成純函式來測。
   - 畫面流程 → `tests/e2e/ui/<前綴>-<序號>.spec.ts`，照 `tests/e2e/ui/PM9-001.spec.ts` 的寫法（檔頭 Given／When／Then、`case_id` annotation、`webLogin`、`seedBoard`）。**你的環境連不到測試 stack，由整合者執行**；照樣要寫，回報標「未執行」。需要 `tests/e2e/fixtures` 沒有的輔助（例如用管理 API 建帳號、指定全域角色）時，寫在自己的 spec 檔裡，並在回報說明。
5. 你可以執行的驗證（在 `command-center/` 下）：`npx tsc -p web`、上面的 web-unit。
6. 不 commit。完成後把回報寫到 `.cc-dev/REPORT.md`：逐條驗收 → 測試與結果（通過／未執行）、改了哪些檔、需要整合者或別包配合的事、疑問。
7. 不連外部網路、不讀寫工作目錄以外的檔案、不輸出任何密碼或 token。不要中途停下來問問題：不確定時照 ADR 做最保守的選擇並寫進回報。
8. **不要改**：`web/src/App.tsx`、`common.tsx`、`api.ts`、`styles.css`、`route.ts`、`specs.tsx`、後端、contracts、別包的檔案。

## 2. 工作包與檔案擁有權
| 包 | 內容 | 擁有的檔案 |
|---|---|---|
| W7 | 使用者管理、專案成員（ADR-0026） | `web/src/p2-users.tsx`、`web/src/p2-users.css`、`tests/web-unit/p2-users.spec.ts`、`tests/e2e/ui/U7-*.spec.ts` |
| W3 | 提案、AI 起草、規格作者標示（ADR-0022） | `web/src/p2-proposals.tsx`、`web/src/p2-proposals.css`、`tests/web-unit/p2-proposals.spec.ts`、`tests/e2e/ui/G7-*.spec.ts` |
| W6 | Notion 整合設定、專案歸檔設定、歸檔按鈕（ADR-0025） | `web/src/p2-notion.tsx`、`web/src/p2-notion.css`、`tests/web-unit/p2-notion.spec.ts`、`tests/e2e/ui/N7-*.spec.ts` |
| W4 | 登入頁訊息、強制改密碼、登入設定頁（ADR-0023、ADR-0026 §2.2） | `web/src/login.tsx`、`web/src/p2-auth.tsx`、`web/src/p2-auth.css`、`tests/web-unit/p2-auth.spec.ts`、`tests/e2e/ui/D7-*.spec.ts` |
| W5 | 匯入既有專案精靈（ADR-0024） | `web/src/p2-import.tsx`、`web/src/p2-import.css`、`tests/web-unit/p2-import.spec.ts`、`tests/e2e/ui/I7-*.spec.ts` |

## 3. 已經接好的東西（不要改名、不要改 props）
空殼檔已經存在，整合者已在 `App.tsx`／`specs.tsx` 接好路由、選單與掛載點。你只要把空殼換成實作。

| 匯出 | 掛在哪裡 |
|---|---|
| `UsersPage({ go })` | `/settings/users`；選單「使用者」（有 `user_admin` 才顯示） |
| `ProjectMembersPage({ projectId, go })` | `/projects/:id/members`；專案清單每列的「成員」連結 |
| `ProposalsPage({ go })`、`ProposalPage({ proposalId, go })` | `/proposals`、`/proposals/:id`；選單「提案」、專案頁的「提出新專案」 |
| `SpecAuthorLabel({ authorKind, authorAgentId })` | 規格頁版本表的版本號旁 |
| `AiDraftButton({ projectId, specId?, role, go })` | 專案的規格清單標題下（沒有 `specId`）、規格頁標題下（有 `specId`） |
| `IntegrationsPage({ go })` | `/settings/integrations`；選單「整合」（有 `repo_admin` 才顯示） |
| `ProjectNotionPage({ projectId, go })` | `/projects/:id/notion`；專案清單每列的「Notion」連結 |
| `ArchiveButton({ projectId, kind, docId, role })` | 任務頁標題下（`kind="task"`）、規格頁版本表每個非草稿版本（`kind="spec"`，`docId` 是版本 id）。測試執行（`run`）的歸檔按鈕 W6 放在 `ProjectNotionPage` 或自己認為合適的自有畫面 |
| `Login()`、`PasswordGate({ me, children })`、型別 `Me` | `/login`；`PasswordGate` 包住所有登入後的頁面 |
| `AuthSettingsPage({ go })` | `/settings/auth`；選單「登入設定」（有 `user_admin` 才顯示） |
| `ImportPage({ importId, go })` | `/projects/import`（`importId = null`）、`/projects/import/:id`；專案頁的「匯入既有專案」 |

## 4. 共同做法
- 取資料用 `api<T>()`、`post()`、`put()`（`web/src/api.ts`）與 `usePoll`（`web/src/common.tsx`）；其他方法用 `api(path, { method: 'PATCH' | 'DELETE', body: JSON.stringify(...) })`。需要 `Idempotency-Key` 的請求照 `web/src/api.ts` 現有 `post` 的做法（先讀它怎麼產生 key；它不合用時自己帶 header）。帶 `expected_version` 的請求遇到 409 要重新讀取並告訴使用者「資料已被別人更新」。
- 型別宣告放在自己的檔案，不要改 `api.ts`。
- 樣式放自己的 css 檔並在自己的 tsx 檔 import；顏色只用 `styles.css` 的變數；沿用現有的 `.card`、`.table`、`.pill`、`.banner`、`.controls`、`.muted`、`.small`。
- 專案底下的頁面，頁首用 `<Crumb projectId={projectId} go={go} trail={[{ label: '成員' }]} />`（**不要**傳 `tab`）。
- 錯誤一律顯示成人看得懂的中文（對照表寫成純函式並測試）；403／404 用 `common.tsx` 的 `Denied`。沒有權限的人看不到操作按鈕，直接開網址時顯示無權限而不是空白。
- 每個清單／表單都要有三種狀態：載入中、沒有資料、錯誤。所有操作鍵盤可完成；互動元素有 `data-testid`；1024px 寬不出現橫向捲動。
- 畫面文字用繁體中文（台灣用語）；`data-testid`／`data-state` 用英文原值。
- 密碼、key 這類輸入：`type="password"`、`autoComplete="off"`（或 `new-password`），送出後立刻清空欄位與 state；畫面上只顯示後四碼或「已設定」；不可寫進 `localStorage`、網址、`console`。一次性密碼只顯示這一次，離開或重新整理就看不到，畫面要明講。
- 會影響別人的操作（停用帳號、移除成員、移除 key、套用預設授權、退回／拒絕提案、建立專案）要先確認，確認文字寫明對象與後果。
