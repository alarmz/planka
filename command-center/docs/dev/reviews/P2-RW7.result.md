# P2-RW7 審查：畫面包 W7（使用者管理與專案成員）

審查者：claude-ai02（獨立審查，未參與開發）｜日期：2026-12-26
範圍：`web/src/p2-users.tsx`、`web/src/p2-users.css`、`tests/web-unit/p2-users.spec.ts`、`tests/e2e/ui/U7-001.spec.ts`（commit `aae4a904`、`58917de0`）
對照：`docs/dev/tickets/p2/W7.md`、`docs/dev/P2-WEB-CONTRACT.md`、`docs/adr/ADR-0026-user-and-permission-admin.md`、`engine/cc_engine/api/p2_users.py`、`engine/cc_engine/domain/users.py`、`engine/cc_engine/domain/access.py`、`engine/cc_engine/api/app.py`（`_shape`／`_key`／`_user`／`/me`）、`web/src/api.ts`、`web/src/common.tsx`、`contracts/openapi/engine-v1.yaml`。

執行情況：`npx tsc -p web` 與 web-unit 這次**沒有跑成**（環境沒有核准執行這兩個指令）。下面的結論全部來自讀程式。e2e 依整合者說明已在測試 stack 通過，我沒有重跑。

---

## 1. 工作單逐項

| # | 項目 | 判定 | 依據 |
|---|---|---|---|
| 1 | `/settings/users` 限 `user_admin`；清單欄位、搜尋、分頁 | 符合 | 權限：`p2-users.tsx:162-163` 先讀 `/me`，不是 user_admin 就丟 403，交給 `Denied` 顯示（後端 `p2_users.py:19-23` 也會擋）。欄位：帳號、姓名在 `:234`；來源、狀態、最後登入在 `:235-236`；專案數在 `:237`；全域角色在 `:238`。搜尋與分頁在 `:267-273`，和後端 `q`／`page`、每頁 50、`next_page` 一致（`p2_users.py:36-51`）。無權限時的文字見 minor-3。 |
| 2 | 新增本機帳號，錯誤顯示中文原因 | 符合（有 minor-1） | 表單在 `:257-263`，請求在 `:183-185`，`email` 空白時不送。錯誤訊息對照在 `:20-24`：`invalid account fields` 對應後端 `p2_users.py:61-62`，`password must have…` 對應 `users.py:56`，`username_taken` 對應 `p2_users.py:70`。建立後會跨頁找到新帳號並篩出來（`:189-201`）。 |
| 3 | 停用／啟用（要確認）、後端擋下時顯示原因 | 符合 | 確認對話框在 `:211`，寫明對象與後果；請求是 `PATCH` 帶 `expected_version`、`disabled`（`:213`），和 `p2_users.py:88` 一致。自己那一列沒有停用按鈕（`:33-35`、`:245`）。`self_disable`、`last_user_admin` 都有中文對照（`:8`、`:10`）。 |
| 4 | 重設密碼：一次性密碼只顯示一次、複製、說明；AD 沒有這個按鈕 | 符合 | 請求在 `:220`，讀的欄位 `temporary_password` 和 `users.py:67` 一致。對話框在 `:109-136`，有說明（`:130`）、複製（`:122-127`），關閉後清掉 state（`:253`），`pagehide` 時也會關（`:119`）。AD 帳號沒有按鈕：`accountActions` 只在 `source === 'local'` 時給（`:34`、`:246`）。 |
| 5 | 全域角色勾選、每個角色附用途說明 | 符合（有 minor-2、minor-4） | 清單 `:26-31` 和後端 `GLOBAL_ROLES`（`users.py:14`）、openapi enum 一致；勾選元件在 `:239-243`。改自己的角色時勾選框是停用的（`:241`），對應後端 `self_role`（`p2_users.py:115-116`）。 |
| 6 | 預設授權規則：清單、新增、移除、套用（要確認、顯示筆數） | 符合 | 新增 `:282-292`、移除 `:298-301`、套用 `:304-310`。body、Idempotency-Key、`confirm: true` 都和 `p2_users.py:175-230` 一致；結果讀 `added`。選人只能從本頁帳號挑（`:289`），畫面上有說明（`:281`），可以接受。 |
| 7 | `/projects/:id/members`：owner 或 user_admin 可改，**其他成員唯讀** | **部分符合**（major-1） | 管理功能都做了：精確帳號查詢（`:324-333`）、加入（`:360-369`）、改角色（`:377-378`）、移除並確認（`:337`、`:379`）、`last_owner` 對照（`:11`）。但「其他成員唯讀」實際上走不到，原因見 major-1。 |
| 8 | 寫入帶目標的 `expected_version`；409 時重新讀取並提示 | 符合 | 帳號類請求帶 `u.version`（`:208`）；成員類請求帶 `member.version`（`:51-53`、`:342`），和 `p2_users.py:1` 的「membership writes share the target account's version」一致。規則與套用的後端沒有版本欄位，改靠 Idempotency-Key。遇到 409 時 `run` 會重讀（`:97`），並顯示 `version_conflict` 的訊息（`:14`、`:23`）。 |

