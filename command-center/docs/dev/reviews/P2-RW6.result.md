# P2-RW6 審查結果：畫面包 W6（Notion 整合設定與歸檔）

審查者：claude-ai01（獨立審查，未參與開發）｜日期：2026-12-26｜分支：`cc/p2-p2-rw6`
審查對象：`82de56b0`、`54145f8e` 的 `web/src/p2-notion.tsx`、`web/src/p2-notion.css`、`tests/web-unit/p2-notion.spec.ts`、`tests/e2e/ui/N7-001.spec.ts`。

## 結論：`changes_requested`

沒有 blocker。畫面送出的每一個請求（路徑、方法、欄位、Idempotency-Key、`expected_version`）都和後端對得上，工作單 9 項功能都有做。
要求修改的原因是 1 個 major（金鑰與密碼在非 HTTPS 下會先送出、後端才拒絕）與幾個使用者看得到的 minor，加上數項工作單要求沒有任何測試。修改量都很小。

**審查方式與限制**：全部以閱讀程式為依據，逐個請求對照 `engine/cc_engine/api/p2_notion.py`、`domain/notion.py`、`domain/notion_docs.py`、`api/app.py`。
我的環境不允許執行 `npx`，所以 **`tsc` 與 web-unit 我沒有重跑**；e2e 也沒有執行（依整合者說明已在測試 stack 通過）。下面沒有任何結論來自實際執行。

---

## 1. 工作單「要做到的」逐項判定

| # | 項目 | 判定 | 依據 |
|---|---|---|---|
| 1 | 整合頁顯示狀態／來源／後四碼／設定者與時間、假 Notion 標示 | 符合 | `p2-notion.tsx:104-109`；非 `repo_admin` 的 GET 403 → `Denied`（`:63-64`、`:78`） |
| 2 | 輸入 key＋目前密碼、送出後立刻清空、不回顯、各種拒絕有中文說明 | 符合（安全面見 M1） | 未受控輸入＋`form.reset()` 在送出前執行（`:114-116`）；訊息 `:12-14`、`:26-27`。註：後端 PUT 不會向 Notion 驗證 key，「key 驗證失敗／連不上 Notion」實際出現在「測試連線」，畫面在儲存後提示「請測試連線」（`:97`） |
| 3 | 測試連線與結果 | 符合 | `:130-131`、`:96`；502 `notion_unavailable`、409 `credential_changed`／`not_configured` 都有訊息 |
| 4 | 移除 key 要確認＋密碼；檔案來源不能移除並說明 | 符合（小瑕疵見 m5） | 確認文字含對象與後果 `:120`；檔案來源整個表單不顯示並說明 `:110`；409 `file_credential` 會重讀狀態 `:100` |
| 5 | 專案 Notion 設定：啟用、目的地、空清單提示、自動項目、`expected_version`、`database_schema` 列欄位 | 符合 | `:36-39`、`:166-174`、`:206-223`；空清單顯示後端 `hint`（`:209`，hint 是英文，接在中文說明後面）；`database_schema` `:25`；409 重讀 `:171` |
| 6 | ADR 歸檔清單（限同時是 `repo_admin`）、測試執行歸檔入口 | 部分符合 | ADR：`:249`、`:253-264`，條件與後端 `p2_notion.py:231-232` 一致。測試執行入口是「在專案 Notion 頁手動貼上執行 ID」（`:233-247`），可用但見 m3；工作單要求「寫進回報」，分支裡找不到 W6 的回報（待確認 2） |
| 7 | `ArchiveButton` 四種狀態、未啟用不顯示 | 部分符合 | 狀態 `:317-325`、未啟用回傳 `null` `:275`。失敗原因在連線失敗／逾時時顯示「代碼 -1／0」（m2）；讀設定失敗時會顯示紅色橫幅而不是不顯示（m4）；「未啟用不顯示」沒有測試（T1） |
| 8 | 送出前預覽並確認、帶回 `digest`、`secret_detected` 顯示規則與行號 | 符合 | 每次送出都先預覽（不只第一次，較保守）`:300-301`、`:330-343`；owner 帶 `confirm` `:278-281`；秘密訊息只用 `details.rule/line` `:24` |
| 9 | 沒有權限的角色看不到按鈕與寫入控制 | 符合 | `archiveAction` `:44-47`；非 owner 唯讀 `:173`；AD 管理員不顯示密碼表單 `:111` |

