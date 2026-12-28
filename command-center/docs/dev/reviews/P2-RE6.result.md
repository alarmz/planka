# P2-RE6 審查報告：工作包 E6（F6 Notion 歸檔後端，ADR-0025）

審查者：claude-alarmchang（獨立審查，未修改任何程式或測試）｜日期：2026-12-26
範圍：`a6d561ec`（實作）、`1a77eceb`（測試）、`2411d356`（整合：migration id、OpenAPI）。

## 結論：`changes_requested`

程式本身的品質不差：SQL 全部參數化、對外呼叫都在交易外、key 只寫不讀、worker 有 fence。逐句對過 schema 之後沒有找到 SQL 語法或欄位名稱的錯誤。
要求修改的原因是 **6 項 major**：其中 3 項讓這個功能在現有的容器部署下無法用在真的 Notion（測試全部走假 Notion 模式所以沒擋到），2 項是對真實 Notion 行為的功能缺口，1 項是核心安全驗收條件（N7-R2）的測試擋不住「沒加密」。

### 我實際做了什麼、沒做什麼
- 讀完：契約、ADR-0025、PHASE2-SUMMARY、E6 的 7 個實作檔與 4 個測試檔、合併進去的 OpenAPI 片段，以及它依賴的既有程式（`api/app.py` 的 `_user`／`_grant`／`_shape`、`service.idempotent`、`access.require`、`events.sequence`、`evidence/importer.py`、`workers._loop`、migration 0001／0004／0008／0010／0015／0024 的相關表、`deploy/s1`、`deploy/s4`、`scripts/lib.sh`）。
- 執行：`pytest tests/unit/engine/test_notion.py test_notion_docs.py test_secretbox.py` → **13 passed**。
- **沒有執行**：整合測試（`tests/integration_p2/test_notion.py`，沒有資料庫）、migration 升降版、ruff／mypy。SQL 與 migration 的判定都是「讀程式對 schema」，不是跑出來的。
- 用 ripgrep 以 `notion_docs.RESTRICTED` 的同一條正規式掃 `docs/adr/ADR-*.md`：28 份中 10 份命中（見 m3）。

---

## 1. 問題清單

### Major

**M1　金鑰檔的權限規則與容器部署方式互斥，`master.key` 與 `notion/token` 在容器裡讀不到**
- `engine/cc_engine/domain/secretbox.py:14`（`st_mode & 0o077` 必須為 0）、`engine/cc_engine/domain/notion.py:39`（token 檔同樣規則）
- 對照：`deploy/s1/engine/Dockerfile:21`（以 uid 10001 執行）、`deploy/s4/engine-gitlab.yml:18-22`（secrets 目錄以 `group_add` 的主機 GID 唯讀掛入）、`scripts/lib.sh:47,56`（現有 secret 是 750／640，靠群組讀）、`engine/cc_engine/domain/repos.py:50`（既有慣例只拒絕 other 可存取）。
- 失敗情境：主機使用者建立 `master.key`。設 0600 → 容器內 uid 10001 不是擁有者，`open` 失敗 → `ValueError` → `PUT credential` 回 409 `master_key_unavailable`。設 0640 讓群組可讀 → 被 `0o077` 檢查拒用，同樣 409。只有把檔案 chown 給 10001（主機上需要 root）才會動。另外 `deploy/s1/compose.yml` 本體沒有 `CC_SECRETS_DIR` 也沒有掛載（只有 sandbox GitLab overlay 啟用時才有）。
- 建議：二選一並由整合者定案 —（a）比照 `repos.py` 只拒絕 other 位元（同步改 `test_secretbox.py` 的 0640 案例）；（b）維持 owner-only，由 `env-up.sh` 以容器 uid 產生檔案，並把掛載加進 s1 compose。契約 §3.6 要求的「產生方式寫在回報」我在分支上找不到（`.cc-dev/REPORT.md` 不在版控內）。

