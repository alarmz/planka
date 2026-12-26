# P2-RE3 審查結果：工作包 E3（F3 規劃 agent，ADR-0022）

審查者：claude-mis（獨立審查，未修改任何程式或測試）｜日期：2026-12-26｜分支：`cc/p2-p2-re3`
審查對象：`b4707a2e`（測試）、`4b204234`（實作）、整合 commit `f6e1de48`（migration id、OpenAPI）。

## 結論：`changes_requested`

沒有發現權限繞過、秘密外洩或 SQL 注入。要求修改的原因是：真實 runner 一跑就會讓規劃失敗的四個 major（M1–M3、M5），一個漏做的流程（M4），以及一個若成立就是 blocker 的待確認事項（Q1：service user 在 Planka 建不了專案）。

## 我做了什麼、沒做什麼

- 讀完 E3 全部實作與測試，並對照它依賴的既有程式（`access`、`attachments`、`specs`、`repos`、`fleet`、`gitflow`、`questions`、`ci_log`、`api/app.py`、migration 0001–0024、`worker.py`、`workspace.py`、`normalize.py`、`admin.py`、Planka client）。
- 執行 `PYTHONPATH=tools:engine:runner .venv/bin/pytest tests/unit -q -p no:cacheprovider`：**1353 passed**。
- **沒有執行**：`tests/integration_p2/test_planning.py`（沒有資料庫）、任何真實 provider、Planka。我想用 Python 小片段驗證 M2、M3 的正規表示式，但指令未獲准執行；這兩項是逐字讀 regex 得出的結論。
- **沒有讀** Planka server 的原始碼（在工作目錄之外），所以 Q1 列為待確認。

---

## 一、問題清單

### Major

**M1. 規劃超過 10 分鐘必定被 watchdog 以 `no_progress` 砍掉**
- 位置：`runner/cc_runner/plan.py:99-147`、`engine/cc_engine/domain/runner_gateway.py:431-435`
- 情境：`plan.run` 串流 provider 輸出時不送任何事件（只有結尾可能送一個 question）。Engine 只在收到事件時更新 `progress_at`（`runner_gateway.py:223-224`），heartbeat 與 `/instructions` 都不算。規劃用的 watchdog 是 `progress_at < now - 600s`，所以 ACK 後 600 秒就會下 `no_progress` 停止指令。停止後算一次失敗，三次就 `failed`。讀一個真實 repo 再寫規格與 DAG，超過 10 分鐘很常見。
- 建議：規劃期間定期送不含內容的 `progress` 事件（plan 階段已允許 `progress`，`runner_gateway.py:193`），或規劃只用總時限、不檢查 inactivity。補一個單元測試：長串流期間有送出 progress。

**M2. Codex 規劃 agent 的指令白名單太窄，一般的唯讀指令會讓 attempt 直接失敗**
- 位置：`runner/cc_runner/plan.py:51-61`（白名單）、`plan.py:33-40`（prompt 沒有告訴模型哪些指令可用）
- 情境：只放行 `ls|cat|rg|head|tail|pwd|wc`，參數字元限 `[\w./* -]`。以下都會被判為 `permission_denied` 並中止整個 attempt：
  - `rg "TODO" src`、`cat "a b.md"`（引號不在字元集內）
  - `sed -n '1,200p' file`、`grep`、`find`、`git log`、任何管線（`rg foo | head`）
  - 外層不是 `/bin/bash`、`/bin/sh`、`/usr/bin/bash` 的包裝（例如 `bash -lc '...'`）不會被拆開，整串比對失敗
- Codex 已經用 `--sandbox read-only` 執行（`plan.py:26`），寫入本來就被沙箱擋住；這層過濾實際上是把正常讀檔變成失敗。三次後提案 `failed`。
- 建議：以沙箱加事後的 `workspace.untouched` 檢查為準，這層只擋明確的寫入與推送（`file_change`、`git push` 等）；或至少在 prompt 寫明可用指令並放寬引號與 `sed -n`、`grep`、`find`。現有測試只測「該擋的有擋」（`tests/unit/runner/test_plan.py:17-19, 55-56`），沒有測常見讀取指令不被擋。