## 2. 和後端逐個請求對照

| 畫面請求 | 後端 | 結果 |
|---|---|---|
| `GET /me`（`:162`、`:320`） | `app.py:905-913` 回傳 `id`、`roles` | 一致 |
| `GET /users?q=&page=`（`:138`） | `p2_users.py:35-51` | 一致；`q` 有 encode |
| `POST /users` + Idempotency-Key（`post`） | `_shape` 要求 username、password，選填 display_name、email；`replay` 呼叫 `_key` | 一致；沒有多送欄位 |
| `PATCH /users/{id}`，body `{expected_version, disabled}` | `p2_users.py:84-99`；PATCH 不需要 key | 一致 |
| `POST /users/{id}/reset-password`，body `{expected_version}` | `p2_users.py:101-108`；AD 帳號回 409 `external_account` | 一致；多帶的 key 會被忽略 |
| `PUT`／`DELETE /users/{id}/roles/{role}`，body `{expected_version}` | `p2_users.py:110-121` | 一致；DELETE 用 `remove()` 帶 body |
| `GET /projects/{id}/members`、`?username=` | `p2_users.py:123-152`（**owner 或 user_admin 才能讀**） | 欄位一致；權限問題見 major-1 |
| `PUT /projects/{id}/members/{uid}`，body `{expected_version, role}`；`DELETE`，body `{expected_version}` | `p2_users.py:154-167` | 一致 |
| `GET /default-grants` | 回傳 `id, user_id, role, …` | 一致 |
| `POST /default-grants`，body `{user_id, role}` + key；`DELETE /default-grants`，body `{user_id}` + key | `p2_users.py:175-214`；`replay` 需要 key | 一致 |
| `POST /default-grants/apply`，body `{confirm:true}` + key | `p2_users.py:216-230` | 一致 |

錯誤碼：後端在這組端點會丟出的 409 有 `username_taken`、`self_disable`、`self_role`、`last_user_admin`、`last_owner`、`rule_exists`、`external_account`、`version_conflict`、`idempotency_conflict`（`service.py:136`、`:232`），全部都有中文對照。400 的 `validation_failed` 有兩個特別處理的訊息，其他的落到通用說明。這一節沒有發現路徑、方法、欄位或 header 對不上。

## 3. 問題清單

### major-1 一般專案成員打開「成員」頁只看到「找不到此資源」，唯讀清單永遠不會出現
- 位置：`web/src/p2-users.tsx:319-321`、`:372`（唯讀分支）；後端 `engine/cc_engine/api/p2_users.py:19-25`、`:131-134`；入口 `web/src/App.tsx:146`。
- 情境：專案的 viewer 或 operator 在專案清單點「成員」（這個連結每個人都看得到）。`GET /projects/{id}/members` 走 `authorize(conn, request, pid)`，對不是 user_admin 的人要求 `owner`；`access.require` 回 403（`access.py:22-23`）。畫面於是只顯示 `Denied`：「找不到此資源，或你沒有此專案的權限。」，看不到成員清單。
- 影響：
  - 工作單第 7 項的「其他成員唯讀」做不到。
  - `canManage` 回 false 的分支（`:372` 的「（唯讀）」、`:378` 的純文字角色）在真實環境走不到，形同死碼。
  - web-unit 的 `canManage([], 'c', …) === false` 測的是一個不會發生的情境。
- 建議：
  - 這是後端行為。請整合者決定，兩條路擇一：
    - （a）後端讓 viewer 以上可以讀 `GET /projects/{id}/members`（不帶 `username` 的那種）；`?username=` 查詢與寫入仍限 owner／user_admin。畫面不用改。
    - （b）保持後端不變。畫面收到 403 時改成明講「只有專案擁有者或使用者管理員可以查看成員」，同時拿掉不可能的唯讀分支，入口連結由 App.tsx 的擁有者改成只對 owner 顯示。
  - 無論選哪一條，都要補一個 e2e：viewer 開成員頁看到的內容。