**M2　真實模式下 `PUT`／`DELETE /integrations/notion/credential` 一律回 403 `tls_required`**
- `engine/cc_engine/api/p2_notion.py:79`
- 對照：`deploy/s1/engine/Dockerfile:24`（uvicorn 沒有 `--forwarded-allow-ips`，預設只信任 127.0.0.1）、`deploy/s1/compose.yml:78`（以 HTTP 發布在 loopback，容器看到的來源是 bridge gateway）、`deploy/` 裡沒有任何 TLS 反向代理。
- 失敗情境：不設 `CC_ALLOW_FAKE_NOTION` 時，`request.url.scheme` 永遠是 `http`（即使前面加了 TLS 代理，`X-Forwarded-Proto` 也不被信任）→ 無法輸入 key，**也無法移除 key**。全部測試都在假 Notion 模式，這個分支被 `n.endpoint() == n.BASE` 短路，沒有任何測試走到。
- 建議：ADR §2.1 要求同源 TLS，檢查本身合理；需要整合者決定 TLS 終結位置並設定 `--proxy-headers --forwarded-allow-ips`。移除（`DELETE`）不應被 TLS 檢查擋住。補一個單元測試涵蓋真實模式的兩個分支。

**M3　ADR 類型在容器映像裡永遠是空的；整合測試 `test_consent_by_kind_and_events` 會失敗**
- `engine/cc_engine/domain/notion_docs.py:15`（`parents[3] / "docs/adr"` → 容器內是 `/app/docs/adr`）
- 對照：`deploy/s1/engine/Dockerfile:15`（只 COPY `engine/cc_engine`，沒有 `docs/`）。
- 失敗情境：`adr_choices()` 回空清單 → `GET .../notion/adrs` 回 `[]`、ADR 的 preview／archive 回 404。`tests/integration_p2/test_notion.py:182,189-197` 對 `ADR-0021-manual-agent-assignment.md` 取預覽會拿到 404，`preview["digest"]` 直接 KeyError。單元測試在原始碼樹執行所以通過。
- 建議：映像加入 `docs/adr`（整合者改 Dockerfile），路徑改由設定或環境變數決定；目錄不存在時回明確錯誤而不是空清單。

**M4　目的地是資料庫時，欄位名稱寫死、不建立也不檢查；真的 Notion 會回 400，然後重試 8 次、訊息不清楚**
- `engine/cc_engine/domain/notion_docs.py:121-126`（`標題`／`類型`／`專案`／`版本`／`狀態`／`Command Center`／`歸檔時間`）、`engine/cc_engine/domain/notion.py:74-77,274-276`（任何狀態碼都當可重試）
- 失敗情境：使用者選一個既有的 Notion 資料庫（title 欄通常叫 `Name`／`名稱`，也沒有其他六欄）→ `POST /pages` 回 400 validation_error → 退避重試 8 次（約 2 分鐘）→ `failed`，`last_error` 是 `Notion request failed (400)`，attention 也是這句。使用者不知道要自己先建七個名稱與型別完全相符的欄位。假 Notion 什麼都收（`fake_notion.py:48-51`），所以 N7-R6 的「正確結構」只驗了「送出的等於預覽」。
- 建議：`PUT` 專案設定且 `kind=database` 時，`GET /databases/{id}` 檢查欄位（或 `PATCH` 補上缺的欄位；title 欄以型別找、不靠名稱），不符回 409 並列出缺少的欄位；400／401 視為不可重試。

**M5　Notion 上的頁面被刪除後，同一份文件再也無法歸檔**
- `engine/cc_engine/domain/notion.py:178-179`（有 `notion_page_id` 就只會 PATCH）、`:161`（只有換目的地才會清掉 page id）
- 失敗情境：ADR §2.6 與 §3 明講刪除在 Notion 做，owner 的人工 smoke 就是「建一頁、確認後手動刪除」。之後同一份文件內容變更再歸檔 → `PATCH /pages/{id}` 得到 404（或已封存的 400）→ 重試 8 次 → `failed`，訊息是「Share the destination with the Notion integration first」（誤導）。手動重送走同一條路，永遠失敗；唯一解法是把目的地改掉再改回來（會清掉所有類型的確認）。
- 建議：更新路徑遇到 404／已封存 → 清掉 `notion_page_id` 改走建立新頁；補單元測試。