## 2. 和後端逐個請求對照

| 畫面的請求 | 後端 | 結果 |
|---|---|---|
| `GET /integrations/notion`（`:77`） | `p2_notion.py:69-73` | 一致，欄位 `status/source/last4/configured_by/configured_at/fake` 全對 |
| `PUT /integrations/notion/credential` `{key,password}`（`:115-118`） | `:75-118`，要求欄位集合恰為 `{password,key}` | 一致。`FormData` 只有這兩個 `name`；`put()` 多帶的 Idempotency-Key 後端不看，無害 |
| `DELETE …/credential` `{password}`（`:118`） | 同上，集合恰為 `{password}` | 一致。移除模式下 key 欄位不渲染（`:123`），不會多帶 |
| `POST /integrations/notion/test` 無 body（`:131`） | `:120-146` | 一致 |
| `GET /projects/:id/notion`（`:153`、`:273`） | `:148-153` | 一致；沒有設定時 `version: 0`，第一次儲存送 `expected_version: 0` 與 `:193` 相符 |
| `GET …/notion/destinations`（`:186`） | `:171-174`（限 owner） | 一致；只有 owner 會渲染 `Editor` |
| `PUT /projects/:id/notion`（`:201`） | `:176-213`，`_shape` 要求恰好 `expected_version,destination,kind,auto,enabled` | 一致。停用時沿用已存目的地（`:37`），符合後端「停用不可同時改目的地」（`:196-197`）；從未設定過就不能送停用（`body` 為 `null`、按鈕停用） |
| `GET …/notion/adrs`（`:254`） | `:227-233` | 一致 |
| `GET …/notion/{kind}/{docId}`（`:290`） | `:235-239` | 一致；`url` 為 `null` 時有處理（`:320`） |
| `POST …/preview`（`:301`） | `:241-274` | 一致；不需要 Idempotency-Key，多帶無害 |
| `POST …/archive` `{confirm}` 或 `{}`（`:304-306`） | `:275-284` | 一致。owner 一律帶 `confirm`；operator 只在該類型已確認時送 `{}`，與 `:275-277` 相符；每次送出用新的 Idempotency-Key，符合「重送用新鍵」 |

錯誤碼對照：`tls_required`(403)、密碼錯誤(403 `forbidden`+訊息)、`validation_failed`(400)、`file_credential`、`master_key_unavailable`、`credential_invalid`、`credential_changed`、`not_configured`、`version_conflict`、`not_shared`、`database_schema`、`disabled`、`preview_required`(409)、`secret_detected`(422)、`notion_unavailable`(502)、`adr_directory_unavailable`(503) 都有中文訊息。沒有發現路徑、方法或欄位名稱對不上的地方。對不上的只有訊息語境，見 m6、m7。

---

## 3. 問題清單

### M1（major，安全）非 HTTPS 時，金鑰與登入密碼會先以明文送出，後端才回 `tls_required`
- 位置：`web/src/p2-notion.tsx:112-119`（送出前沒有檢查 `window.location.protocol`）；後端檢查在 `engine/cc_engine/api/p2_notion.py:84-85`。
- 情境：正式環境的公開網址是 HTTPS，但管理員用內網的 `http://主機:埠` 直接開 `/settings/integrations`，輸入 Notion key 與自己的密碼按「儲存金鑰」。瀏覽器把兩個值用明文 PUT 出去，後端回 403，畫面顯示「請改用 HTTPS 連線後再設定金鑰」——此時兩個秘密已經在網路上走過一次。伺服器端的檢查只能阻止「儲存」，不能阻止「外洩」。ADR-0025 §2.1 要求「請求一律同源 TLS」、§4 把瀏覽器輸入 secret 列為新攻擊面。
- 建議：抽一個純函式（例如 `canSendSecret(protocol, hostname)`：`https:` 或 `localhost`／`127.0.0.1` 才允許），不允許時不渲染 key／密碼欄位，直接顯示 `tls_required` 的說明；加 web-unit 測試。
- 要整合者留意：後端在「沒有設定公開網址」時不要求 HTTPS；如果測試 stack 是用非 localhost 的 HTTP 位址開畫面，加了這個檢查後 e2e 會被擋，需要一併決定測試 stack 的開法。