### minor-1 帳號重複（409）後，整個新增表單被清空
- 位置：`p2-users.tsx:97`、`:79`、`:254`。
- 情境：管理員填好帳號、姓名、email、密碼後送出，後端回 409 `username_taken`。`run` 對 409 呼叫 `refresh()`，revision 改變，`data` 變成 undefined，`{data && <fieldset>}` 被卸載後重新掛載。結果帳號、姓名、email 全部消失（密碼本來就會清），使用者要從頭重打。
  - 同樣的事也發生在任何 403／404／409（例如 `rule_exists`）之後。
  - 400 錯誤（例如密碼太短）不在重讀清單裡，所以沒這個問題。兩種錯誤的行為不一致。
- 建議：重讀時保留上一份快照，讓表單維持掛載，只在新資料到時替換。或者對建立帳號這種沒有目標版本的請求，遇到 `username_taken` 不重讀。

### minor-2 授予全域角色（含 `user_admin`）只要點一下勾選框，沒有確認
- 位置：`p2-users.tsx:226`（只有 `!add` 時才確認）。
- 情境：管理員展開某列的「全域角色與用途」，誤點 `user_admin` 或 `repo_admin`，對方立刻取得系統管理權限，畫面沒有任何確認。契約 §4 規定「會影響別人的操作要先確認，寫明對象與後果」；授予管理權限的影響比移除更大。
- 建議：加入角色時也要確認，寫出對象帳號、角色、能做的事（可以直接引用 `globalRoles` 的說明）。

### minor-3 用户管理頁的 403／404 顯示「此專案的權限」，同時對規則或帳號已被刪除的情況說成「沒有權限」
- 位置：`p2-users.tsx:63-65`、`common.tsx:78`。
- 情境：
  - 一般使用者開 `/settings/users`，看到「找不到此資源，或你沒有此專案的權限。」。這一頁跟專案無關。
  - 另一種情況：兩位管理員同時移除同一條預設規則，後到的人收到 `DELETE /default-grants` 回的 404 `not_found`（`p2_users.py:200-202`），畫面也說「沒有此專案的權限」。實際上是規則已經被移除了。
- 建議：`Failure` 在 `UsersPage` 對 403 顯示「需要使用者管理員（user_admin）權限」。寫入時的 404 走 `userMessage`，顯示「對象已不存在，清單已重新整理」，不要沿用 `Denied`。

### minor-4 `project_creator` 的用途說明漏了「核准／拒絕提案」
- 位置：`p2-users.tsx:30`；後端 `engine/cc_engine/domain/planning.py:188-189`（`project_creator` 可以 accept 或 reject 任何提案）。
- 情境：管理員看到說明寫「建立與匯入專案」，就把這個角色給了某人。對方其實也能核准或拒絕所有人的提案。
- 建議：說明改成「建立與匯入專案，並可核准或拒絕提案」。

### minor-5 每次讀取都可能為了規則姓名掃過全部帳號頁
- 位置：`p2-users.tsx:140-154`、`:165`。
- 情境：只要有一條預設規則的對象帳號排在字母順序後段，或者目前的搜尋結果裡沒有這個人，每次載入、搜尋、換頁、任何寫入後的重讀，都會從第 1 頁起依序 `GET /users?page=n`，直到找到為止。
  - 接 AD 之後帳號可能上千，一次操作就要等幾十個依序請求。
  - 其中任何一頁失敗，整頁都會變成錯誤。
- 建議：在快照之間快取 id → 帳號名稱，只補查缺少的。長期做法是請後端在 `GET /default-grants` 直接帶回 `username`。

## 4. 安全檢查

- 密碼輸入用 `type="password"`、`autoComplete="new-password"`（`:261`）。送出前先清 DOM（`:180`），從 FormData 刪掉（`:186`），沒有放進 React state。
- 一次性密碼只存在 `secret` state 和對話框 DOM，關閉、Esc（`onCancel`）、`pagehide` 時清除。沒有寫進網址、localStorage、console、notice。e2e 也關了 trace、video、screenshot（`U7-001.spec.ts:55`）。
- 錯誤訊息只用對照表，不回顯後端的 `message`（web-unit 第 1 個測試的 `private` 斷言有檢查這點）。
- 所有後端字串都以 JSX 文字輸出，沒有 `dangerouslySetInnerHTML`。本包沒有外部連結或導頁目的地（`go` 只傳給 `Crumb`）。
- 沒有權限時：
  - 使用者頁：先檢查 `/me`，不是 user_admin 就整頁不渲染，選單入口由 App 控制。
  - 成員頁：沒有管理權時不顯示管理區塊。
- 沒有發現 blocker 級的安全問題。

## 5. 行為