**M3. 秘密偵測用 `ci_log.redact` 的 key=value 規則，會把一般規格文字當成秘密**
- 位置：`engine/cc_engine/domain/planning.py:17-19`（`unsafe`），用在 `:23`、`:46`、`:74`、`:199`、`:229`；規則在 `engine/cc_engine/domain/ci_log.py:26-28`
- 情境：`_KEY_VALUE` 比對「`token|secret|password|api_key|credential` 後面接 `:` 或 `=` 再接任何非空白字」。所以：
  - 規劃輸出的規格寫「`- password: 至少 12 字元`」或任務標題「`Rotate secret: weekly`」→ `problem()` 回 `secret_detected` → 三次後 `failed`。凡是登入、金鑰管理類的專案幾乎都會中。
  - 入口 B：既有（人寫的）規格或討論留言有這種句子 → `instructions()` 在 `:229` 丟 422 → runner 收到的不是 200，記成 `invalid_document`（`plan.py:107-108, 145`）→ 重試三次都一樣，最後 `failed`，畫面上的原因還是誤導的 `invalid_document`。
  - 使用者的構想文字寫「`token: 由使用者輸入`」→ 送出就 422。
- runner 端的 `normalize.redact`（`plan.py:76, 121`）同樣有這條規則。
- 建議：規劃內容只用高信心的樣式（`attachments.secret_scan` 與 `ci_log._SECRETS` 的 token 格式、私鑰區塊），不要用 key=value 規則；`instructions` 被擋時回報真正的原因，而且不要重試。補測試：含「password: 至少 12 字元」的規格可以存檔。

**M4. 提案沒有「拒絕／關閉」的路；agent 的 2 個名額會被永久佔住**
- 位置：`engine/cc_engine/domain/planning.py:186`（四個動作的狀態表）、`:129-131`（名額計算）、`db/migrations/versions/0025_p2_planning.py:17`（狀態集合）
- 情境：
  - agent 主動提出的 `pending` 提案，人只能「受理」。不想要的提案沒有辦法關掉。名額算的是「不是 `created` 也不是 `failed`」的提案，所以兩個沒人要的提案會讓這個 agent 從此無法再提（永遠 409 `proposal_limit`）。唯一的出路是受理 → 花模型費用規劃 → 真的建一個專案，或讓它失敗三次。
  - `awaiting_owner` 的提案，owner 只能「建立」或「退回重做」。退回會立刻回到 `planning` 再跑一次模型，無法單純放棄。
  - ADR §2.6 的清單狀態有「已退回」，實作裡沒有對應的狀態。
  - `failed` 是終點，沒有重試動作（要重新送一份）。
- 建議：加一個終止動作（例如 `reject`，狀態 `rejected`，指定 owner 或 `project_creator` 可按，寫 audit），名額計算排除它。這需要動 migration 的 check。

**M5. agent 主動提案在真實 runner 上不會發生**
- 位置：`runner/cc_runner/worker.py:399`、`runner/cc_runner/plan.py:81-96`、`runner/cc_runner/live.py`（全檔沒有 proposal 相關文字）
- 情境：runner 只在 dev agent 的整則訊息剛好是 `{"kind":"proposal","idea":"..."}` 時才轉成提案事件，但 dev 的 prompt 從來沒告訴模型有這個格式。Engine 端與 runner 的轉送都在，來源卻不存在。整合測試（`tests/integration_p2/test_planning.py:153-170`）是測試自己直接 POST 事件，所以測不出來。
- 建議：在 dev 的 prompt 加上這個格式的說明（`live.py` 的 `prompt` 不在 E3「只加分派」的範圍內，需要整合者同意）；或明確決定這一項延後，並在回報寫清楚。

### Minor