### m1（minor）未完成的任務也顯示「歸檔到 Notion」，按下去一定失敗，且錯誤訊息誤導
- 位置：`web/src/App.tsx:237`（不分任務狀態掛載）、`p2-notion.tsx:317-329`；後端 `notion.py:231-240` 的狀態查詢不檢查文件是否存在／可歸檔，`notion_docs.py:116-119` 只接受 `DONE`。
- 情境：專案已啟用 Notion，owner 打開一個執行中的任務，看到「未歸檔」與「歸檔到 Notion」；按下後預覽回 404，畫面同時出現「找不到此資源，或你沒有此專案的權限。」與「只有已完成的任務可歸檔。」前一句是錯的。測試執行入口輸入不存在的 UUID 也是同樣情形（先顯示「未歸檔」＋按鈕，再報 404）。
- 建議：W6 這邊，`kind` 為 `task`／`run` 且 404 時只顯示專屬說明，不要再疊 `Denied`（`:327-329`）。整合者那邊，`App.tsx` 只在 `t.state === 'DONE'` 時掛 `ArchiveButton`（`App.tsx` 不屬於 W6）。

### m2（minor）歸檔失敗原因顯示「代碼 -1」「代碼 0」
- 位置：`p2-notion.tsx:58-59`；後端 `notion.py:126-129`（逾時 = 0、連線錯誤 = -1）、`:86-89`（-1 不重試，直接 `failed`；0 重試 8 次後 `failed`）。
- 情境：Notion 連不上時歸檔立刻失敗，文件旁顯示「Notion 請求失敗（代碼 -1）。」，使用者看不懂；逾時用完重試後顯示「代碼 0」。
- 建議：`-1`、`0` 對應到「目前無法連線至 Notion…」（`messages.notion_unavailable`），並補測試。

### m3（minor）輪詢在終態也不停；每個按鈕各自輪詢；一次暫時性錯誤會把狀態換成紅色橫幅並關掉預覽
- 位置：`p2-notion.tsx:273`（每個 `ArchiveButton` 每 30 秒讀一次專案設定）、`:290`（每 5 秒讀一次歸檔狀態）、`:274`、`:291`（有 `error` 就整個改畫 `Problem`）。
- 確認過的行為：離開頁面會停（`common.tsx:63`）；401／403／404 會停（`common.tsx:58`）。但狀態是「未歸檔／已歸檔／失敗」時仍然永遠 5 秒一次。規格頁每個非草稿版本各掛一顆，10 個版本就是每 5 秒 10 個請求再加每 30 秒 10 個相同的設定請求。
- 情境：engine 重啟或代理回一次 502 → 所有按鈕變成「Notion 操作失敗，請稍後再試。」橫幅（`usePoll` 仍保留舊資料，但 `:291` 先判斷 error）；此時若預覽對話框開著，會被卸載，下一次輪詢成功後又自己彈出來。
- 建議：有 `query.data` 時繼續畫舊資料（全域的 `PollWarnings` 已經會提示）；只在 `pending` 時用 5 秒輪詢，其餘狀態拉長或停止；同一專案的設定可由上層傳入或共用。

