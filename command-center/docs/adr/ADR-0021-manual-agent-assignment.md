# ADR-0021：人工指定 agent（F2）

狀態：Accepted（owner 2026-12-17：「照建議，核准」；待決事項依本文建議定案｜原提案：owner 2026-12-17）｜日期：2026-12-17｜階段：第二階段

相關：ADR-0011 §5（`assign`、`pinned_agent`）、ADR-0020（`/cc` 指令）、SPEC §3.3、§5。

## 1. 背景

Engine 已有 `assign` 指令：派工前（`DRAFT`／`WAIT_APPROVAL`／`HOLD`／`READY`）把任務釘給一個 agent，scheduler 只讓該 agent 領
（`claim.py`），釘的 agent 不存在或能力不符時排程原因顯示 `pinned_agent_unavailable`。缺的是：畫面、取消指定、派工前的資格檢查。

## 2. 決定

### 2.1 指定規則（server 端）
- `assign` 的 `agent_id` 可為 `null`＝取消指定，回到自動派工。
- 指定時檢查，不符回 422 並說明原因：agent 可接這個專案（`agent_projects`）、具備該任務的 capability、狀態不是 `disabled`／`draining`。
- 指定只影響**開發階段**。審查與驗證仍自動派工，且必須是不同身分（SPEC：開發者不得審自己的產出）；不提供指定審查者。
- 重試沿用指定；`replan` 產生的新任務不繼承。
- 權限：該專案 operator 或 owner。每次指定／取消寫 audit 與 `task.assigned` 事件（現有）。

### 2.2 指定的 agent 不在線
- 不自動改派。任務留在 `READY`，排程原因顯示「指定的 agent 無法接手」，超過 15 分鐘（`CC_PIN_WAIT_S`）開一筆 attention，
  人可以改指定或取消指定。

### 2.3 API 與畫面
- `GET /tasks/{id}/eligible-agents`：回傳這個任務現在可指定的 agent（帳號、狀態、目前是否忙碌）。
- 任務頁「操作」區：下拉選單「自動派工／<agent>」，已派工後唯讀並說明原因。任務資訊列顯示「指定：claude-ai01」。
- 卡片：`/cc assign claude-ai01`（unix 帳號；同帳號多個 agent 時要求用短 ID）、`/cc assign auto`。

## 3. 驗收（A7-*，開發回歸）

| 案例 | 內容 |
|---|---|
| A7-001 | operator 在任務頁指定 → 只有該 agent 領到；另一個同能力 agent 閒置也不領；審查由不同身分完成 |
| A7-002 | 能力不符／不可接此專案／停用或排空 → 422 與原因；已派工 → 409；viewer → 403 |
| A7-003 | 取消指定回到自動派工；指定的 agent 離線超過門檻 → attention，不自動改派 |
| A7-004 | `/cc assign` 與 API 同規則 |

凍結案例影響：無（`assign` 既有行為不變，只新增拒絕條件與 `null`）。

## 4. 待 owner 決定（2026-12-17 已依建議定案）
1. 是否也要能指定審查者（建議：不要，維持獨立性）。
2. 指定的 agent 不在線時，等多久提醒（建議 15 分鐘）。