**M6　N7-R2 的資料庫全文搜尋擋不住「沒有加密」**
- `tests/integration_p2/test_notion.py:46-56`
- 失敗情境：搜尋用 `strpos(to_jsonb(r)::text, key)`。`bytea` 經 `to_jsonb` 會變成 `\x6e74…` 的十六進位字串，所以就算把 `p2_notion.py:94` 的 `secretbox.seal(...)` 換成 `value.encode()` 直接存進 `ciphertext`，這個測試照樣通過。「資料庫外流拿不到 key」目前沒有任何測試擋著（`test_secretbox.py` 只測函式本身）。
- 建議：加一條 `select count(*) from engine.integration_secrets where position(convert_to(:'needle','UTF8') in ciphertext) > 0` 必須為 0；並對 `cc_engine_ro` 斷言讀不到 `engine.integration_secrets`。

### Minor

**m1　自動歸檔的游標只在「有符合事件」時前進，每秒重掃整段 outbox**
- `engine/cc_engine/domain/notion.py:205-211,225-226`
- 情境：專案開了自動歸檔但暫時沒有規格核准／任務完成事件 → `cursor_seq` 停在 0 → 每 1 秒掃一次 `stream_seq > 0` 的全部 outbox 列（只有 `stream_seq` 的唯一索引，`project_id` 靠過濾），期間持有該專案 `notion_settings` 的列鎖。outbox 只增不減時成本線性成長。
- 建議：不論有沒有符合的事件，都把游標推到這次掃過的最大 `stream_seq`。

**m2　任何一次專案設定 `PUT` 都重設 `since`，會丟掉還沒消化的自動事件**
- `engine/cc_engine/api/p2_notion.py:176`、`engine/cc_engine/domain/notion.py:208`
- 情境：`auto=['spec']`，規格在 T 核准；archiver 正在送一份大文件（更新路徑逐塊刪除，每秒 3 次，數百塊要幾分鐘，`work()` 一輪只做一件）。owner 在 T+10s 把 `task` 加進 `auto` → `since=now` → 那筆 `spec.approved` 的 `created_at < since`，永遠不會歸檔，也沒有任何紀錄。
- 建議：只在 `enabled` 由關轉開或目的地變更時重設 `since`。

**m3　秘密掃描誤判率高，而且訊息不說原因**
- `engine/cc_engine/domain/notion_docs.py:16,25`
- 情境：`(password|token|api key)\s*[:=]\s*\S+` 與 `\.state/` 會命中一般敘述文字（例如「password: 至少 12 字元」）。實測 `docs/adr` 28 份 ADR 有 10 份被拒（0004、0006、0010、0016、0017、0018、0019、0023、0025、0027），包含 ADR-0025 自己。回應只有「Refused export of suspected secret or restricted content」，ADR §2.4 要求「顯示原因」。沒有任何放行途徑。
- 建議：回傳命中的規則名稱與行號（不回命中的值）；`key: value` 規則至少要求值看起來像憑證（長度、字元集）。

**m4　401 不會把憑證標成無效；不可重試的錯誤也重試**
- `engine/cc_engine/domain/notion.py:74-77,274-276`
- 情境：key 在 Notion 被撤銷 → 每件歸檔各自重試 8 次後 `failed`，設定頁仍顯示「已設定」，直到有人按「測試連線」。403／404 的清楚訊息（N7-R12）也要等約 2 分鐘的重試跑完才出現。
- 建議：401 → 設 `integration_secrets.invalid=true` 並立即 `failed`；400／403／404 立即 `failed`。

**m5　手動重送成功後，attention 不會關閉**
- `engine/cc_engine/domain/notion.py:289-292`
- 情境：失敗時開 `notion:{pid}:{kind}:{doc}`，之後重送成功只寫 audit，沒有任何程式把它解除 → 總覽一直留著一筆已經不存在的問題。
- 建議：`state='done'` 時把同一個 `dedup_key` 的 attention 標為已解決。

**m6　有檔案 token 時，「移除」不會停止外送**
- `engine/cc_engine/api/p2_notion.py:87-88,103`
- 情境：`$CC_SECRETS_DIR/notion/token` 存在時 `DELETE credential` 回 200、刪掉資料庫那筆，但 worker 繼續用檔案的 key 送（ADR §2.6：「移除 key → 不再送出」）。回應的 `source: file` 是唯一線索。
- 建議：這種情況回 409 並說明要從伺服器移除檔案，或在回應加明確欄位讓畫面提示。