### m4（minor）專案沒啟用 Notion 時，讀設定失敗會在任務頁／規格頁出現 Notion 錯誤橫幅
- 位置：`p2-notion.tsx:274`。
- 情境：專案從沒用過 Notion；engine 短暫回 5xx 或斷線時，任務頁標題下與規格版本表每一列都出現「Notion 操作失敗…」或「無法連線至伺服器…」。工作單 7 要求未啟用時「不顯示任何東西」。
- 建議：`ProjectArchive` 讀設定失敗時回傳 `null`（狀態本身的錯誤由 `DocumentStatus` 處理）。

### m5（minor）移除時遇到 409 `file_credential` 後，「測試連線」按鈕消失
- 位置：`p2-notion.tsx:98-101`（catch 沒有 `setRemove(false)`）、`:130`（`!remove` 才顯示測試鈕）、`:110`（來源變成檔案後表單與「取消」一起不見）。
- 情境：管理員開著頁面時，系統管理員在伺服器放了金鑰檔；管理員按「移除金鑰」→ 409，畫面正確改顯示檔案來源與說明，但 `remove` 仍為 `true`，測試連線鈕不見，要重新整理才回來。
- 建議：catch 裡遇到 `file_credential` 時一併 `setRemove(false)`。

### m6（minor）`validation_failed` 與 `secret_detected` 的訊息不分語境
- 位置：`p2-notion.tsx:13`、`:24`、`:28`。
- 情境 a：專案設定或歸檔的任何 400 都會顯示「請檢查金鑰格式（8 至 1024 個…）」。以目前畫面送出的內容我找不到會觸發 400 的路徑，所以是潛在問題。
- 情境 b（已確認可達）：儲存目的地為資料庫時，後端會掃描資料庫的標題欄位名稱（`p2_notion.py:185` → `notion.py:219`），命中就回 422 `secret_detected`；設定卡片會顯示「這份文件不能歸檔…」，但使用者是在存設定，不是歸檔文件。
- 建議：`notionError` 加一個語境參數，或把 `validation_failed` 的金鑰格式訊息只用在 `CredentialPanel`。

### m7（minor）密碼錯誤／AD 帳號的判斷綁死後端訊息字串，沒有測試保護
- 位置：`p2-notion.tsx:26`、`:63-64` 比對 `'Password verification failed'` 與 `'這個動作需要本機帳號'`；來源是 `p2_notion.py:87`、`:93` 的 message。
- 情境：後端哪天改了這兩句文字（兩者的 code 都是 `forbidden`），密碼打錯的管理員會看到「找不到此資源，或你沒有此專案的權限。」。`Problem` 沒有匯出，web-unit 只測了 `notionError`，e2e 沒有走密碼錯誤。
- 建議：短期補一個 `Problem` 分流的測試（把分流判斷抽成純函式）；長期請後端給這兩種情況獨立的 code（屬於後端包，不在 W6 範圍）。

### m8（minor）操作中 session 過期只顯示籠統錯誤
- 位置：`p2-notion.tsx:62-66`、`:98-99`、`:202`、`:311-313`。
- 情境：整合頁沒有輪詢；session 過期後按「儲存金鑰」或「測試連線」得到 401，畫面顯示「Notion 操作失敗，請稍後再試。」，不會導去登入，重試也一樣。
- 建議：401 顯示「登入已逾時，請重新登入」或沿用 `usePoll` 的導頁做法。

### m9（minor，樣式範圍）`p2-notion.css` 改了規格頁的表格版面
- 位置：`web/src/p2-notion.css:17-20`（`.studio .table:has(.notion-doc)` 改成 `table-layout: fixed` 並指定欄寬）。
- 情境：專案一啟用 Notion，規格頁版本表（`specs.tsx`，不屬於 W6）的欄寬與換行就跟著變。推測是為了 1024px 不出現橫向捲動，但等於由 W6 的樣式檔改別包畫面的版面。
- 建議：整合者確認是否接受；接受的話在回報或樣式檔註明原因。

---

## 4. 安全（逐項回答）

