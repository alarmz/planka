# FIX-W4 回報（W4 審查後的修正）

依據：`docs/dev/tickets/p2/FIX-W4.md`、`docs/dev/reviews/P2-RW4.result.md`、`docs/dev/P2-WEB-CONTRACT.md` §1。沒有 commit。

## 結果

- 審查的 6 個 major（第 1–6 項）＋「測試可能在失敗報告中洩漏密碼」都修了；minor（第 7–11 項、補查的兩項、瀏覽器回歸的覆蓋缺口）都修了，沒有略過的。
- 我能執行的驗證：
  - `npx playwright test -c tests/web-unit/playwright.config.ts` → **236 passed**（其中 `p2-auth.spec.ts` 37 個）。輸出在 `.cc-dev/GREEN.txt`。
  - `npx tsc -p web` → 無錯誤。`npx tsc -p .`（含 tests）→ 我的檔案無錯誤。
  - 修正前的失敗輸出在 `.cc-dev/RED.txt`（`p2-auth.spec.ts` 19 failed／18 passed：所有 FIX 測試與被修正改到的舊測試都先失敗）。
- **e2e（`tests/e2e/ui/D7-*.spec.ts`）：未執行**（我的環境連不到測試 stack），由整合者執行。其中有幾段要等整合者改完 `App.tsx` 才會通過，見「需要整合者配合」。

## 逐項對照

「單元」＝ `tests/web-unit/p2-auth.spec.ts`（通過）；「e2e」＝未執行。