**m1. 租約遺失時，規劃 attempt 的 recovery report 固定回報 `tree_clear = True`**
- 位置：`runner/cc_runner/worker.py:453-459`、`runner/cc_runner/plan.py:127-131, 147`
- 情境：`plan.run` 沒有接 `LeaseLost`／`Fenced`。provider 執行中租約遺失 → heartbeat 執行緒停掉 provider → 迴圈結束 → 結尾的 `/finish` 丟 `LeaseLost` → 外層 `worker.run` 以「provider 還沒啟動」的假設呼叫 `self.recover(True)`。`plan.py:131` 算出的 `tree_clear` 與 `self.tree_clear` 都被丟掉。若 provider 的行程群組其實沒停乾淨，Engine 會以為已停，不會隔離這個 agent（違反 ADR-0011 §6 的做法）。
- 建議：`plan.run` 自己接 `LeaseLost`／`Fenced`，用實際的停止結果呼叫 `a.recover(...)`，比照 `run_provider`（`worker.py:532-534`）。

**m2. 規劃 attempt 卡在 `recovery_pending` 時，提案永遠停在「規劃中」，沒有任何提示或人工出口**
- 位置：`engine/cc_engine/domain/runner_gateway.py:406-408`、`engine/cc_engine/scheduler/claim.py:119-120`
- 情境：runner 主機在規劃中重開機，recovery report 沒送出。sweeper 只寫一筆 audit。提案留在 `planning`，又因為有 `recovery_pending` 的 attempt 而不會再被排程。任務有 `RECOVERY_PENDING` 狀態與 `retry` 指令（`service.py:160`），提案什麼都沒有。配合 M4，提案人只能再送一份。
- 建議：sweeper 對規劃 attempt 開一筆 attention（帶 agent），並讓 M4 的終止動作能處理這種提案。

**m3. 新專案提案失敗的 attention，提案人與指定 owner 多半看不到，不相干的人反而看得到**
- 位置：`engine/cc_engine/domain/planning.py:276-277`、`engine/cc_engine/domain/fleet.py:258-266`
- 情境：入口 A 的提案沒有 `project_id`，attention 只帶 `agent_id`。這種 attention 的可見範圍是「在該 agent 所屬專案有授權的人」。純 `plan` 的 agent 可以不綁任何專案（`admin.py:278-280`），那就只有 `fleet_admin` 看得到。反過來，規劃 agent 所屬專案的成員會看到別人提案的失敗訊息（只有原因代碼，沒有內容）。
- 建議：規劃失敗的通知改走提案本身（提案人與 owner 看提案狀態），attention 只給 `fleet_admin`；或為這類 attention 加上依提案人的可見規則。

**m4. `board_factory.create_project` 中途失敗會在 Planka 留下孤兒專案，重按會再建一套**
- 位置：`engine/cc_engine/domain/board_factory.py:25-31`
- 情境：Planka 專案建好後，建看板或某一欄失敗或逾時 → 502，交易回滾，`creation_key` 沒寫入 → 下次重按從頭再建一個 Planka 專案。冪等只保護「整筆成功之後」。另外這 8 個 Planka 呼叫是在持有提案列鎖與 advisory lock 的交易裡做的（`planning.py:173, 207`），每個逾時 10 秒。
- 建議：失敗時刪掉剛建的 Planka 專案（best effort），或先找同名、由 service user 建立的專案來重用。

**m5. migration 0025 的 downgrade 在有規劃資料時會失敗**
- 位置：`engine/cc_engine/db/migrations/versions/0025_p2_planning.py:50-58`
- 情境：只要有一筆 `stage_kind = 'plan'` 的 attempt，`task_id set not null` 與還原的 `stage_kind` check 都會失敗。對照 `0015_task_questions.py:73`，既有 migration 的 downgrade 會先處理資料。
- 建議：downgrade 先刪規劃 attempt 的 `leases`、`attempt_events`、`attentions` 參照與 attempt 本身。
- upgrade 部分我逐條對過既有 schema，沒有發現問題：`attempts_stage_kind_check` 名稱正確、`spec_revisions.created_by` 與 `attentions.project_id` 可為 NULL、`attempts.failure_class` 與 `attempt_events.kind` 沒有 check、唯讀角色只拿到不含內容的欄位（`:37-38`）。

**m6. 入口 A 選了既有 repo target，規劃 agent 還是看不到 repo**
- 位置：`engine/cc_engine/domain/runner_gateway.py:65-70`（只有 `project_id` 存在才給快照）、`engine/cc_engine/domain/planning.py:79-83`
- 情境：ADR §2.2 A-1 允許構想附「既有 repo target」。實作只在「建立專案」時綁定，規劃時 workspace 是空的，agent 等於盲寫。另外選 target 需要 `repo_admin`，比 ADR 嚴（ADR 沒規定）。
- 建議：在回報寫明這是刻意的保守選擇，或讓有 target 的提案也拿唯讀快照。

