# FIX-E5B｜P2-VA #13–15

只修改 `engine/cc_engine/domain/imports.py` 與 `tests/unit/engine/test_imports.py`，未 commit。依票排除 #12。已讀 P2-VA、P2-CONTRACT、ADR-0024、PHASE2-SUMMARY。此工作樹根目錄缺 AGENTS.md，FIX-E5B 未另列「整合者補充」段落，依票內範圍與禁改清單執行。ADR 無疑問。

## 驗收與 TDD

| 項目 | 單元測試 | 結果 |
|---|---|---|
| #13 | test_public_assessment_rebuilds_all_details、test_incomplete_error_is_safe_in_assessment_and_steps | 通過。六項 detail、整份 error 和步驟 reason 均不帶出任意文字。完整評估清除 error，未完成只認固定原因或嚴格格式的 HTTP 狀態碼，未知原因顯示「無法評估」。舊的 project 找不到訊息移除編號。 |
| #14 | test_full_fifth_page_is_a_lower_bound | 通過。500、501 筆都只請求第 1–5 頁。第五頁滿時無法確認下一頁，評估與重讀都顯示「至少 500 個未合併的 MR」。舊資料達 500 筆也保守標下限。 |
| #15 | test_open_merge_requests_are_the_real_total | 通過。101、250、300、499 筆比對完整精確文案。 |

RED.txt 保留 #13、#14 修正前失敗與 #15 暫時強制標下限的四個失敗，已撤回暫時改動。GREEN.txt 保留驗證輸出。匯入單元測試 98 項通過。曾有一次既有 fleet_admin 測試因隨機專案 UUID 包含 900 而誤判看板 ID 外洩，未改該斷言，原樣重跑通過。Ruff 通過，mypy 130 個來源檔通過，git diff --check 通過。

## 接口與整合

GET /api/v1/imports/{import_id}、POST /api/v1/imports/{import_id}/assess 仍只需路徑 UUID，無請求本文。完整檢視沿用 assessment（可為 null，含 complete、checked_at、error、first_task_suggestion、items），每項沿用 name、status、detail、value、consequence。steps 第 2 步沿用 reason。無新增端點、欄位或 migration。

整合測試未執行，請整合者在測試 stack 執行。無須其他包改接口。

## 全套驗證限制

指定 pytest 原命令遇到兩個 AD 事件串流失敗並在 31% 停滯，已中止。沙箱內本機 socketpair.send 回 EPERM，兩次申請在沙箱外執行 pytest 均遭自動審批拒絕，只回覆 approval request failed。重跑使用相同參數與 pytest.main，在程序內以 asyncio.DefaultEventLoopPolicy 每 50 ms 排程一次空回呼，讓事件迴圈定期醒來。未改測試、斷言或時限，未跳過案例。結果 1855 通過、3 警告、2 個 setup 錯誤。tests/unit/test_netproxy.py 的 test_forwards_when_healthy 與 test_partition_breaks_open_connections_and_refuses_new_ones_then_heals 無法建立 AF_INET socket（PermissionError EPERM）。請整合者在允許本機 socket 的環境重跑契約 §1 原命令確認全綠。測試產生的 14 份 fake provider 文件收在 .cc-dev/pytest-work。