| 審查項目 | 做了什麼 | 修正被還原就會失敗的測試 |
|---|---|---|
| 1 major 整個登入後畫面被擋 | `PasswordGate` 必須改密碼時自成一頁：自己有「Command Center」標題、「請先變更密碼」、登出；props 不變。另外 `me = null`（`/me` 讀取失敗）時**不再放行頁面**，改顯示錯誤＋「重試」＋「登出」（新函式 `gateMode`）。 | 單元 `FIX-W4-1 gateMode`、`W4-3 PasswordGate`（h1、null 不渲染子頁、`gate-unknown`／`gate-retry`／`gate-logout`）。e2e D7-102：全頁只有改密碼表單的元素、沒有 `header.top`／`nav-*`／`sync-status`、2.5 秒內沒有任何 `/me`、`/auth/*` 以外的 API 請求。 |
| 2 major 登入密碼留在 DOM | 先組好請求內容並**立刻清空密碼欄**（`takeCredentials`），等待時兩個欄位與按鈕停用，失敗後焦點回密碼欄、不再清一次。登入頁維持 `current-password`；改密碼表單「目前的密碼」改 `off`，新密碼 `new-password`。 | 單元 `FIX-W4-2 登入`、`W4-1 登入頁`（current-password 仍在）、`W4-3 PasswordGate`（off×1、new-password×2、沒有 current-password）。e2e D7-101c（攔住回應：等待中欄位已空且停用、只送一次、放行後焦點回密碼欄）。 |
| 3 major 登出失敗仍顯示登入頁 | 新的 `signOut(call)`：只有伺服器回成功、或確認工作階段已失效（401）才算登出；否則留在原頁、顯示警告、可再按。包成 `LogoutButton`，改密碼頁與「讀不到帳號」頁都用它。 | 單元 `FIX-W4-3 登出`（6 種情況）、`FIX-W4-3 登出按鈕`。e2e D7-102 末段（攔掉一次 logout：留在原頁、`/me` 仍 200、再按才到 `/login`）。 |
| 4 major 409 後重讀失敗卻說成功 | 流程抽成純函式 `changePassword`／`rereadAccount`。重讀失敗 → 舊版本作廢、訊息是「…但重新讀取失敗」、欄位與送出停用，只剩「重新讀取」；讀到新版本才能再送。 | 單元 `FIX-W4-4 409 版本過期`、`FIX-W4-4 改密碼`。e2e D7-102 (a)(b)(c)：重讀恰好一次、下一次送出帶的就是重讀到的版本、重讀 500 時不能送。 |
| 5 major 五項設定（整合者補充：拿掉） | 拿掉連接埠、Base DN、查詢帳號 DN、使用者篩選、CA 憑證五列與「這一版的伺服器不回報」說明，`settingsRows`／`unreportedFields` 與型別上的選用欄位一併刪除。設定卡只剩主機、伺服器憑證到期日、查詢帳號密碼檔。 | 單元 `FIX-W4-5 設定頁只顯示 ADR-0023 §2.4 的項目`（伺服器多回欄位也不顯示）。e2e D7-103、D7-104。舊測試 `W4-5 設定列` 依整合者指示刪除。 |
| 6 major 回應遺失時誤導 | 改密碼沒收到回應 → 「無法確認密碼是否已變更」，立刻重讀 `/me`：已不用改 → 放行；仍須改 → 「已向伺服器確認：密碼沒有變更」；還連不上 → 鎖住表單，只剩「重新確認」。測試連線沒收到回應 → 「沒有收到測試結果，無法確認測試有沒有執行」。 | 單元 `FIX-W4-6 改密碼的回應遺失`、`W4-3 改密碼錯誤對照：其他情況`、`W4-6 測試連線的錯誤對照`。e2e D7-102 (d)、D7-104b 第 2 段。 |
| major 測試可能洩漏密碼 | D7-101／102：密碼欄是否清空、儲存與網址是否含密碼，都先變成布林值再斷言（涵蓋一次性密碼，另加 sessionStorage 與可讀 cookie）；攔截到的請求只留欄位名稱與版本；輸入密碼改走 `typeSecret`／`typeKeys`，失敗時不帶 Playwright 的 call log（它會引用輸入值）。 | 單元 `FIX-W4 瀏覽器測試不拿密碼當斷言的值`（掃 D7-101／102 的原始碼，出現舊寫法就失敗）。 |
| 7 minor 短密碼的中文說明 | 改密碼表單加 `noValidate`，一律由 `passwordProblem` 檢查並顯示中文。D7-102 不再手動關閉驗證。 | 單元 `W4-3 PasswordGate`（`novalidate`）。e2e D7-102。 |
| 8 minor 長度計算 | 密碼與要查的帳號名稱都按碼點算（`codePoints`）；拿掉輸入框的 `minLength`／`maxLength`。 | 單元 `FIX-W4-8`。 |
| 9 minor 密碼檔修復指示 | 缺檔的處理方式直接寫出權限（chmod 640、其他使用者讀不到），不再說「下一項」；AD 未啟用但權限不對時也顯示處理方式（未啟用＋缺檔仍不當成錯誤）。 | 單元 `W4-5 密碼檔狀態`、`FIX-W4-9`。e2e D7-104b 第 5、6 段。 |
| 10 minor 重新讀取 | 設定頁改用自己的狀態（純函式 `settingsStep`／`showsProbe`）：讀取中按鈕停用並顯示「重新讀取中…」、不會再開一次；每次重讀測試表單重新掛載（舊結果不留），讀取中不顯示測試表單。重讀失敗時保留上一次內容並標明可能過期。 | 單元 `FIX-W4-10`。e2e D7-104b 第 1、3 段。 |
| 11 minor 來源被拒 | 403 `cross_origin` 在登入、改密碼、登出、測試連線各有自己的說明（指向 `CC_PUBLIC_URL` 與反向代理），不再說成帳密錯／目前密碼錯／缺角色。 | 單元 `FIX-W4-11`、兩個錯誤對照測試。e2e D7-101b、D7-104b。 |
| 補查 minor：測試連線 403 後舊卡片還在 | `ProbeForm` 收到 403（非 cross_origin）時通知父頁重讀設定 → 被拒就清掉設定與表單。 | 單元 `FIX-W4-10`（401／403／404 清資料）。e2e D7-104b 第 4 段。 |
| 補查 minor：登入欄位缺 data-testid | 加 `login-username`、`login-password`、`login-submit`；`login-form` 與 `name` 不變。 | 單元 `W4-1 登入頁`。 |
| minor 測試有效性／覆蓋缺口 | 單元：失敗原因文字互不相同並各有關鍵字。e2e：D7-101c（延遲回應）；D7-102 全頁／請求數／重讀次數／確切版本／重讀失敗／登出失敗；D7-103 比對到期日原值（新屬性 `data-expires`）、密碼掃描不可為空集合並有對照組、把走的 AD 分支寫進 annotation；D7-104b（成功後重讀失敗、換主機、權限變更）；新檔 D7-105（空專案時 AD／本機兩種身分的提示，與有專案時不顯示的反例）。 | — |

## 改了哪些檔（都是 W4 擁有的）

- `web/src/login.tsx`、`web/src/p2-auth.tsx`、`web/src/p2-auth.css`
- `tests/web-unit/p2-auth.spec.ts`
- `tests/e2e/ui/D7-101.spec.ts`、`D7-102.spec.ts`、`D7-103.spec.ts`、`D7-104.spec.ts`（整合者先前的改動都保留：前置條件、`consoleGuard.allow`、狀態相依的斷言）；新增 `tests/e2e/ui/D7-105.spec.ts`
- 新寫的 e2e 凡是故意製造 4xx／5xx／斷線的，都照既有寫法用 `consoleGuard.allow(...)` 宣告。

## 介面變動（props 都沒變）