**m7. 指示拿不到時會白白重試三次，原因也不對**
- 位置：`runner/cc_runner/plan.py:105-108, 145`、`engine/cc_engine/domain/planning.py:216-231`
- 情境：提案人對附件所屬專案失去權限 → `/instructions` 回 404 → runner 把 404 當租約遺失（`worker.py:204-206`）→ 等租約過期（約 1 分鐘）→ 記成 `provider_failed`。422 則記成 `invalid_document`。三次都一樣，最後 `failed`。
- 建議：`instructions` 失敗時由 Engine 直接把提案標成失敗並寫真正的原因。

**m8. `decide` 先查提案再查權限，任何登入者可以分辨提案 id 是否存在**
- 位置：`engine/cc_engine/domain/planning.py:173-183`
- 情境：不存在回 404，存在但無權回 403。清單與單筆 GET 都正確回 404（`p2_proposals.py:30-32`），只有這裡不一致。id 是隨機 UUID，實際風險低。
- 建議：無權時也回 404。

**m9. `blocked()` 放行的指令仍可執行程式或讀 workspace 以外的檔案**
- 位置：`runner/cc_runner/plan.py:59`
- 情境：`rg --pre ./x.sh foo` 完全符合白名單，而 `--pre` 會對每個檔案執行指定程式；`cat /home/.../.codex/auth.json` 這類絕對路徑也放行。真正的防線是 Codex 的唯讀沙箱與輸出的秘密掃描，所以列 minor；和 M2 一起看，這層過濾擋錯了對象。

---

## 二、逐條驗收（契約 §4 E3）

| # | 判定 | 依據 | 備註 |
|---|---|---|---|
| R1 | 符合 | `planning.py:50-52, 86-88` | 其他人 403；測試 `test_planning.py:61, 110` |
| R2 | 部分符合 | `claim.py:112-133, 140-146`；`planning.py:268-270` | 領取與交回正確；沒有 `plan` 能力的領不到。真實執行超過 10 分鐘會被砍（M1） |
| R3 | 符合 | `planning.py:22-40, 271-277` | 第 3 次 `failed` 並開 attention；attention 的可見範圍見 m3 |
| R4 | 部分符合／待確認 | `planning.py:204-211`；`board_factory.py:18-40` | Engine 端邏輯正確（指定 owner 才能按、重按回同一筆）。Planka 端能不能建見 Q1 |
| R5 | 符合 | `planning.py:193-196, 227` | 意見在 `feedback`，prompt 會帶（`plan.py:33-34`） |
| R6 | 符合 | `p2_proposals.py:17-20`；`api/app.py:114-116` | agent token 在本包端點回 403，在核准與 materialize 回 401 |
| R7 | 符合 | `specs.py:217-218`；`claim.py:61-63` | 未核准的版本 materialize 回 409，也不會被排程 |
| R8 | 符合 | `planning.py:108-120, 164-169, 222-226` | 新草稿標 agent 作者；舊核准版不變。對 READY 任務的影響見 Q5 |
| R9 | 部分符合 | `planning.py:123-139` | 佇列、受理、上限 2 都正確。真實 runner 不會產生提案（M5）；名額無法釋放（M4） |
| R10 | 部分符合 | `plan.py:19-30, 43-68, 133-136`；`worker.py:315` | 唯讀與寫入偵測都在。Codex 的正常讀取會被誤擋（M2） |
| R11 | 符合（過嚴） | `planning.py:17-24`；`plan.py:71-78, 121-123` | 有秘密就不存檔並回報原因；誤判見 M3 |
| R12 | 符合／待確認 | `board_factory.py:15, 21-24, 38` | 六欄含「等待處理」、同 key 不重建、有呼叫 `apply_default_grants`。Planka 權限見 Q1 |
| R13 | 符合 | `planning.py:155-161` | 既有專案的草稿請求另外要求專案授權 |

