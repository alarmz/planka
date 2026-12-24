# ADR-0028 專案管理的顯示與操作（PM 系列）

狀態：Accepted（owner 2026-12-24，以開工指示核准）｜關聯：ADR-0007（契約凍結）、ADR-0012（總覽）、ADR-0020（提問）、ADR-0027（live provider）｜工作單：`docs/dev/tickets/pm/`

## Owner 的決定（逐字）

2026-12-23，看過與 Linear 的比較後：
> 請幫我根據目前的專案詳細規劃實做細節撰寫ticket 讓每個工作都能夠被測試被驗收 使用者界面要漂亮要符合UX 要府何人類使用 撰寫好之後在幫我review 但是不要overdesign 專注於專案管理 和好用

2026-12-24，工作單合併（PR #12）之後：
> 根據tickets 裡面要做的功能開工 最好能夠利用wroktree 平行開工使用 … 盡量使用本系統上面使用者的claude and codex 帳號

工作單裡列給 owner 的四個設計決定，owner 沒有另外指示，**依工作單的建議採用**（整合者的判斷；任何一項 owner 都可以事後要求改，見「可逆性」）：

| 決定 | 採用 |
|---|---|
| 看板 | 唯讀，不能拖曳改狀態 |
| 專案健康度 | 系統依規則算出；owner 只能寫備註 |
| Agent 指引 | 不需第二人核准；開發 agent 當要求，審查與驗證 agent 只當背景資訊 |
| 規格草稿 | 最新一版的草稿會出現在 owner 的收件匣（系統沒有「送出核准」動作） |

## 1. 範圍
九張工作單 PM-1…PM-9：跨專案任務查詢、任務頁（清單／看板）、儲存的 view、收件匣、Insights、專案健康度與 milestone、指令選單與預覽、專案的 agent 指引。
不改任務狀態機、核准、四眼原則、派工。唯一影響 agent 行為的是 §10。

## 2. 階段（一個來源）
`engine/cc_engine/domain/stages.py` 與 `web/src/stages.ts`：18 種狀態的流程順序、六個階段（規劃、待開始、開發、審查與驗證、等待合併、完成）、異常（需處理、失敗）、不顯示（取消中、已取消）。
任務排序（PM-1）、看板欄（PM-3）、各階段時間（PM-6）都用它。單元測試保證每個狀態恰好有一個位置。

## 3. 畫面的共同做法
- 畫面狀態放在網址的 query string（`web/src/route.ts`：`useSearch`、`mergeSearch`、`navigate`）。路由仍只看 pathname。
- 專案自己的頁面共用一排頁籤（依賴圖｜規格｜里程碑｜Agent 指引｜Repository），由 `Crumb` 的 `tab` 參數顯示。專案清單列上既有的連結**保留不動**（既有的畫面回歸依賴它們）。
- 不新增任何套件。web 的純函式用 Playwright 測試執行器跑（`tests/web-unit/`，不開瀏覽器）。

## 4. API 的形狀
所有新路徑一次登記在 `contracts/openapi/engine-v1.yaml`（向後相容新增），本文與 `docs/dev/PM-CONTRACT.md` §3 定義內容。
每個工作單一個路由模組 `engine/cc_engine/api/pm_*.py`，由 `api/pm.py` 掛進 app。

## 5. 儲存的 view（PM-4）
`engine.saved_views`（migration 0019）。兩種：我的（跨專案、只有本人看得到）、專案共用（綁一個專案、該專案 owner 管理、有專案權限的人看得到）。
view 只存任務頁的 query string，不存資料；權限永遠在查詢時判斷。

## 6. 收件匣（PM-5）
項目由現有資料算出，不另存；`engine.inbox_reads`（migration 0020）只記每個人的已讀時間。未讀＝沒讀過，或讀的時間早於這件事（重新）開始的時間。
每一類只給真的能處理的人；四眼原則的排除（作者、建立者）在這裡也適用。

## 7. Insights（PM-6）
即時計算，不建彙總表。時間取資料列上的牆上時間（`outbox.created_at`、`approvals`、`attempts`、`task_questions`）；測試以 fixture 寫入指定時間。
一次通過＝完成時 `succeeded` 的 dev attempt 恰好一次，且沒有負面 verdict。

## 8. 健康度與 milestone（PM-7）
`engine.milestones`、`tasks.milestone_id`、`projects.status_note*`（migration 0021）。
milestone 是規劃標籤：不在核准摘要內，改它不遞增 `tasks.version`、不動 `updated_at`、不需要重新核准。
健康度的門檻（24／48／72 小時、3 天、80%）是程式裡的常數。

## 9. 指令選單與預覽（PM-8）
只做「前往」，不做會改資料的指令。對話框用原生 `<dialog>`。

## 10. 專案的 agent 指引（PM-9）
`engine.project_guidance`（每次修改一筆新 revision）、`attempts.guidance_revision`（migration 0022）。
- runner 領走 attempt 的那一刻記下當時的 revision；`/instructions` 回傳那一版。
- prompt 三層，權威由低到高：任務資料（不可信）→ owner 的指引 → runner 的 `# Rules`（最後、永遠優先）。
- 開發階段標題為 Requirements（要遵守）；審查與驗證階段標題為 Background（背景資訊，不得降低檢查標準）。
- 內容縮排放入、用 `redact(text, 4000)`。

**取捨**：單一 owner 不需第二人同意就能影響 agent 的做法。緩解：指引不能推翻 Rules；審查與驗證只當背景；每次修改留 revision 與 audit；每個 attempt 記錄用到的版本。

## 可逆性
全部是新增：四個 migration 都有 downgrade；新路徑與新頁面拿掉不影響既有功能。四個設計決定各自只影響一張工作單。

## 測試
各工作單的驗收條件（`PM<n>-R<k>`）逐條有自動測試；延伸案例，不進凍結 catalog。合併前跑既有的單元、契約、整合與畫面回歸。
