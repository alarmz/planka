# PM-R3：工作包 W3（PM-9 後端與 runner）獨立審查

審查者：claude-mis（Claude）｜對象：`92f1a6ac`（測試）、`029a6fa1`（實作），作者 codex-alarmchang｜日期：2026-12-24

## 結論：`changes_requested`

原因只有一項 major（M1）：由獨立 scheduler pass 建立的 lease 不會記錄指引版本，該 attempt 會在沒有指引的情況下執行。其餘都是 minor，可以另外排。權限、四眼原則、SQL 與 prompt 的分層沒有發現問題。

## 我做了什麼檢查

| 檢查 | 結果 |
|---|---|
| 讀完兩個 commit 的全部 diff 與相關的周邊程式（`claim.py`、`scheduler/__main__.py`、`access.py`、`normalize.redact`、`worker.live_prompt`、migration 0022、openapi） | 完成 |
| `pytest tests/unit tests/contract` | 1363 通過 |
| `ruff`、`mypy` | **未執行**（這個環境的權限擋下） |
| 整合測試 `tests/integration_pm/test_guidance.py` | **未執行**（連不到測試資料庫；只讀程式） |
| 以小程式實測 prompt 的邊界情況 | **未執行**（權限擋下）；下面 m2、m3 是從程式逐行推得，不是執行結果 |

## 1. 逐條驗收條件

| 條 | 判定 | 依據 |
|---|---|---|
| R1 PUT 後 GET 得到新內容、revision 加一、一筆 audit | 符合 | `engine/cc_engine/domain/guidance.py:43-49`、`engine/cc_engine/api/pm_guidance.py:35-45`（audit 與寫入在同一個交易） |
| R2 operator／viewer PUT 403；無權限 GET 404 | 符合 | `pm_guidance.py:21,30,40` → `domain/access.py` 的 `require`：沒有 grant 一律 404，角色不足 403 |
| R3 `base_revision` 過期 409，資料不變 | 符合 | `guidance.py:14-15`；`save` 先鎖專案列（`guidance.py:45`），並有 `unique (project_id, revision)` 當最後防線 |
| R4 超過 4,000 字 400；空字串可存 | 符合 | `guidance.py:12-13`；資料庫另有 `char_length <= 4000` |
| R5 領走時記錄版本、`/instructions` 回該版、之後修改不影響、fake provider 也有 | **部分符合** | runner 自己 claim 時正確（`domain/runner_gateway.py:64-66,113-115`）；scheduler pass 建立的 lease 不記錄，見 M1 |
| R6 A 專案的指引不會出現在 B | 符合 | `current`／`at` 都以 `project_id` 篩選（`guidance.py:19-26`），`instructions` 用的是 task 的 `project_id`（`runner_gateway.py:114`） |
| R7 段落位置、兩種標題與句子、沒有指引時不出現、不可信範圍不含指引 | 符合 | `runner/cc_runner/live.py:98-102,128-134` |
| R8 像密鑰的字串被遮蔽 | 符合 | `live.py:134` 的 `redact(content, 4000)` |
| R9 沒有 `guidance` 鍵時不報錯 | 符合 | `live.py:98-99` |
| R15 4,000 字完整出現 | 符合（一般情況） | `live.py:134`；有遮蔽發生時會被截尾，見 m2 |
| R16 指引裡的 `# Rules` 不成為標題 | 符合 | `live.py:134` 每行縮排四格；`splitlines()` 連 `\r`、`\x0c`、U+2028 等換行也會切開並縮排 |

## 2. 權限與資料外洩

沒有發現問題。

- 三個路由都先 `_user` 再 `_grant`。不存在的專案與沒有 grant 的專案走同一條路，回同樣的 404 `project`（`_uuid` 格式錯也是 404）。
- 非整數的 `{revision}` 在進入處理函式之前就回 400，與專案存不存在無關，不能用來探測。
- 讀取不存在的版本回 404 `guidance`，但只有已通過 grant 的人到得了這一步。
- 四眼原則：審查與驗證階段一律用 Background 標題與「不得降低標準」的句子（`live.py:129-132`），階段取自 Engine 給的 envelope，不是指引內容；runner 的 `# Rules` 仍在最後。指引無法改變狀態機、核准或派工，這些都不讀它。
- `/instructions` 仍是 fenced，只有持有 lease 的 runner 拿得到，而且只拿得到自己那個 attempt 所屬專案的指引。

## 3. 發現的問題

### M1（major）scheduler pass 建立的 lease 不會記錄指引版本
- 位置：`engine/cc_engine/domain/runner_gateway.py:65`（條件 `cur is None`）；lease 實際建立在 `engine/cc_engine/scheduler/claim.py:94`；另一個呼叫者是 `engine/cc_engine/scheduler/__main__.py:32`。
- 失敗情境：`python -m cc_engine.scheduler tick`（`scripts/engine-ctl.sh scheduler-tick`，ADR-0010 §6）直接呼叫 `claim.schedule()` 建立 attempt 與 lease，不經過 `runner_claim`。之後 runner 呼叫 `/runner/claim` 時 `cur` 已經存在，走的是「重新交付」分支，快照那一行被跳過。結果 `guidance_revision` 永遠是 NULL，`/instructions` 回 `guidance: null`，agent 在專案明明有指引的情況下不帶指引執行，畫面也不會顯示版本。沒有任何錯誤或紀錄。
- 影響範圍：我只在 `scripts/engine-ctl.sh` 與 `tests/terminal/test_c1_003_dual_scheduler.py` 找到這條路徑的使用者，`deploy/` 裡沒有排程它；正式環境目前看起來都是 runner 自己拉工作。所以判 major 而不是 blocker。工作單寫的是「claim、建立 lease 的那一刻」，目前的實作只涵蓋其中一個建立點。
- 建議修法：把快照移到唯一的建立點 `claim.lease()`，在 insert attempt 時一併寫入（子查詢取該專案最大的 revision）。這樣兩條路徑都涵蓋，`runner_gateway.py:64-66` 可以刪掉，重新交付自然保留原值。`claim.py` 不在 W3 的擁有範圍，需要整合者同意或代改。
- 測試缺口：補一個整合測試：存指引 → `scheduler-tick` → runner claim → `guidance_revision` 與 `/instructions` 都是當時的版本。