**m7　沿用舊預覽的時間戳，「歸檔時間」可能是好幾天前**
- `engine/cc_engine/api/p2_notion.py:238,253`
- 情境：使用者昨天按了預覽沒送（預覽列不會過期），今天對已確認過的類型直接歸檔 → `stamp` 取昨天那筆 → 資料庫欄位「歸檔時間」是昨天。
- 建議：只有帶 `confirm` 的請求才沿用預覽的 `stamp`，其餘用現在時間。

**m8　`test_run_links` 的 trigger 在主流程的交易裡發事件**
- `engine/cc_engine/db/migrations/versions/0027_p2_notion.py:63-70`
- 契約 §3.6 寫「讀 outbox 事件，不要去改那些流程本身的程式」。匯入流程原本不發事件，E6 用 DB trigger 補了 `test_run.imported`。我確認過：trigger 只是一筆 insert、欄位正確；`importer.py:72-74` 先寫 link 再寫結果但在同一個交易，事件可見時資料已齊；重複匯入只會多發事件，`enqueue` 以 digest 去重。風險低，但（1）它確實跑在匯入交易內，（2）型別不在 `contracts/schemas/event-envelope.schema.json:10-12` 的 enum 裡（既有的 `spec.revision_created` 也不在）。需要整合者明確接受，或改由匯入程式發事件。

**m9　Notion search 回應形狀不對時回 500**
- `engine/cc_engine/domain/notion.py:124-129`、`engine/cc_engine/api/p2_notion.py:149-152`
- 情境：`result["results"]`、`obj["id"]`、`t["plain_text"]` 缺欄位 → `KeyError`，端點只接 `n.Failure` → 500 `internal`（worker 那邊有接 `KeyError`，API 這邊沒有）。
- 建議：在 `destinations()` 裡把 `KeyError／TypeError／ValueError` 轉成 `Failure(502)`。

**m10　建頁成功但回應遺失時會產生重複頁面**
- `engine/cc_engine/domain/notion.py:174-176`
- 情境：`POST /pages` 在 Notion 端成功，但 10 秒逾時或 checkpoint 前 generation 被換掉 → 沒記到 page id → 下一次重試再建一頁，舊頁成為孤兒。Notion 沒有冪等鍵，無法完全避免；建議在文件與回報註明，並在重試前用標題搜尋同一個 parent 作為補救。

**m11　缺少的測試**
- 契約 §3.1「agent token 一律 401／403」：實作正確（`p2_notion.py:61-64` 加上 `app.py:115-116`），但沒有測試。
- `tests/unit/engine/test_notion.py:55-67`（`test_registered_routes`）標了 R1、R5、R6、R9、R10、R11、R12，實際只斷言路由存在；拿掉任何權限檢查都不會失敗。
- N7-R2 的 log 沒有測試（實作上我沒找到會把 key 寫進 log 的路徑）。
- N7-R4 整合測試只斷言 `source == "file"`（`test_notion.py:63`）：token 檔若因權限讀不到，`summary()` 會回 `status: invalid, source: file`，測試照樣通過（見 M1）。

---

## 2. 逐條驗收條件（契約 §4 E6）