## 三、ADR-0022 §2 各項決定

| 決定 | 判定 | 依據 |
|---|---|---|
| §2.1 `plan` 能力、唯讀 workspace、無 Git broker、只輸出結構化文件 | 符合 | `admin.py:278-280, 531`；`runner_gateway.py:63-75`（envelope 沒有 `allowed_ref`）；`planning.py:245-246`（帶 bundle 或 sha 的 finish 一律 `permission_denied`） |
| §2.1 規劃 agent 不拿 Planka／Engine 管理權限 | 符合 | 建板、綁定、存規格都在 `planning.decide`／`save`，由使用者 session 觸發 |
| §2.2 A-1 入口、角色、附件、repo target | 部分符合 | 見 m6 |
| §2.2 A-1 agent 用 `kind = proposal` 提案、要人受理 | 部分符合 | M5、M4 |
| §2.2 A-2 驗證、循環、scope，最多 3 次 | 符合 | `planning.py:22-40`（比 materialize 多檢查 `parent` 造成的循環） |
| §2.2 A-3 owner 建立專案；退回附意見 | 部分符合 | 見 R4、Q1、Q2；沒有「已退回」狀態（M4） |
| §2.2 A-4 未核准不派工 | 符合 | 沿用既有檢查 |
| §2.2 B 起草／修改、討論留言帶入 | 符合 | `planning.py:108-120, 222-226` |
| §2.3 `author_kind`、`author_agent_id`；agent token 打不到；不自動核准 | 符合 | `0025:11-14`；`specs.py:97, 163-164`。四眼原則見 Q4 |
| §2.4 規劃 agent 可提問 | 符合 | `runner_gateway.py:197-203`；`planning.py:247-259, 197-202` |
| §2.5 附件規則、輸出掃描 | 符合 | `planning.py:62-76, 92-93`（要 `send_attachments` 明確同意、只收文字類型、秘密附件拒絕） |
| §2.6 畫面 | 第二波 | 不在這包 |
| §4 每個 agent 最多 2 個未決提案 | 符合 | `planning.py:128-131`（先鎖 agent 列，併發安全） |
| §4 沿用時間與重試上限 | 部分符合 | 5400／600 秒寫死在 `runner_gateway.py:431-435`；600 秒的問題見 M1 |

## 四、安全檢查結果

- **端點權限**：本包六個使用者端點都先過 `session()`（`p2_proposals.py:17-20`）；agent 端點 `/attempts/{id}/proposals` 用 runner 身分加 fencing。沒有漏的端點。
- **資訊分辨**：清單與單筆 GET 對不可見的提案回 404；只有 `decide` 有 m8 的差異。`project_creator` 看得到所有新專案提案（含已建立專案的規格草稿全文），這是契約 R13 的規定，不是漏洞。
- **秘密**：提案表不存任何憑證；fencing token 只存雜湊，audit 不含 token；runner 的 log 只記原因代碼不記內容（`plan.py:60, 66, 95, 123, 146`）。唯讀角色看不到 `idea`、`document`、`feedback`、`question`、`answers`。
- **注入**：SQL 全部參數化（`planning.py:144` 接的是常數字串）；附件用 UUID 當儲存鍵；沒有路徑或 LDAP 組字。
- **agent → 使用者端點**：403／401，測試有鎖（`test_planning.py:86-87, 104-105`）。

## 五、測試

- 單元測試 1353 通過。整合測試未執行。
- **只測到替身的**：`tests/unit/engine/test_board_factory.py:15` 的「同 key 不重建」靠 mock 回傳既有列，`creation_key` 的 SQL 寫錯也會通過；真正的保護只在未執行的整合測試。
- **沒有測試的行為**：
  - provider 真的跑起來的規劃流程（`plan.run` 的成功路徑、提問路徑、`workspace.untouched` 偵測到變更）
  - 規劃 attempt 的 watchdog、租約過期、recovery report
  - 綁了 repo 的專案走入口 B（`runner_gateway.py:66-70, 94-99` 的快照與 source）
  - 附件與 `repo_target_id` 的提案
  - `requires_owner` 的提問與 owner 改派（`planning.py:248-256`）
  - `owner_required`（專案沒有可用的 owner）
  - migration downgrade
