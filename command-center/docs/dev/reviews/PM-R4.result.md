# PM-R4：工作包 W4（PM-7 後端）獨立審查

審查者：claude-alarmchang（獨立審查，程式非本人撰寫）｜日期：2026-12-24
審查對象：`6a6979e3`（測試）、`143b6d48`（實作）
範圍：`engine/cc_engine/domain/milestones.py`、`api/pm_milestones.py`、`domain/overview.py`、`domain/service.py`、`tests/unit/engine/test_milestones.py`、`tests/integration_pm/test_milestones.py`；驗收條件 PM7-R1–R7、R12 的整合部分。

## 結論：`changes_requested`

CRUD、權限、指派里程碑（不動 `version`／`updated_at`／核准摘要）、進度計算都正確，測試品質整體不錯。但健康度有兩個規則在**正式流程最常見的路徑**上算錯，現有測試都測不到：

1. 由規格產生的任務直接以 `HOLD` 建立，沒有 `task.transitioned` 事件，「暫停超過 72 小時」永遠不會成立（M1）。
2. 在「待核准」被取消的任務，核准紀錄永遠停在 `pending`，48 小時後專案永久顯示「有風險」，而且沒有任何畫面能讓人處理掉（M2）。

兩項都是讀程式確認的，沒有在資料庫上重現（審查環境連不到測試資料庫）。

## 我執行過的檢查

- `PYTHONPATH=tools:engine:runner .venv/bin/pytest tests/unit tests/contract -q -p no:cacheprovider` → **1363 passed**。
- `tests/integration_pm/` 沒有執行（無資料庫）；以整合者「已通過」的說法為準，我只讀測試內容。
- `ruff`／`mypy` 沒有執行（本次工作階段的指令權限不允許）。

## 1. 逐條驗收條件

| 條件 | 判定 | 依據 |
|---|---|---|
| R1 健康度每條規則、門檻前後、落後＋有風險並列 | **部分符合** | 規則與優先順序本身正確（`milestones.py:23-42`）；SQL `milestones.py:49-73`。但「暫停 72 小時」在規格產生的任務上失效（M1）、「核准 48 小時」會算到已取消任務的核准（M2）。 |
| R2 無已核准任務 → `inactive`；暫停不到 72 小時 → `on_track` | 符合 | `milestones.py:24-25`、`:57`（`active` 為 NULL 或 0 都走 inactive）。 |
| R3 `done／total`、已取消不算、父任務不重複 | 符合 | `milestones.py:76-80`，與 `overview.py:24-29` 的算法一致（已核准、非 CANCELED、非父任務）。 |
| R4 改里程碑不動 `version`、`approval_id`、摘要、狀態 | 符合 | `milestones.py:139` 只更新 `milestone_id`；`service.py` 的 `task_digest` 不含 `milestone_id`；`tasks` 上唯一的 trigger（0015/0016 `close_stale_task_question`）只在 `state`、`spec_revision_id` 變動時觸發。 |
| R5 跨專案 milestone 400；viewer 寫入 403；operator 改備註 403 | 符合 | `milestones.py:136-138`；`pm_milestones.py:18-21`、`:36`、`:69`、`:82`。 |
| R6 刪除後任務 `milestone_id` 變空，任務不受影響 | 符合 | 外鍵 `on delete set null`（migration 0021）；`milestones.py:130-132`。 |
| R7 同專案重複名稱 409 | 符合 | `milestones.py:115-124`（新增與改名都涵蓋）。 |
| R12〔整〕`group_by=milestone` 的 `count` 加總等於 `total` | 符合（W4 提供資料的部分） | `service.py` 的 `task_json` 回傳 `milestone_id`；測試 `test_milestones.py:174-185`。 |

## 2. 問題

### M1（major）由規格產生的任務永遠不會觸發「暫停超過 72 小時」