| # | 判定 | 依據 |
|---|---|---|
| R1 輸入 key、重新驗證密碼、403 | **部分符合** | 邏輯正確：`p2_notion.py:20-22,84-86`；節流 `:17,85`。但真實模式被 M2 擋住、金鑰檔被 M1 擋住 |
| R2 回應／audit／DB 找不到 key | **部分符合** | 實作符合：只回 `last4`（`:40`）、audit 不含值（`:25-26,108`）、AES-GCM 密文（`:94`）、唯讀角色 revoke（migration `:18`）。測試不足：M6 |
| R3 secretbox | **符合** | `secretbox.py:10-27`；`test_secretbox.py` 在實作寫錯時會失敗（缺檔、0640、來回、換金鑰、改密文）。權限規則本身見 M1 |
| R4 檔案優先並註明來源 | **部分符合** | `notion.py:36-45`、`p2_notion.py:36-37,41`；單元測試有效。整合測試弱（m11）；移除行為見 m6 |
| R5 owner 設目的地、operator 403 | **符合** | `p2_notion.py:147,161-165`；選單來自 search（`notion.py:119-132`） |
| R6 手動歸檔、連結與時間、更新同頁、digest 沒變不送 | **部分符合** | `p2_notion.py:216-257`、`notion.py:155-168,171-196`。頁面目的地可行；資料庫目的地見 M4；頁面被刪見 M5 |
| R7 100 區塊／2,000 字分段 | **符合**（一項待確認） | `notion_docs.py:32-44`；測試有效。字數算法見待確認 1 |
| R8 秘密拒絕、只含連結 | **部分符合** | 白名單投影正確：`notion_docs.py:47-62,80-108`（不讀 manifest、findings、附件、diff）。「說明原因」不足、誤判高：m3 |
| R9 退避、8 次、attention、重送 | **部分符合** | `notion.py:74-77,97-98,264-292`；`Retry-After` 與 1,2,4…64 正確，主流程在獨立執行緒。401／400 的處理見 m4，attention 不關見 m5 |
| R10 第一次要預覽確認、預覽等於送出 | **符合** | `p2_notion.py:238-253`；送出前重算 digest（`notion.py:269-271`），`stamp` 沿用所以完全相同。m7 是副作用 |
| R11 自動開關 | **部分符合** | 預設關（migration `:23-24`）、觸發（`notion.py:199-226`）、關閉／移除後不送（`:201,234`、`p2_notion.py:104-107,181-184`）。m1、m2、m6 |
| R12 未分享的清楚訊息 | **符合** | 設定時 `p2_notion.py:161-162`；送出時 `notion.py:71`（延遲見 m4） |
| R13 每秒不超過 3 次 | **符合** | `notion.py:55-65,85`，全程序共用一個 `PACE`；測試有效 |

## 3. ADR §2 逐項

| 項目 | 判定 | 說明 |
|---|---|---|
| 2.1 只寫不讀、後 4 碼、設定者與時間 | 符合 | `p2_notion.py:29-45` |
| 2.1 AES-256-GCM、`master.key` 不自動產生 | 符合 | `secretbox.py`；缺檔回 409（`p2_notion.py:95-96`） |
| 2.1 audit、TLS、重新輸入密碼 | 部分符合 | M2；AD 帳號見待確認 3 |
| 2.1 檔案來源優先 | 部分符合 | M1、m6 |
| 2.2 網址寫死、驗證 TLS、獨立 worker | 符合 | `notion.py:22,25-28,87-95`（`trust_env=False`、不跟隨轉址）；只有兩個環境變數同時設才改網址，且回 `fake: true`（`p2_notion.py:44`）。`workers.py` 只加了 `notion_archiver` |
| 2.2 速率、429、100 區塊、2,000 字 | 符合 | 見 R7、R9、R13 |
| 2.3 每專案目的地、選單來自 search | 符合 | |
| 2.3 資料庫欄位 | 部分符合 | M4 |
| 2.4 四種類型 | 部分符合 | ADR 類型在容器不可用（M3）；任務摘要沒有「任務說明」（`engine.tasks` 沒有說明欄，只送標題；請 owner 確認是否接受） |
| 2.4 不外送清單、secret 掃描、預覽 | 部分符合 | m3 |
| 2.5 手動／自動／冪等／重試／attention | 部分符合 | M5、m1、m2、m5、m10 |
| 2.5 歸檔後顯示連結與時間 | 符合 | `notion.py:143-152`（連結由 page id 組成） |
| 2.6 停用後不刪 Notion 頁面 | 符合 | 沒有任何刪頁的呼叫（只刪自己建的段落區塊，`notion.py:185-194`） |

## 4. 安全

- **權限**：全域三個端點都先 `repo_admin`（`p2_notion.py:69,78,115`）；專案端點都經 `base._grant`，非成員 404、角色不足 403（`access.py:18-24`）；ADR 類型另需 `repo_admin`（`:192-193`）。文件讀取都帶 `project_id` 條件（`notion_docs.py:75,84,99`），沒有跨專案讀取。沒有發現漏掉檢查的端點。
- **agent token**：`p2_notion.py:61-64` 與 `app.py:115-116` 雙重拒絕（401）。`must_change_password` 經 `base._user` 生效。
- **key 外洩面**：回應、audit、`Failure` 訊息（`notion.py:71`，不含回應本文）、例外鏈（`from None`）、`_loop` 的 log（只記例外型別與訊息）都沒有 key。`engine.integration_secrets` 與 `notion_previews` 對 `cc_engine_ro` revoke；`notion_settings`、`notion_archives` 沒有敏感欄位。JSON 解析失敗的處理器不回請求本文（`app.py:248-250`）。
- **注入**：SQL 全部參數化；ADR 檔名以 `adr_choices()` 白名單比對（`notion_docs.py:19-20,69`，排除 symlink），沒有路徑穿越；區塊分頁游標經 `urlencode`。
- **SSRF**：無（網址常數、不跟隨轉址）。

