# PM-R2 審查：工作包 W2（PM-5 收件匣後端）

審查者：claude-ai02（獨立審查，程式非本人撰寫）
範圍：commit `a6b3ccd8`（測試）、`9e3b971f`（實作）、`a7fd6384`（測試修正）。
檔案：`engine/cc_engine/domain/my_inbox.py`、`engine/cc_engine/api/pm_inbox.py`、`tests/unit/engine/test_my_inbox.py`、`tests/integration_pm/test_inbox.py`。

已執行：`PYTHONPATH=tools:engine:runner .venv/bin/pytest tests/unit/engine/test_my_inbox.py -q -p no:cacheprovider` → 11 passed。
未執行：整合測試（依指示由整合者執行）；ruff／mypy 在本環境沒有拿到執行許可，所以沒跑。

對照過的既有權限函式：`api/app.py:358-367`（`can_answer`）、`api/app.py:398-414`（任務指令需 operator）、`domain/service.py:255`（任務核准的四眼原則）、`domain/specs.py:166-181`（規格核准：owner、非作者、最新一版、draft）、`domain/pipeline.py:72-109`（合併核准：owner；GitLab 在 202 時就把 decision 寫成 approve）、`domain/fleet.py:288-318`（attention 的 ack／resolve 角色）、`domain/fleet.py:201-213`（`raise_attention` 的重開邏輯）。

---

## 1. 逐條驗收條件

| # | 判定 | 依據 |
|---|---|---|
| R1 六種類型、角色分流 | **部分符合** | `my_inbox.py:12-55`。提問的條件（`:27`）與 `can_answer` 相同（`app.py:365-366`）；三種核准都限 owner（`:32`、`:38`、`:47`）；放行給 owner＋operator（`work` 只含這兩種角色，`:14`），與 `ready` 需要 operator 一致（`app.py:409`）；viewer 被 `grants` CTE 排除（`:14`）。例外：帶有 `agent_id` 的專案層級 attention 會給 owner／operator，但他們不能處理，見 M1。 |
| R2 四眼原則 | 符合 | 規格：`:32` `r.created_by is distinct from uid`（與 `specs.py:173` 一致）；任務：`:38` `t.created_by is distinct from uid`（與 `service.py:255` 一致）。合併核准依工作單不排除建立者。 |
| R3 被退回的版本不出現，新版本出現 | 符合 | `:33` 只取最新一版；`:34` 排除有 `reject` 紀錄的版本（`specs.py` 退回時不改 `status`，只寫 approvals，所以必須用這一個條件，實作有寫到）。 |
| R4 一個提問只有一個項目 | 符合 | `:54` `x.kind <> 'question'`；提問的 attention 是 `kind="question"`（`questions.py:127`）。 |
| R5 GitLab 核准後就消失；新核准是新的項目且未讀 | 符合（測試偏弱，見 T1） | `:47` 只看 `a.decision = 'pending'`；GitLab 路徑在 `gitflow.merge` 回 202 後立刻把 decision 寫成 approve（`pipeline.py:94-105`），所以 broker 合併之前項目已經不在。新的核准有新的 id，所以 key 不同，也不會有已讀紀錄。 |
| R6 處理完項目消失、`unread_count` 減少 | 符合（測試缺兩類，見 T2） | 每一類都用「處理後會改變」的欄位當條件：提問 `q.state`、規格 status／reject、任務 `state`／`decision`、放行 `state`、合併 `decision`、attention `state`。 |
| R7 個人已讀；重新開啟後又變成未讀 | 符合（語意上有一個小問題，見 m1） | `:57` `read_at is null or read_at < since`；`mark` 寫入 `greatest(clock_timestamp(), since)`（`:108-112`）；`read_at` 依 `user_id` 分開存；重新開啟用 `last_seen_at`（`:50`）。 |
| R8 不在收件匣裡的 key → 404，不寫入 | 符合 | `select_keys`（`:79-86`）在任何寫入之前，對整批做檢查，只要有一個不合法就丟 404；`mark` 只在檢查通過後才 insert／delete（`:103-116`）。看不到的專案的 key 和不存在的 key 都回同樣的 404，所以無法從狀態碼分辨是哪一種。 |
| R9 沒有權限的專案不出現、不計數；agent 層級只給 fleet_admin | 符合 | 所有來源都透過 `grants`（`:12-17`、`:30`、`:52`）；agent 層級要 `x.project_id is null and x.agent_id is not null and admin`（`:55`）；連結的 task join 有加 `t.project_id = x.project_id`（`:53`），所以 agent 層級 attention 不會帶出別的專案的 task id。`unread_count` 只從可見的列計算（`:68-76`）。 |