- 位置：`engine/cc_engine/domain/milestones.py:50-54`、`:61`。
- 原因：`transitions` 只取 `type='task.transitioned'` 的事件。`domain/specs.py:225-231` 把規格產生的任務**直接以 `state='HOLD'` 寫入**，只發 `task.created`，沒有任何 `task.transitioned`。這些任務的 `x.changed` 是 NULL，`x.changed < now()-interval '72 hours'` 為 NULL，`count(*) filter` 不計入。
- 失敗情境：owner 核准規格 → 產生 10 個任務（全在 HOLD）→ 一個月沒人放行。專案顯示「正常」，沒有任何原因。這是本系統產生任務的主要路徑，也正是這條規則要抓的情況。
- 同一件事 PM-5 已經處理過：`domain/my_inbox.py:22` 用 `task.created` 或「轉入 HOLD 的 `task.transitioned`」。兩個功能對「暫停多久」的答案目前不一致。
- 說明：工作單寫的是「最後一筆 `task.transitioned` 事件」，實作照字面做了；問題出在工作單沒考慮到直接以 HOLD 建立的任務。請整合者決定是否一併修工作單文字。
- 建議修法：沒有 `task.transitioned` 時退回 `task.created` 事件的時間（或 `tasks.created_at`），例如 `transitions` 的條件改成 `o.type in ('task.transitioned','task.created')`。並補一個整合測試：直接寫入一筆 HOLD 任務＋一筆 73 小時前的 `task.created`，預期 `at_risk`。
- 測試為何沒抓到：`held_task`（`tools/cc_testkit/fleet.py:23`）走 建立 → 送審 → 核准，一定會有 `task.transitioned`。

### M2（major）已取消任務留下的 `pending` 核准，讓專案永久「有風險」

- 位置：`engine/cc_engine/domain/milestones.py:68-69`。
- 原因：子查詢只看 `a.task_id is not null and a.decision='pending'`，不管這筆核准是否還是任務目前的核准、任務是否還活著。而 `domain/service.py:166-179` 的 `cancel` 指令只在 `MERGE_PENDING` 時把**合併核准**改成 `canceled`；任務在 `WAIT_APPROVAL` 被取消（`state_machine.py:36` 允許）時，任務核准紀錄維持 `pending`，之後沒有任何程式會改它。
- 失敗情境：operator 建立任務、送審，後來發現不需要而取消。48 小時後專案變成「有風險：1 個核准等待超過 48 小時」，而且永遠不會消失。收件匣（`my_inbox.py:36-38` 要求 `t.state='WAIT_APPROVAL'`）不會顯示這筆核准，使用者找不到要處理什麼；去核准它會因為 `CANCELED → HOLD` 不合法而失敗。
- 建議修法（擇一，前者不需動別人的檔案）：
  - 子查詢改成只算「目前有效」的核准：任務核准要求 `a.id = t.approval_id and t.state = 'WAIT_APPROVAL'`；合併核准要求 `a.id = t.merge_approval_id`（依工作單，合併核准不看任務狀態）。
  - 或由整合者在 `service.py` 的取消流程把任務核准一併改成 `canceled`（不屬於 W4 的檔案，且舊資料仍需要上面的條件）。
- 測試為何沒抓到：`test_pending_and_failure`（`tests/integration_pm/test_milestones.py:55-68`）用 fixture 插入一筆**沒有被任務引用**的 `pending` 核准，等於把「任何 pending 列都算」寫成了預期行為；修這一項時要連同這個 fixture 改成把 `tasks.approval_id`／`merge_approval_id` 指向它。兩個參數（`task`／`merge`）目前只差在 `subject` 字串，實作並不讀 `subject`，所以實際上是同一個案例跑兩次。

### m1（minor）每次總覽輪詢都要掃過整張 `engine.outbox`