- 三種狀態：`useSnapshot` 的 status（`:100-105`）有載入中、錯誤加重試；各清單有空白文字（`:277`、`:294`、`:373`）。成員查詢查無資料時有提示（`:359`）。
- 重複送出：`busy` 守門（`:87`），fieldset 在 busy 或一次性密碼顯示中時停用（`:254`、`:352`）。
- 輪詢：`usePoll(..., 0, …)` 不輪詢；元件卸載時 `alive=false`，不會在離開頁面後繼續。
- 409：重讀並提示，e2e 有實際用兩個分頁驗證（`U7-001.spec.ts:88-99`）。
- 確認對話框：停用／啟用、重設、移除角色、移除成員、降級、移除規則、套用都有確認，也寫了對象與後果。缺的是「加入角色」（minor-2）。
- 鍵盤：都是原生按鈕、勾選框、select、`details/summary`、`<dialog>` 加 `showModal`，可以完整用鍵盤操作。

## 6. 測試

web-unit：
- 第 1 個測試：`last_user_admin` 和 `last_owner` 都只檢查「最後一位」，`self_disable` 和 `self_role` 都只檢查「自己」。兩組訊息互相對調時測試不會失敗。`idempotency_conflict`、`offline`、「未知代碼但 409 → 版本衝突」的備援都沒有測到。
- 第 3 個測試：`canManage` 的 false 情境在真實後端不會發生（major-1）。
- 第 4 個測試：沒有測 `next_page: null` 的終止條件。
- 整體來說，純函式寫錯時大多會失敗；但畫面有沒有接上這些函式（例如 AD 列真的沒有重設按鈕）只能靠 e2e 證明。

e2e（`U7-001.spec.ts`）：
- 沒有恆真斷言，也沒有只測攔截回應的斷言。U7-001 的「停用後 `/me` 回 401」、U7-004 的「用 API 驗證授權」都是驗證真實後端的結果。
- U7-003 的「重新整理後看不到密碼」本身意義較弱（任何 SPA 重新整理都會成立），但確實符合工作單的要求。

工作單有寫但 e2e 沒有走到的路徑：
- 第 2 項：帳號重複、前後空白、密碼太短時，畫面上顯示的中文錯誤。
- 第 3 項：啟用帳號。
- 第 4 項：AD 帳號沒有重設按鈕（測試 stack 可能沒有 AD）。
- 第 5 項：全域角色的勾選和取消，以及不能改自己。
- 第 7 項：`last_owner` 被擋時顯示原因；非 owner 成員開成員頁；專案 owner（非 user_admin）管理自己專案。後者是 ADR 的 U7-002 後半，目前沒有測。
- 第 1 項：分頁。
- 寬度檢查只做了使用者頁，成員頁沒做。

## 7. 超出工作單或漏做
- 沒有發現超出範圍的功能。
- 漏做的就是 major-1 的唯讀清單（受後端限制）。

## 待確認（沒有把握，不列入問題）
1. `Temporary` 的 `useEffect` 依賴 `close`，而 `close` 是 `UsersPage` 每次渲染都新建的箭頭函式（`:253`、`:121`）。父元件每次重新渲染（例如 `setBusy(false)`）都會再呼叫一次已開啟對話框的 `showModal()`。依現行 HTML 規範，已開啟的 modal 會直接 return，e2e 在 Chromium 也通過；較舊的瀏覽器會丟 `InvalidStateError`。建議把 `close` 用 `useCallback` 固定，或讓 effect 只跑一次。
2. ADR-0026 §2.3 寫「套用到全部既有專案需二次確認」。畫面只有一次 `confirm()`，加上後端的 `confirm:true`。這算不算「二次」請 owner 或整合者判定。
3. 後端 `POST /users` 沒有設定 `must_change_password`（`p2_users.py:71-75`），所以新帳號用初始密碼登入時不會被要求改密碼。這和整合者在工作單建議的 e2e「用它登入並被要求改密碼」不符（U7-001 是直接登入成功）。這屬於後端或 ADR 的問題，不是 W7 的。
4. 用帳號查詢加入成員時，可以查到並加入**已停用**的帳號，畫面也沒有標示（後端沒有回傳 `disabled`）。是否要擋，請確認。

## 結論
**changes_requested**

主要原因是 major-1：工作單第 7 項「其他成員唯讀」實際做不到，一般成員點了每個人都看得到的「成員」連結，只會看到「找不到此資源」。需要整合者先決定改後端還是改畫面的處理方式。其餘都是 minor，可以一起修。請求的路徑、方法、欄位、Idempotency-Key、`expected_version`、錯誤碼與後端逐一對照，沒有發現錯誤。