- **React state／DOM**：key 與密碼是未受控輸入，不進 state；送出時先 `form.reset()` 再發請求（`:114-118`），成功或失敗後欄位都是空的。`type="password"`、`autoComplete="off"`（`:123-124`）。確認沒有問題。
- **網址／localStorage／console**：整個檔案沒有使用 `localStorage`、`console`，秘密不進網址。確認沒有問題。
- **錯誤訊息**：`notionError` 與 `archiveFailure` 都不輸出後端的 `message`／`last_error` 原文，只輸出對照表文字、`details.rule`、`details.line`、`details.required` 的欄位名與型別。確認沒有問題。
- **後四碼**：前端再做一次 `slice(-4)`（`:107`），後端多回也不會多顯示。
- **HTML 插入**：沒有 `dangerouslySetInnerHTML`；預覽用 `JSON.stringify` 放進 `<pre>` 的文字節點（`:335-338`）。確認沒有問題。
- **連結與導頁**：唯一的外部連結限定以 `https://www.notion.so/` 開頭並帶 `rel="noopener noreferrer"`（`:320`）；沒有由後端字串決定的導頁。確認沒有問題。
- **權限**：見第 1 節 #9；選單「整合」只給 `repo_admin`（`App.tsx:102`）。確認沒有問題。
- **傳輸**：見 M1。

## 5. 行為（逐項回答）

- **載入中／空白／錯誤**：整合頁（`:78-79`）、目的地清單（`:208-209`）、ADR 清單（`:258`）、歸檔狀態（`:291-292`）三種狀態都有。例外見 m3、m4。另外 `ProjectPanel` 儲存後重讀若失敗，整個面板會換成錯誤且沒有重試鈕（`:159`），要重新整理。
- **409**：`version_conflict` 會重讀並顯示「資料已被別人更新」，`Editor` 以新版本重掛、草稿捨棄（`:166`、`:171`）；`database_schema`／`not_shared` 重讀後版本沒變，草稿保留。歸檔的 409（`preview_required`、`disabled`）會關預覽並重讀設定（`:312-314`）。符合契約。
- **重複送出**：三個表單與預覽確認鈕在進行中都停用（`:123-125`、`:198`、`:205`、`:325`、`:341`）；金鑰表單在第一次送出後欄位已清空，`required` 會擋第二次。確認沒有問題。
- **輪詢**：見 m3。
- **鍵盤**：表單都能用 Enter 送出、控制項有 `label`；預覽用原生 `<dialog>.showModal()`，Esc 可關（`:331`）。焦點歸還見待確認 1。
- **確認文字**：移除金鑰寫明對象（所有專案共用、後四碼）與後果（`:120`）；更換金鑰寫明後果（`:121`）；首次歸檔寫明會授權同類文件與自動歸檔（`:333`）。符合。

## 6. 測試

### web-unit（`tests/web-unit/p2-notion.spec.ts`）
七個測試都是對真實匯出的函式或元件下斷言，沒有恆真的斷言；把對照表或判斷式寫錯時會失敗。不足的地方：
- `archiveFailure` 9 個分支只測了 2 個（`:38-39`），m2 的 `-1`／`0` 沒有測。
- `Problem` 的分流沒有測（m7）。
- 第三個測試的標題寫「首次與重送均可預覽」，內容沒有任何關於預覽的斷言（`:30-40`）。
- `notionError` 沒有測 `not_configured`、`credential_changed`、`disabled`、`preview_required`、`adr_directory_unavailable`，以及 `forbidden` 的非密碼分支。