## 2. 權限與資料外洩

- 清單、計數、錯誤訊息、狀態碼：都沒有發現外洩。`unread_count` 和 404 都只根據 `_rows` 的結果；查詢參數全部參數化（`%(uid)s`、`%(admin)s`、`%s`）。
- 四眼原則沒有被繞過（只影響「看到」，真正的檢查仍在 `specs.approve`／`service.decide_approval`）。
- 唯一的權限問題是 M1：分流用的規則和既有 `resolve_attention` 的規則不同。這不是外洩，而是項目給錯人。

## 3. 發現的問題

### M1（major）帶有 agent 的專案 attention 給了不能處理的人，卻沒有給能處理的人
- 位置：`engine/cc_engine/domain/my_inbox.py:52-55`；對照 `engine/cc_engine/domain/fleet.py:292-295`、`:307-310`。
- 情境：runner 回報行程沒有清乾淨，或取消沒有確認時，`runner_gateway.py:290-291`、`:345-346`、`:377-379` 會建立同時帶有 `project_id` 和 `agent_id` 的 attention（`tree_not_clear`／`cancel_unconfirmed`，agent 被隔離）。收件匣用 `g.project_id is not null` 把它放進該專案 owner 和 operator 的收件匣。但 `ack_attention` 和 `resolve_attention` 只要 `x["agent_id"]` 有值，就要求 `fleet_admin`，否則回 403。結果：
  1. owner／operator 收到一個 critical 的未讀項目，點進去卻什麼都不能做，而且只要 fleet_admin 不處理，這個項目就會一直留著；
  2. 真正能解除隔離、resolve 它的 fleet_admin，如果在那個專案沒有 owner／operator 授權，收件匣裡就看不到它。
  這違反工作單開頭的原則「每一類都只給**真的能處理它的人**（看得到不等於能處理）」。
- 建議：用 `resolve_attention` 的同一套規則分流。`x.agent_id is not null` 時只給 `fleet_admin`（不論有沒有 `project_id`）；`x.agent_id is null` 時給專案 owner／operator。最好直接在 `fleet` 抽出一個共用的判斷，不要另寫一套。工作單表格的「專案層級／agent 層級」措辭需要整合者確認後寫進 PM-5，並補一個整合測試：有 `project_id`＋`agent_id` 的 attention，owner 看不到，fleet_admin 看得到。

### m1（minor）重新開啟過的 attention 每次重複發生都會變回未讀
- 位置：`engine/cc_engine/domain/my_inbox.py:50`；對照 `engine/cc_engine/domain/fleet.py:207`。
- 情境：`raise_attention` 只要同一個 key 再發生一次，就會更新 `last_seen_at`，即使它目前還是 open。從沒重新開啟過的 attention 用 `created_at` 當 `since`，重複發生不影響；只要重新開啟過一次（`reopened_count > 0`），之後每次重複發生都會把 `since` 往後推，項目就會跳回最上面、變成未讀、選單數字加一。例如 `auth_required`（`fleet.py:335`）在同一個 agent 每次 attempt 失敗時都會再觸發一次。同一種錯誤，行為卻要看它「曾經被 resolve 過沒有」，使用者會覺得已讀標記沒有用。
- 建議：`since` 應該是「最近一次重新開啟的時間」，而不是「最近一次看到的時間」。現有欄位沒有這個值，migration 又是凍結的，所以有兩個做法：(a) 整合者另開 migration，加 `reopened_at`，由 `raise_attention` 在 `state <> 'open'` 時寫入；(b) 暫時接受，在 PM-5 寫明「重新開啟過的 attention，之後每次重複發生都算新消息」。

### m2（minor）每次讀收件匣都會全表掃描 outbox 和 approvals
- 位置：`engine/cc_engine/domain/my_inbox.py:19-23`（`held_since`）、`:34`（`approvals.subject`）。
- 情境：`engine.outbox` 只有 `created_at` 的部分索引（`0001_s1_core.py:155`、`0004_s3_planning.py:118`），`aggregate_id` 沒有索引，而且 outbox 從不刪除。`approvals.subject` 也沒有索引。`GET /me/inbox` 每 30 秒會被選單徽章呼叫一次，每個開著的分頁、每個使用者都會呼叫，每次都要掃描整個 outbox；而且每個「最新且為草稿」的規格版本，都要掃描一次 approvals。現在資料量小沒問題，但成本會隨 outbox 一起長大。
- 建議：整合者評估加一個 migration：`create index on engine.outbox (aggregate_id, created_at) where type in ('task.created','task.transitioned')` 與 `engine.approvals (subject)`（milestones／insights 也會用到 outbox 的 aggregate_id）。不加的話，至少在 PM-5 記下來，當作已知的擴充限制。