- 位置：`engine/cc_engine/domain/milestones.py:50-54`，由 `overview.py:42` 在每次 `/dashboard` 呼叫。
- 原因：`outbox` 上只有兩個部分索引（未發布、未編號，`0001_s1_core.py:155`、`0004_s3_planning.py:118`），沒有 `aggregate_id` 的索引，而且這張表只增不減。總覽每 5 秒輪詢一次、每個開著的分頁各一次。
- 影響：資料量小時沒感覺，事件累積後總覽會越來越慢。`my_inbox.py`、`insights.py` 有同樣的寫法，不是 W4 獨有。
- 建議：由整合者加一個 migration，例如 `create index on engine.outbox (aggregate_id, created_at) where type = 'task.transitioned'`（migration 不屬於 W4）。不擋這次合併。

### m2（minor）空的里程碑：健康度與「下一個里程碑」的判定不一致

- 位置：`milestones.py:18`（`done < total` 才算逾期，0/0 不算）與 `milestones.py:91`（`not m["total"]` 視為未完成）。
- 情境：建立里程碑「v1」、目標日期已過、還沒指派任何任務。總覽把它列為「下一個里程碑」（日期已過、0/0），但健康度是「正常」，里程碑清單也不顯示逾期。工作單寫「已過目標日期且未完成」，空的里程碑算不算沒有明講；單元測試 `test_milestones.py:7`（`(-1, 0, 0, "on_track")`）把目前的行為固定下來了。
- 建議：兩處採同一個定義（我傾向：空的里程碑不算完成，也就會逾期），並在工作單補一句。

### m3（minor）備註可以存成空字串或純空白，且留下「誰、何時」

- 位置：`milestones.py:142-147`。
- 情境：owner 送 `{"note": "   "}`，`status_note` 存成空白，`status_note_by`／`status_note_at` 照樣更新，畫面會出現一則空的備註。名稱有 `strip()`（`:104`），備註沒有。
- 建議：`strip()` 後若為空就把三個欄位都設為 NULL（等於清除備註）。

## 3. 權限與資料外洩

沒有發現問題。逐項確認：

- 無權限的專案：`GET`／`POST …/milestones`、`PUT …/status-note` 經 `base._grant` 回 404 `project not found`，與不存在的專案相同（`pm_milestones.py:28`、`:36`、`:82`）。
- `PATCH`／`DELETE /milestones/{id}`：不存在與無權限都是 404 `milestone not found`，訊息相同（`pm_milestones.py:18-21`、`access.py:18-24`）；權限檢查在驗 body 之前，無權限的人拿不到 400／409 來探測名稱是否存在。
- `PUT /tasks/{id}/milestone`：無權限的任務 404；指到別的專案（不論呼叫者在那個專案有沒有權限）或不存在的里程碑一律 400 `invalid milestone_id`，分辨不出來（`milestones.py:136-138`）。
- `/dashboard`：`summaries` 只收已經用 `project_grants` 篩過的專案 id（`overview.py:31`、`:42`），計數都以這些 id 為範圍。
- 四眼原則：這一包不碰核准；`task_digest` 不含 `milestone_id`，改里程碑不產生也不改變任何核准紀錄。
- SQL 全部參數化，沒有字串拼接。
- 六個寫入路由都有寫 audit（`pm_milestones.py:39`、`:52`、`:62`、`:74`、`:85`）。

## 4. 正確性（其他已確認沒問題的地方）

- 併發：指派時對里程碑列取 `for key share`（`milestones.py:136`），與刪除互斥，不會留下指向已刪除里程碑的任務。重複名稱靠唯一索引＋捕捉 `UniqueViolation`，沒有先查再寫的空窗。
- 日期驗證：以 `fromisoformat` 來回比對，擋掉 `20261231`、`2026-02-29`（`milestones.py:107-114`）。`PATCH` 能分辨「沒帶 `target_date`」與「設為 null」（`:120-122`）。
- 門檻邊界：逾期是 `target < today`；3 天內含第 3 天；80% 用整數比較 `done*100 < 80*total`，沒有浮點誤差；4/5 剛好不算有風險。
- 進度：`count(a.id)` 搭配 `left join approvals … decision='approve'`，未核准的任務不計；父任務以 `not exists` 排除。
- 空資料：專案沒有任務時 `stats` 沒有列，`active` 為 NULL → `inactive`；沒有里程碑時 `items` 為 `[]`、`next_milestone` 為 `null`。