### e2e（`tests/e2e/ui/N7-001.spec.ts`）
沒有攔截或假造回應，斷言都打在真實畫面與假 Notion 的 `/calls`。有兩處偏弱：
- **`:120-124`「digest 沒變不送」幾乎測不到東西**：`creations()` 只數 `POST /v1/pages`（`:37`），但更新既有頁面走的是 `PATCH /v1/pages/{id}`（`notion.py:268`）；而且斷言在按下確認後立刻檢查，沒有等背景 worker。後端就算錯誤地重送，這個斷言也會通過。建議改數 `/calls` 的總筆數，並等過一個 worker 週期。
- **case_id 標得比實際測的多**（`:11`）：N7-004 只做了一次不重試的 403 加手動重送，沒有 429／5xx 退避與 attention；N7-005 的內容只有約 2,100 字（兩段），沒有超過 100 個區塊；N7-006 移除金鑰後只斷言狀態變「未設定」，沒有驗證「不再送出」，自動歸檔只驗證勾選有存下來。這些多半是後端行為（`tests/integration_p2/test_notion.py` 另有測試），但這支 e2e 的標註會讓人以為 UI 驗收已涵蓋。

### T1：工作單裡沒有任何測試的項目
| 工作單 | 沒測到的行為 | 程式位置 |
|---|---|---|
| 7 | 專案沒啟用 Notion 時 `ArchiveButton` 不顯示任何東西 | `:275` |
| 5 | 目的地清單是空的時顯示提示 | `:209` |
| 5 | 409 `version_conflict` 之後重讀（只測了訊息文字） | `:171` |
| 4 | 409 `file_credential` 的畫面行為（只測了訊息文字；m5 因此沒被發現） | `:100` |
| 2 | 密碼錯誤、`tls_required` 經過 `Problem` 後實際顯示的內容 | `:62-66` |
| 6 | 測試執行歸檔入口（e2e 只確認輸入框看得到，`:69`） | `:233-247` |
| 8、9 | operator 在類型已確認後送出 `{}` 的流程；viewer 看不到按鈕（都只有純函式測試） | `:304-306`、`:44-47` |

## 7. 超出工作單或漏做

- 超出：m9 的樣式；AD 管理員不顯示表單並說明（`:111`，後端確實會拒絕，合理）；來源是檔案時連「輸入 key」也不提供（後端其實允許存一把備用的資料庫 key，畫面較保守，符合 ADR「以檔案為準並註明」）。
- 漏做：沒有發現整項漏做。唯讀檢視與「目前目的地」顯示的是 Notion 的 UUID 而不是標題（`:173`、`:207`），後端的設定回應本來就沒有標題，屬於體驗問題，不列為缺陷。

---

## 待確認（沒有把握，未列入問題）

1. **預覽對話框關閉後焦點**：關閉是把 `<dialog>` 從 DOM 移除而不是呼叫 `close()`（`:330-343`），依規格瀏覽器不會把焦點還給「歸檔到 Notion」按鈕，鍵盤使用者可能回到頁首。我沒有在瀏覽器裡驗證。
2. **W6 的回報**：工作單 6 要求把測試執行入口的做法「寫進回報」。分支的 `docs/dev/reviews/` 沒有 W6 回報，`.cc-dev/REPORT.md` 不在這個工作目錄，無法確認。
3. **e2e 對共用 stack 的副作用**：`N7-001.spec.ts:20` 把共用的 owner 帳號加上 `repo_admin` 之後沒有收回；其他假設 owner 沒有全域角色的測試是否受影響，我沒有逐支確認。
4. **後端（不在 W6 範圍，僅提醒）**：`GET /projects/:id/notion` 走 `notion.settings()`，裡面是 `select … for update of s`（`notion.py:223-228`）。m3 的每顆按鈕每 30 秒一次輪詢都會短暫鎖住該專案的設定列，而背景的 `consume` 用 `skip locked`（`notion.py:297-298`），撞到時該專案這一輪會被跳過。實際影響多大沒有量測。

## 建議這一輪要改的（依優先順序）

1. M1：非 HTTPS 時不送出金鑰與密碼（含測試；整合者確認測試 stack 的開法）。
2. T1 表格裡的測試缺口，至少補「未啟用不顯示」「`Problem` 分流」「`file_credential` 流程」，並修 e2e `:120-124` 的弱斷言。
3. m1、m2、m5：都是幾行以內的修改。
4. m3、m4：有舊資料時不要整塊換成錯誤；讀設定失敗時按鈕不顯示。

其餘（m6–m9）可排到下一輪。
