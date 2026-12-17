# FC：人工指定與排程的審查修正（帳號 codex-alarmchang）

## 使用者原話（2026-12-17）
> 好，開始開發 F1＋F2 請多加利用 claude-ai01 claude-ai02 codex-alarmcahng codex-ai01 codex-ai02 claude-mis codex-mis claude-alarmchang 這八個帳號平行開發 先用codex 系列的

Claude 系列帳號已完成獨立審查（`docs/dev/reviews/R1–R4.result.md`）。這張工作單是把審查發現交回開發者修正。

## 規則
- 照 `docs/dev/F1F2-CONTRACT.md` §7（TDD：每一項先寫出會失敗的測試、存 `.cc-dev/RED.txt`，修到通過存 `.cc-dev/GREEN.txt`；不 commit；回報寫 `.cc-dev/REPORT.md`）。`.cc-dev/` 內上一輪的檔案請直接覆蓋。
- 每一項先讀審查原文與程式，**確認問題真的存在**再修；若你判斷審查有誤，不要改，在回報寫出理由與證據。
- 只改下面列的檔案。需要動別的檔案時寫在回報。不得刪測試、弱化 assert、skip、xfail（整合測試裡把錯誤行為寫成預期的地方，依本單指示更正）。
- 以下各項的修法是整合者的「建議」；與 ADR-0020／0021 或使用者原話衝突時以後者為準並回報。

## 可改的檔案
`engine/cc_engine/domain/fleet.py`（指定與 pin_wait 相關函式；不要動 `after_failure`、`condition_active` 的 question 分支）、`domain/service.py`（`_assign`）、`scheduler/claim.py`、`engine/cc_engine/workers.py`、
新 migration `0017_pin_wait_since.py`、`tests/unit/engine/test_assign_rules.py`、新增 `tests/unit/engine/test_workers_sweep.py`、`tests/integration_f1f2/test_assign.py`、`docs/dev/F1F2-CONTRACT.md`（只補一段說明，見第 6 項）

## 要修的項目
1. **R3-B1 第 2 點**：`workers.sweep()` 的每一段各自隔離例外（某一段丟例外，後面幾段照常執行，並各自記 log）；補單元測試。
   （第 1 點 `raise_attention` 的 `kind` 參數整合者已修。）
2. **R3-M1**：指定的 agent 只是「正在忙」（在線、健康、有進行中的 lease）不算「無法接手」：`wait_reason` 維持既有的 `no_idle_agent`，不計入 pin_wait、不開 attention。
   只有離線／心跳過期／disabled／draining／quarantined／auth_required／不在專案／能力不符才算。ADR-0021 §2.2 與 A7-003 的用語是「不在線」。
   凍結案例 `tests/e2e/s2/F2-002.spec.ts` 預期「沒有 ACL 的指定 agent → `pinned_agent_unavailable`」，必須仍然成立（不要改那個檔）。
3. **R3-M2**：agent 不在任務的專案內時，`assign` 一律只回「找不到指定的 agent。」（與不存在無法區分），不再檢查或回報能力與狀態。
   整合測試 `test_assign.py` 裡把洩漏行為寫成預期的 `combined` 案例依此更正。
4. **R3-m2**：等待起點改存任務欄位 `engine.tasks.pin_wait_since timestamptz`（migration 0017，含 downgrade；down_revision 接 0015，FA 若新增 0016 由整合者調整順序），不再用 audit 表查詢計時；audit 仍可記錄開始／清除供人查。
5. **R3-m3**：只有確實等待過（`pin_wait_since` 不為空或有未 resolved 的 pin_wait attention）才寫 `task.pin_wait_cleared` audit。
6. **R3-m1**：在契約 §2.3 補一段：建立任務時的 `pinned_agent` 不做資格檢查，是為了相容凍結案例 F2-002 而刻意保留。