## 5. 測試

整體評價：整合測試會在實作寫錯時失敗，不是恆真。特別好的兩處：`test_transition_age` 先把所有事件設成 80 小時前再只改最後一筆，同時證明了「取最後一筆」與「不是用 `updated_at`」；`test_assignment_and_delete` 以整個 Task 內容相等來比對，`version`／`updated_at`／`state`／`approval_id` 任何一個被動到都會失敗。

缺口（都是「實作寫錯也不會失敗」的情況）：

| 缺口 | 說明 |
|---|---|
| R1：直接以 HOLD 建立的任務 | 見 M1，沒有案例。 |
| R1：核准 fixture 沒有連到任務 | 見 M2；`task`／`merge` 兩個參數實質相同。 |
| R2：有任務但都未核准 | `inactive` 只測了「完全沒有任務」（`test_milestones.py:42`）。把 `active` 的 `a.decision='approve'` 條件拿掉，測試照樣通過。建議加：只有 DRAFT 任務的專案 → `inactive`。 |
| R3：里程碑裡有未核准的任務 | `test_progress` 的任務全部已核准；把 `milestones.py:79` 的 `decision='approve'` 拿掉，測試照樣通過。建議在里程碑裡多放一個 DRAFT 任務，`total` 仍應為 5。 |
| 無權限者對 `PATCH`／`DELETE`／`PUT status-note`／`PUT tasks/…/milestone` | 只測了無權限的 `GET` 回 404（`:143`）；其餘寫入路由只測了 viewer 的 403。 |
| audit | 工作單「所有寫入都寫 audit」沒有任何斷言。 |
| `/dashboard` 的 `health`／`health_reasons` | 只在 `on_track`、原因為空時驗過（`:113`）；非正常狀態只經由 `GET …/milestones` 驗。兩者共用 `summaries`，風險低。 |

單元測試 `test_routes` 只檢查路由有登記，對驗收條件沒有鑑別力，但無害。

## 6. 超出或漏做

- 超出工作單：沒有。`can_edit`、`can_edit_note`、`overdue_days` 都在契約 §3.2 內。實作約 230 行，沒有多餘的抽象。
- 與工作單不符（不是 W4 造成的）：工作單的 `engine.milestones` 有 `position` 欄位，migration 0021 沒有；清單目前依 `target_date`（空的排最後）、`created_at` 排序（`milestones.py:80`）。沒有手動排序的功能需要它，建議從工作單拿掉這個欄位，而不是補上。

## 待確認

1. **「今天」用的是資料庫連線的時區**（`current_date`，`milestones.py:66`、`:76`）。`db/conn.py:17` 沒有設定時區，我沒辦法確認資料庫實際的 `TimeZone`。如果是 UTC，台灣使用者在每天 00:00–08:00 之間看到的「逾期 N 天」「3 天內到期」會比當地日期晚一天。請整合者確認資料庫時區，或在工作單明訂用哪個時區算日期。
2. **M1、M2 沒有在資料庫上重現**，是依 `specs.py:225-231`、`service.py:166-179` 的程式推得。建議整合者修之前各補一個會失敗的整合測試確認。
3. **被拒絕的任務核准**：`service.py:259-265` 在 `reject` 時不轉換任務狀態。我沒有追這條路徑之後任務怎麼回到草稿、舊核准會不會留下別的殘留，M2 的修法（只算任務目前引用的核准）應該一併涵蓋，但沒有驗證。
