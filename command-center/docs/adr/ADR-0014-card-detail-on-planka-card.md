# ADR-0014：Planka 卡片上的任務詳情（SPEC §3.2，第一版雛型）

狀態：Proposed（owner 2026-12-14：規格有寫的照規格做最小版本，規格沒寫的放第二階段）｜Stage：S3

## 背景
SPEC §3.2 的「卡片 detail」要卡片看得到 commit、審查與測試結果、核准與錯誤，並有重試、取消。到 S3 為止，受管卡片只會在
清單間移動，資訊和按鈕都只在 Command Center 任務頁。

## 決定（第一版）
- 不修改 Planka 原始碼（ADR-0001）。
- 卡片描述：第一行維持 `cc-task:<task_id>` 標記，下面加 Command Center 任務頁連結（`CC_PUBLIC_URL`）。詳細資料、重試、取消按鈕都在該頁。
  先前建立、沒有連結的卡片在下一次投影時補上一次。
- 階段結果留言（Engine 的 service user，由 outbox 的 `task.transitioned` 觸發）：開發完成 + candidate、審查通過/要求修改 + findings、
  驗證通過/失敗 + findings、已合併 + merged SHA + smoke、需要處理 + 原因、已取消 + 誰。其他狀態變化不留言。
- 每則留言 ≤ 2,000 字、findings 最多 5 條；結尾 `cc-event:<event_id>`，送出前檢查卡片留言，outbox 重送不重複。
- Planka 拒絕（4xx）的留言記 log 後略過，不卡住投影；Planka 不可用時整批保留重試。

## 不在第一版（規格沒寫，第二階段再談）
- agent 在卡片上提問、用留言回答或下指令（`/cc ...`）、Planka 與 Engine 帳號對應。等待回答時沿用 NEEDS_ATTENTION（owner 已選）。

## 驗證
- 單元：`tests/unit/engine/test_card_notes.py`。
- E2E：P3-004 檢查 A 卡片的連結與依序的四則階段留言（作者是 service user、內容對得上 candidate 與 merged SHA、不重複、不含 log）。