## 4. 測試

- 單元測試 `test_my_inbox.py`：直接拿 `ITEMS` 這段 SQL 在 SQLite 上執行，所以拿掉或寫錯某個條件（四眼、reject、`kind <> 'question'`、`requires_owner`、fleet admin）都會失敗，不是只測替身。不過這是 SQLite 的語意，Postgres 的型別（uuid 與 `||`、timestamptz 比較）要靠整合測試確認。`test_filtered_page` 有測 200 筆截斷與 `unread_count` 不受截斷影響，`test_assignment_does_not_restart_release_wait` 有測放行的 `since` 不會被 `updated_at` 帶動。
- 整合測試 R1–R4、R7–R9 都有實際走 API。

### T1（minor）R5 的測試沒有走真的核准合併路徑
- 位置：`tests/integration_pm/test_inbox.py:116-125`（`:122` 直接用 SQL 把 decision 改成 approve）。
- 情境：R5 要驗的是「owner 在 GitLab 專案核准之後、系統合併之前，項目就消失」。測試直接改資料庫，所以如果 `pipeline.decide_merge` 在 GitLab 路徑改成「等 broker 合併完成才寫 decision」，這個測試仍然會通過，但收件匣會一直顯示「等你核准合併」。我讀過程式，確認目前的實作是對的（`pipeline.py:94-105`），但這個測試防不住退化。
- 建議：改用 `POST /approvals/{id}/decision`（需要 digest；可以照 `merge()` fixture 先把 `digest` 設成 `merge_digest` 的值，或用 GitLab 的 fixture 走一次），斷言回 202 並且項目已經消失。

### T2（minor）R6 沒有驗「核准任務」和「核准合併」處理後消失
- 位置：`tests/integration_pm/test_inbox.py:92-99`。
- 情境：測試只處理提問、規格、放行、attention 四類，最後斷言剩下 `task-approval` 和 `merge` 兩筆。這兩類「決定之後要消失」只有單元測試（`test_done`、`test_merge` 也是用改資料的方式），沒有走 API。
- 建議：在同一個測試最後補上 owner 透過 `/approvals/{aid}/decision` 核准任務（建立者是 operator，所以 owner 可以核准）、核准或退回合併，再斷言兩筆都消失、`unread_count` 再減 2。

### T3（minor）M1 的情境沒有測試
- 建議：見 M1 的修法。

## 5. 超出或漏做

- 沒有看到 overdesign：沒有延後、通知、偏好設定。清理已讀紀錄是在讀取時順便做（`:93-100`），符合工作單「不另設排程」。清理有 `read_at <= now()` 保護，同時進行的標記不會被誤刪，而且是用未篩選的完整列表比對，所以篩選或截斷不會清掉別的已讀紀錄。
- `POST /me/inbox/read` 的 `{"all": true, "read": true}` 與契約 §3.2 一致；`all` 搭配 `read: false` 或同時帶 `keys` 會回 400（`pm_inbox.py:27-31`）。
- 漏做：沒有（除了 M1 的分流）。

## 6. 待確認

1. **放行項目在 `ready` 會被拒絕時仍然出現**：任務在 HOLD、已核准，但規格已經有新的一版、還沒 replan 時，`deps.request_ready` 的 `spec_gate` 會回 422（`deps.py:55`），收件匣仍然會列出「放行」，使用者點進去卻放行不了。工作單的條件字面上（暫停且已核准）是符合的；是否要把這種情況排除，或改成提示 replan，請整合者判斷。
2. **工作單表格裡「專案層級／agent 層級」的定義**：見 M1。如果整合者認為帶有 agent 的專案 attention 本來就該讓 owner 看到（當作通知），那麼 M1 改成「也要給 fleet_admin」即可，但這樣就和「只給能處理的人」矛盾，需要在 PM-5 寫明。

## 結論

`changes_requested`

理由：M1 讓專案 owner／operator 收到自己不能處理、也不會自己消失的 critical 項目，而唯一能處理的 fleet_admin（如果沒有專案授權）卻收不到，違反工作單的核心原則「只給真的能處理它的人」。修 M1 並補上對應測試後即可 approve；m1、m2、T1、T2 可以和 M1 一起修，也可以記錄下來之後處理。