- `login.tsx` 新匯出：`signOut(call)`、`LogoutButton({ testid?, disabled?, onStart? })`、`gateMode(me)`、`changePassword`、`rereadAccount`、`takeCredentials`、`codePoints`、`isOriginRefused`、`originRefusedText`、型別 `Call`／`GateStep`／`RereadWhy`。既有的 `Login`、`PasswordGate({ me, children })`、`NoAccessHint`、`Me`、`gateShowsForm` 簽名不變。
- `p2-auth.tsx`：移除 `settingsRows`、`unreportedFields`；新匯出 `settingsStep`、`showsProbe`、`SETTINGS_START`；`ProbeForm` 多一個選用的 `onDenied`。`AuthSettingsPage({ go })` 不變。
- 新的 `data-testid`：`login-username`、`login-password`、`login-submit`、`password-reread`、`password-logout-error`、`gate-unknown`、`gate-retry`、`gate-logout`、`gate-logout-error`；`auth-cert` 多 `data-expires`。移除：`auth-port`、`auth-base_dn`、`auth-bind_dn`、`auth-user_filter`、`auth-ca_file`、`auth-unreported`。
- API 請求與回傳形狀沒有變（仍是 RW4「六個請求逐一核對」那六個）。

## 需要整合者配合

1. **`App.tsx`（第 1 項）**：照工作單的規劃改（`/me` 未回應不渲染登入後內容；必須改密碼時不渲染外框，只渲染 `PasswordGate`）。D7-102 有三個斷言依賴這個改動，在目前的 `App.tsx` 上會失敗：全頁只有 `password-*` 元素、沒有 `header.top`／`nav-inbox`／`nav-tasks`／`sync-status`、2.5 秒內沒有受限的 API 請求。
2. **`App.tsx` 的 `/me` 失敗**：`PasswordGate` 現在收到 `me = null` 會顯示「讀不到你的帳號資料…」＋重試＋登出，不掛載子頁。目前的 `Shell` 在 `/me` 失敗時傳 `null`，所以即使 `App.tsx` 還沒改，行為也已經是「擋住並可重試」（重試＝重新載入頁面）。若整合者自己處理 `/me` 失敗，只要不在失敗時渲染 `PasswordGate` 即可，兩者不衝突。
3. **`App.tsx` 的 `Shell` 登出（第 3 項的另一個入口）**：目前仍是「失敗也跳登入頁」。請改用 `login.tsx` 的 `LogoutButton`（`<LogoutButton />`，預設 `data-testid="logout"`，失敗時在按鈕旁顯示 `logout-error`），或直接呼叫 `signOut(api)` 自行顯示訊息。這不是我的檔案，我沒有動。
4. **OpenAPI（RW4 表格裡的 minor）**：`POST /auth/login` 的規格漏列 400、503（`ad_unavailable`）。`contracts/` 不是我的檔案，沒有動。
5. **e2e 的 trace**：`playwright.config.ts` 是 `trace: 'on'`、`video: 'on'`。我修的是「失敗報告（斷言訊息、call log）不出現密碼」；trace 檔本身仍會記錄每個 `fill` 的值（所有用 `webLogin` 的案例都一樣，不限 W4）。D7-101／102 輸入的是隨機的一次性值與測試帳號密碼。要不要處理 trace 屬於共用設定，請整合者決定。

## 做了保守選擇的地方

- **`me = null` 一律擋住**：工作單只要求必須改密碼時自成一頁；審查第 1 項另外指出 `/me` 失敗時直接掛載目標頁。我選擇在 `PasswordGate` 內就擋（失敗時不放行），而不是只等 `App.tsx` 改。原本固定「null 放行」的單元斷言（審查也點名要更新）改成相反。
- **改了三個舊斷言的期望值**（都是審查要求改變的行為，不是弱化）：`changePasswordErrorText(0)`、`probeErrorText(0)` 的文字；`PasswordGate` 的 `autocomplete`（原本固定 `current-password`）與 `me = null`。刪了一個測試：`W4-5 設定列`（整合者指示拿掉那五列與其測試），以 `FIX-W4-5` 取代。
- **5xx 不當成「結果未確認」**：只有沒收到回應（status 0）才走重讀 `/me` 的流程；改密碼收到 5xx 仍顯示「變更密碼失敗（代碼），請稍後再試」，版本沿用。Engine 的改密碼在單一交易裡，5xx 通常代表已回滾（這是我的推論，沒有另外驗證）；若整合者認為 5xx 也該重讀，改 `changePassword` 一行即可。
- **登入頁沒有加 `noValidate`**：第 7 項講的是改密碼表單；登入頁的空欄位仍由瀏覽器的 `required` 擋（原有行為，工作單 W4-1 要求維持）。
- **D7-103 無法「固定兩種環境」**：AD 有沒有開由 stack 決定，spec 改不了；改成把實際走的分支寫進 annotation（`ad_branch`），另一支的畫面由 D7-104／104b 以固定回應驗。
- **D7-105 用攔截的 `/me` 與 `/projects`**：共用 stack 上沒有「AD 首次登入、沒有專案」的帳號，也不能拿掉 operator 的專案；真的 AD 登入建帳號由 `tests/integration_p2/test_ad_login.py` 驗。
- `me.version` 一開始就沒有（舊 Engine）時，表單會先要求「重新讀取」才能送；現行 Engine 的 `/me` 一定有 `version`，不會遇到。

## 疑問

- 無需 owner 決定的事。上面第 1–3 點要整合者在 `App.tsx` 配合後，再跑 D7-101 – D7-105。