- R10 的單元測試只驗「空 workspace 不能寫」與「兩個危險指令被擋」，沒有驗常見的讀取指令可以通過（M2 因此沒被發現）。

## 六、超出或漏做

- **超出**：`plan.blocked()` 的指令白名單（ADR 只要求唯讀與擋下並記錄，沙箱已做到；見 M2、m9）。其他新增（`projects.creation_key`、獨立的 `/attempts/{id}/proposals` 端點、recovery 支援）都有必要，不算過度設計。
- **漏做**：提案的終止動作與「已退回」狀態（M4）；dev prompt 的提案格式說明（M5）；入口 A 的 repo 唯讀快照（m6）。

## 七、待確認（我沒有把握，請整合者實機確認）

**Q1（若成立是 blocker）：Planka service user 可能沒有權限建專案**
- 已確認的事實：`board_factory.py:25-27` 用 service user 的 API key 呼叫 `POST /api/projects`；service user 是以 `role: "boardUser"` 建立的（`admin.py:133-134`）；測試的 `seed_board` 用的是 Planka 管理員（`tools/cc_testkit/stack.py:87-94`），既有的 `bind-board` 也是用管理員操作再把 service user 加為看板成員（`admin.py:166-178`）。
- 我的理解（未驗證，Planka 原始碼在工作目錄外沒有讀）：Planka 2 只允許 `admin` 或 `projectOwner` 建專案。若如此，「建立專案」在真實環境一律回 502 `board_creation_failed`，R4 與 E5 第 3 步都過不了。
- 整合測試一跑就會知道。若成立：把 service user 升為 `projectOwner`（要改 `bootstrap-planka`，不在 E3 範圍），或改用管理員憑證建板。

**Q2：service user 建的私人專案，人在 Planka 裡看不到**
- `board_factory` 沒有把 owner、operator 加進 Planka 專案或看板成員。Engine 的授權有建，但人打開 Planka 看不到這個看板。ADR 只寫「建看板、綁定成專案」，沒說成員；請確認是否需要。另請確認 service user 對自己建的看板有建卡片的權限（`bind-board` 會明確加 `editor` 成員，這裡沒有）。

**Q3：`claude --tools` 與 `codex exec --ephemeral` 是否存在於機器上安裝的 CLI 版本**
- `plan.py:26, 28-29` 用了既有 `live.command`（`live.py:39-42`）沒用過的旗標。若 CLI 不認得，每次規劃都以非零結束，三次後 `failed`。

**Q4：AI 草稿讓四眼原則失效，是否接受**
- agent 起草的版本 `created_by` 是 NULL（`specs.py:163`），所以 `specs.approve` 的「作者不能核准」檢查（`specs.py:178`）不會擋下要求起草的人。專案 owner 可以請 AI「照我說的寫」，再自己核准。ADR §2.3 只說「一樣要 owner 核准」。新專案提案若指定自己當 owner（ADR §5.3 允許），也是同一個人走完全程。

**Q5：AI 草稿一存檔，舊核准版本衍生的 READY 任務就不再派工**
- `claim.py:61-63` 要求任務的規格版本「已核准且是最新版」。這是既有規則，人寫草稿也一樣；但現在 operator 按一下「請 AI 起草」就會觸發。R8 的測試只驗 RUNNING 的任務不受影響（`test_planning.py:144`）。請確認這符合「進行中的任務不變」的意思。

**Q6：Codex 事件裡 `command` 欄位的實際格式**
- M2 的嚴重程度取決於它（`bash -lc ...` 或 `/bin/bash -lc ...`）。即使是後者，引號、`sed -n`、管線仍會被擋。

## 八、建議的修正順序

1. 先跑整合測試，確認 Q1（決定 R4 是否可行）。
2. M1、M2、M3：三個都會讓真實規劃失敗，修法都在 E3 自己的檔案內。
3. M4：需要改 migration 的狀態集合，趁 0025 還沒上線一起改。
4. M5：需要整合者決定是否讓 E3 動 dev prompt。
5. m1、m2、m5，其餘 minor 可排在第二波之前。