## 5. 正確性（SQL／併發／migration）

- 逐句對過 schema：`p2_notion.py` 9 句、`notion.py` 9 句、`notion_docs.py` 8 句，欄位與型別都對得上（`spec_revisions.approval_id`、`approvals.approver／decided_at`、`tasks.merge_result／requirement_ids`、`git_ops.kind='ensure_mr'／result`、`task_questions.prompt／options／answer／asked_at`、`attempts.stage_kind／seq／verdict`、`test_results.case_id／status`、`evidence.state`、`outbox.stream_seq`）。**未在資料庫上執行**。
- 併發：設定與歸檔都以 `notion_settings` 列鎖序列化；worker 以 `generation` 做 fence，每次送出前續租並重新確認 key 沒換（`notion.py:253-262`）；領工作用 `skip locked`。沒有發現在持有 DB 鎖時對外連線。
- 游標：`events.sequence` 只對已 commit 的列依序給號，`cursor_seq` 的用法正確。
- Migration 0027：升版語法與 FK 正確；降版依序 drop trigger、function、四張表，可逆。`revision／down_revision` 已由整合者改成 `0027`／`0026`。

## 6. 超出 ADR 或漏做

- 超出：沒有明顯的 overdesign。換 key 時清掉所有專案的確認並把 pending 標 `failed`（`p2_notion.py:103-107`）比 ADR 保守，可以接受。
- 漏做：資料庫欄位的建立或檢查（M4）、頁面被刪的處理（M5）、attention 解除（m5）、掃描原因（m3）。

---

## 7. 待確認（沒有把握，未列入問題）

1. **2,000 字的算法**：`notion_docs.py:35` 以 Python 字元（code point）切。Notion 的上限若以 UTF-16 code unit 計，含 emoji 等增補平面字元的段落會超過而被 400 拒絕。我沒有文件依據，需要對真實 Notion 或官方文件確認。
2. **migration 鏈**：這個分支只有 0024 與 0027，`down_revision = "0026"` 指向尚未合併的 E5；在 E3／E5 進來之前 `alembic upgrade` 會失敗。應該是預期中的整合順序，請整合者確認。
3. **AD 帳號**：`p2_notion.py:84-85` 只驗本機 `password_hash`；E7 把它改成可 NULL，AD 來源的 `repo_admin` 永遠 403，無法設定或移除 key。E4 合併後要決定是否改走 AD 驗證。
4. **整合測試環境**：`fake_notion.py:66` 綁主機的 `127.0.0.1:9900`，compose 網路裡的 engine 連不到；測試還需要 engine 與測試行程共用同一個 `CC_SECRETS_DIR`、engine 帶 `CC_ALLOW_FAKE_NOTION=1` 與 `CC_NOTION_API_BASE`。這些接線我在分支上沒看到，加上 M1、M3，整合測試第一次執行預期會失敗在環境而不是邏輯。
5. **換成另一個整合的 key**：更新頁面時只刪「頁面建立者」建的段落（`notion.py:180-188`）。若新 key 屬於不同的整合，新 bot 追加的區塊下次不會被刪，內容會累積重複。重新產生同一個整合的 token 不受影響；是否要處理請 owner 判斷。
6. **`CC_PUBLIC_URL` 未設定**：連結變成相對路徑（`notion_docs.py:116`、`p2_notion.py:239`），資料庫的 URL 欄位可能被 Notion 拒絕。是否應在未設定時拒絕歸檔，請整合者決定。

## 結論

`changes_requested`

合併前必須處理：M1、M2、M3（部署可用性，需要整合者與 E6 一起定案）、M4、M5（真實 Notion 行為）、M6（補測試）。Minor 可以排在第二波之前；m1、m2、m4 建議與 major 一起修，改動都很小。
