# PM-7：專案健康度與 milestone

## 目的
總覽一眼看出**哪個專案有問題**，以及專案**做到哪個里程碑**。

## 設計決定
- 健康度由**系統依規則算出**，不是人手填。理由：這套系統的工作由 AI 執行，狀況每分鐘在變；人填的狀態會過時。owner 可以寫一句**備註**說明狀況，但不能覆蓋算出來的結果。
- milestone 是規劃用的標籤：有名稱與目標日期，任務可以屬於一個 milestone。它**不屬於已核准的內容**，改 milestone 不會讓任務的核准失效，也不影響派工。

## 健康度規則（由上往下，符合就停）
| 結果 | 條件 |
|---|---|
| 沒有活動 | 沒有已核准且未取消的任務 |
| 落後（Off track） | 有任務是「需處理」或「失敗」；或有 milestone 已過目標日期且未完成 |
| 有風險（At risk） | 有未回答的提問超過 24 小時；或有任務的核准／合併核准等了超過 48 小時；或有任務「受阻」或「暫停」超過 72 小時；或有 milestone 在 3 天內到期且完成度低於 80% |
| 正常（On track） | 其餘（有已核准的任務，且不符合以上條件） |

起算時間（都用資料列上的牆上時間）：提問用 `asked_at`；核准用尚未決定的核准紀錄的 `created_at`（合併核准同 PM-5，看 `decision = 'pending'`，不看任務狀態）；「受阻」「暫停」用該任務**最後一筆 `task.transitioned` 事件**的時間（不用 `updated_at`，它會被其他更新動到）。

API 同時回傳**原因清單**（例如「2 個任務需處理」「里程碑 v1 已逾期 3 天」），畫面上要看得到，人才知道要做什麼。

## 資料與 API
- 新表 `engine.milestones`：`id`、`project_id`、`name`（1–80 字，同專案內不重複）、`target_date`（可空）、`position`、`created_at`。
- `engine.tasks` 加 `milestone_id`（可空，外鍵；milestone 刪除時設為空）。
- `engine.projects` 加 `status_note`（文字，≤ 500 字）、`status_note_by`、`status_note_at`。
- `GET /projects/{id}/milestones` → 每個含 `done`、`total`（已核准且未取消的任務，與現有進度算法一致）、`overdue`。
- `POST /projects/{id}/milestones`、`PATCH /milestones/{id}`、`DELETE /milestones/{id}`：owner 或 operator。
- `PUT /tasks/{id}/milestone`（`{ milestone_id | null }`）：owner 或 operator；任何狀態都可以改；必須是同一個專案的 milestone。**不遞增 `tasks.version`**（否則畫面上其他指令會遇到版本衝突）、**不改變核准摘要**（已確認摘要不含 milestone）、不動 `updated_at`。
- `PUT /projects/{id}/status-note`：owner。
- `/dashboard` 的每個專案新增 `health`（`on_track|at_risk|off_track|inactive`）、`health_reasons`（字串陣列）、`status_note`、`next_milestone`（`{ name, target_date, done, total }` 或 `null`）。
- PM-1 的 `milestone_id` 篩選與 `group_by=milestone` 開始有資料；`Task.milestone_id` 回傳實際值。
- 所有寫入都寫 audit。

## 畫面
- **總覽的專案表**：專案名稱前加健康度標記（色點＋文字「正常／有風險／落後」）；滑鼠移上或聚焦顯示原因清單。新增一欄「下一個里程碑」：名稱、目標日期、小進度條「3/5」。專案表依健康度排序（落後在最上面，同級依最近更新）。
- **專案頁籤「里程碑」**（見 README「專案底下的導覽」；頁籤列若還沒做，由這張單做）：
  - 上方：健康度與原因清單、owner 的備註（owner 可按「編輯備註」）。
  - 里程碑清單：名稱、目標日期（逾期顯示紅字「逾期 3 天」）、進度條與「完成 3／共 5」、連到任務頁（帶該 milestone 篩選）。
  - 「新增里程碑」：名稱＋日期選擇器（原生 `<input type="date">`）。每列可改名、改日期、刪除（刪除要確認，並說明「任務不會被刪除，只會變成沒有里程碑」）。
- **任務頁**：資訊區多一列「里程碑」，owner／operator 看到下拉可直接改，其他人只看到文字。
- **任務清單頁（PM-2）**：篩選、分組、可選欄位都多一個「里程碑」。

## 驗收條件
1. 〔整〕健康度規則的每一條各一個案例（用 fixture 寫入指定時間的資料）；剛好在門檻之前與之後各驗一次；同時符合「落後」與「有風險」時回 `off_track`，`health_reasons` 兩邊的原因都列出。
2. 〔整〕沒有已核准任務的專案回 `inactive`；任務都已核准但全在「暫停」不到 72 小時回 `on_track`。
3. 〔整〕milestone 的 `done／total` 與任務狀態一致；已取消的任務不算在 `total`；父任務不重複計算。
4. 〔整〕改任務的 milestone 後，任務的 `version`、`approval_id`、核准摘要、狀態都不變；已核准的任務不需要重新核准；改之前拿到的 `version` 仍可用來送出其他指令。
5. 〔整〕把任務指到別的專案的 milestone 回 400；viewer 呼叫任何寫入 API 回 403；operator 改 `status-note` 回 403。
6. 〔整〕刪除 milestone 後，原本屬於它的任務 `milestone_id` 變成空，任務本身不受影響。
7. 〔整〕同專案內重複的 milestone 名稱回 409。
8. 〔畫〕總覽：有「需處理」任務的專案顯示「落後」並排在最上面；移上去看得到原因文字。
9. 〔畫〕里程碑頁籤：新增、改日期、刪除各走一次；逾期的顯示「逾期 N 天」。
10. 〔畫〕在任務頁改里程碑後，里程碑頁籤的進度數字跟著變。
11. 〔畫〕viewer 看得到里程碑與健康度，但沒有任何編輯按鈕。
12. 〔畫〕任務清單頁可依里程碑篩選與分組，「沒有里程碑」是一組。〔整〕`group_by=milestone` 的 `count` 加總等於 `total`。
14. 〔畫〕專案頁籤列出現在專案底下的每一頁，目前頁有標示；既有的 UI-001～003 回歸仍通過（它們若依賴總覽的專案排序或列內連結，要一併更新並在回報說明）。
13. 〔畫〕健康度標記同時有顏色與文字。

## 不做
時間軸（Gantt）檢視、milestone 之間的相依、人工覆蓋健康度、定期狀態報告與提醒、專案的開始／結束日期、可調整的門檻（24／48／72 小時先寫成常數）。