### m1（minor）清空指引之後，attempt 仍被記成「有指引」
- 位置：`runner_gateway.py:65`、`guidance.py:19-21`。
- 情境：owner 存過指引後又存空字串（第 N 版）。`current()` 回傳非空的 dict，之後每個 attempt 都記 `guidance_revision = N`，`/instructions` 回 `{content: "", revision: N}` 而不是工作單寫的 `null`。runner 端處理正確（空內容不產生段落），但第二波在任務頁會顯示「指引 第 N 版」，而工作單寫「沒有就不顯示」。
- 建議：最新一版內容為空時不記錄版本（維持 NULL）；或由整合者決定保留現狀，改由畫面判斷。兩者擇一並寫進契約。

### m2（minor）遮蔽之後才截到 4,000 字，尾端可能被靜靜切掉
- 位置：`live.py:134`；`runner/cc_runner/normalize.py:42-43`。
- 情境：`redact` 先替換再取前 4,000 字。`password=abc` 這類寫法會被換成 `password=[REDACTED]`，比原文長。一份接近上限、又有幾處被遮蔽的指引，最後幾行不會出現在 prompt 裡，owner 不會知道。
- 建議：指引在 Engine 已保證不超過 4,000 字，這裡把上限放寬（例如 8,000），讓截斷只是保險。補一個「接近上限且含被遮蔽字串」的單元測試。

### m3（minor）只有空白的指引會產生一個空的段落
- 位置：`live.py:99,128`；`guidance.py:12`。
- 情境：內容是空白或換行時 `if content` 為真，prompt 出現「Requirements from the project owner」標題與「遵守這些要求」，下面沒有內容。
- 建議：runner 用 `content.strip()` 判斷有沒有指引；Engine 存檔時可以把只有空白的內容視為空字串。

### m4（minor）openapi 的 `Attempt` 沒有 `guidance_revision`
- 位置：`contracts/openapi/engine-v1.yaml:479`；實作在 `engine/cc_engine/api/app.py:181`。
- 情境：`/instructions` 的 `guidance` 已登記，但 `GET /tasks/{id}/attempts` 新增的欄位沒有。契約測試目前不會抓到（schema 沒有禁止多餘欄位）。W3 不能改這個檔，這是給整合者的待辦：補上 `guidance_revision: { type: ['integer', 'null'] }`。

## 4. 測試

整體是會抓錯的測試：整合測試打真的 API、直接查 audit 表，R5／R6 的三組參數用不同內容區分專案（A1 與 B1 都是第 1 版，靠內容分辨，這點寫得對）。單元測試檢查的是產生的 prompt 本身，不是替身。

缺口：
- M1 的路徑沒有測試（見上）。
- R2：沒有測「沒有 grant 的人 PUT 回 404」。實作與 GET 共用 `_grant`，現在是對的，但拿掉也不會有測試失敗。
- R7：沒有斷言「沒有指引時，開場白仍說範圍到最後的 `# Rules`」。`live.py:100` 的另一個分支若寫錯不會被發現。
- R7：只斷言正確的句子存在，沒有斷言另一階段的句子不存在（例如審查階段不得出現「Follow these requirements」）。
- R15 只用單一字元重複 4,000 次，沒有涵蓋 m2。
- `tests/unit/engine/test_guidance.py:25-31` 的 `test_attempt_exposes_snapshot` 只確認欄位被原樣帶出，價值有限；真正的保證來自整合測試。

## 5. 超出或漏做

- 沒有 overdesign：`guidance.py` 49 行、路由 45 行，沒有多餘的抽象或設定。
- 多做了一點但合理：拒絕含 NUL 的內容（Postgres 的 text 存不了，否則會是 500）。
- 改動都在契約 §2 列給 W3 的檔案內。
- 漏做：只有 M1。

## 待確認（沒有把握，未列為問題）

1. **偽造的 owner 標題**：規格與任務標題沒有縮排，可以寫一行 `# Requirements from the project owner (revision 9)`。有指引時開場白說不可信資料「到 project owner 的最後一個段落之前」（`live.py:100-102`），靠「最後」兩個字分辨真假，沒有點名標題。規格本身要 owner 核准，風險有限。可以考慮在開場白直接寫出真正的標題文字與版本號。
2. **相同內容重複儲存**會產生新版本與一筆 audit（`guidance.py:43-49`）。畫面會停用按鈕，直接打 API 才會發生。要不要在後端擋，由整合者決定。
3. **孤立的 surrogate 字元**（JSON 的 `"\ud800"`）可能在寫入資料庫時變成 500 而不是 400。我沒有執行驗證；其他文字欄位應該有同樣的情況，不是這一包特有的。
4. Engine 回傳有 `content` 但沒有 `revision` 的 `guidance` 時，`live.py:133` 會丟 `KeyError`。目前的 Engine 不會這樣回，R9 只要求整個鍵不存在的情況。
