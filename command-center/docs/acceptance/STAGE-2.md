# STAGE-2 驗收報告：Fleet & recovery（F2）

狀態：**BLOCKED**（不是 GO；沒有任何 FAIL）｜日期：2026-12-12｜分支 `cc/s2-engine`（基於 `cc/s2-tests`）｜Reviewer：**無**（缺獨立審查）

> S1 gate 仍是 BLOCKED（STAGE-1.md）。依 SPEC §8，S2 可以先寫測試和實作，但在前一個 gate 通過前，不能宣告 S2 驗收。本報告只記錄證據，**不標 Done、不宣告 GO**。

## 1. 範圍
SPEC §8 S2（F2-001..F2-013）：fleet 排程（優先序 aging、專案並行上限、指定 agent、等待原因）、drain/enable/quarantine、取消與停止確認、lease 遺失後的 recovery、no_progress/deadline watchdog、重試策略（backoff、Retry-After、budget、auth 隔離）、網路分割、控制面重啟、帳號隔離（F2-012）。
測試縫（injected clock、partition proxy、engine-ctl 故障注入）見 ADR-0011。

## 2. 候選版本與證據
- RED：`1b3a2327`（tests + fixtures）→ GREEN candidate **`68f9a2caa8ee4b965ce356ea28389ed09c5935c0`**
- Gate：`artifacts/command-center/S2/68f9a2ca…/gate-20261212T034229Z.json` → **BLOCKED**（failed_case_ids 為空、evidence_errors 為空）

| Run | Stage / suite | 結果 | evidence_errors |
|---|---|---|---|
| `ca79987d-49e6-4535-b708-1e11fd770922` | S2 e2e | F2-001/002/004..011 全 PASS；B0-001/002/003、C1-001/002/004/005/008 回歸 PASS | 0 |
| `17426dca-fc7c-43f2-a063-83d9c3647d81` | S2 terminal | F2-003、F2-013 PASS；F2-012 BLOCKED；B0-003/005、C1-003/006/007 PASS；B0-004 BLOCKED | 0 |
| `e5f5946e-f40b-4ea7-8cb1-51a47e75f3b1` | S2 contract | B0-006 PASS | 0 |
| `4b7d9033-4d5c-4e1c-a727-e05fadec047d` | S2 negative-control | B0-003 FAIL（**預期**：mock UI 必須被抓到） | 0 |
| `e2e981f1-3734-450b-9654-3a79e92834e8` | S0 e2e（ccs0 回歸） | B0-001/002/003 全 PASS | 0 |
| `e13da775-6d98-4fd3-8bdf-9738092095ec` | S0 terminal | B0-003/005 PASS；B0-004 BLOCKED | 0 |
| `f241ce93-7eb5-4984-b29c-bd6d733d8011` | S0 contract | B0-006 PASS | 0 |

RED 證據（candidate `1b3a2327`，`STAGE=S2`）：
- e2e `668b7f09-9322-4390-9811-1d9123c2df5b`：F2-001/002/004..011 全 FAIL（原因都是功能不存在：`/agents` 404、`clock`/`grant --role fleet_admin` 不存在、`deadlines` 欄位被拒、`engine-ctl planka-pause` 不存在等），B0/C1 回歸全 PASS。
- terminal `76681bf2-ad6e-4ac6-975c-09e60b7bcc3f`：F2-003、F2-013 FAIL；F2-012 BLOCKED。

保留的無效 run（不刪）：
- `f5a0aa6a-…`、`add059da-…`、`5b56931f-…`、`b8f1dda5-…`（candidate `19f6d477`）：案例結果和上表相同。但 terminal run 中 F2-012 缺 `assertion_result`，gate 因此不採計整個 terminal run，判定為 NO-GO（見 §4 第 4 點）。
- `dev-partial/…`：探索性部分 run，不是證據。

其他檢查（candidate `68f9a2ca`）：`make test-unit` 582 passed（cc_evidence coverage 97.55%）；`make lint`（ruff、mypy 47 個檔、tsc）全過；unit + contract 共 679 passed；web build 成功。

## 3. Gate 判定
| Check | 狀態 |
|---|---|
| F2-001 … F2-011、F2-013 | pass |
| F2-012 | blocked（D-03/D-06 未決，8 個 agent 帳號與 runner unit 不存在；不以呼叫者帳號模擬） |
| B0-001/002/003/005/006、C1-001 … C1-008 | pass（回歸） |
| B0-004 | blocked（D-01..D-06 未決） |
| evidence | pass |
| review | blocked：沒有獨立審查紀錄 |
| approvals | blocked：contracts_freeze、independent_verifier、license、security_plan |

## 4. GREEN 階段發現並修正的缺陷
1. **被隔離的 runner 身分無法收尾（F2-013）**：quarantined agent 的認證一律回 401。被切斷網路的 worker 恢復連線後，收不到 lease 已失效的通知，也送不出 recovery-report，attempt 永遠停在 recovery_pending。修正：isolated 身分只能存取自己 attempt 的 fenced 收尾端點；claim 仍拒絕。runner 對自己的 attempt 收到 401/403/404/409 時一律停止 provider（新增 unit test）。
2. **injected clock 重設留下未來時間戳（C1-003 回歸）**：時鐘快轉時寫入的 `heartbeat_at` 在 reset 後落在未來，殘留的 agent 被當成一直在線，全域 scheduler tick 因此把舊的 READY 任務派給它們。修正：`clock reset` 把心跳夾到現在、lease 到期時間夾到「現在 + lease_s」。在正式 run 開始前的乾淨 image 上，已對隔離 stack 執行一次 `clock reset`，清除舊 image 留下的時間戳。
3. **F2-013 測試前置條件（測試修正，未放寬斷言）**：operator 沒有 `fleet_admin`，`enable` 會先因權限 403 被拒，測不到 409 `unconfirmed_stop`。已先授權，讓拒絕只可能來自未確認的停止。
4. **F2-012 BLOCKED 時沒有斷言證據**：evidence verifier 因此拒收整個 terminal run。修正：和 B0-004 一樣，先記錄前置條件（結果為 false）再回報 BLOCKED。案例仍是 BLOCKED。
5. 重試表補 `lease_lost`：舊 worker 確認停止後才重排（SPEC §5.2）。

以上修訂都記錄在 ADR-0011 §15。

## 5. 需要 owner 決定或核准
1. **Q-S2-01**：runner 暫時以執行腳本的使用者身分跑，用 fake provider；8 個帳號各自的 unit 被 D-03/D-06 擋住。`runner-ctl exec-as` 明確拒絕，不用呼叫者帳號模擬。
2. **Q-S2-02 contracts_freeze**：OpenAPI 1.0.0-draft.4 新增 `/attentions`、`/attentions/{id}/ack`、`/attempts/{id}/recovery-report`；heartbeat/events 回應帶 `control`；Task 新增 `wait_reason`/`not_before`/`pinned_agent`/`deadlines`；Finish 新增 `tree_clear`。另外新增 migration 0003。
3. **Q-S2-03**：停止確認用 process group + `/proc` 檢查，不用 cgroup（需要 systemd unit，被 D-03/D-06 擋住）。provider 若用 `setsid` 逃出 process group，目前偵測不到。
4. **測試縫只在隔離 stack 啟用**：`CC_TEST_CLOCK=1` 只出現在 `deploy/s1/compose.yml`；Engine 沒有啟用時，`clock` 指令回 exit 3。security_plan 需要確認正式部署不會帶這個變數。
5. **fleet_admin 是全域角色**，由 `engine-admin grant --role fleet_admin` 授予（不綁專案），需要 security_plan 核准。
6. **獨立審查**：所有程式碼都由 claude-ai01 撰寫，需要 codex-* 做跨 provider 審查（D-05），範圍 `7dd888ed..68f9a2ca`。

## 6. 已知限制（未宣稱完成）
- F2-012 未執行（BLOCKED）：沒有 8 個 Unix 帳號、各帳號 workspace/branch 隔離，也沒有 root/docker socket 檢查證據。
- 停止確認只涵蓋 process group，不涵蓋 cgroup（見 Q-S2-03）。
- 重試時沒有 workspace/Git 副作用檢查：只有 fake provider profile；真 provider 的 `unknown_side_effect` 一律 fail-closed 到 NEEDS_ATTENTION。
- `wait_reason` 由背景每 2 秒重算一次，並在 runner claim 落空時即時重算；UI 最多延遲一個輪詢週期。
- 控制面重啟（F2-011）只在單一 Engine 實例上驗證，沒有多實例 HA。

## 7. 下一步
需要 owner 處理：S1 的 §5 各項與本報告 §5、D-01..D-06（特別是 D-03/D-06，F2-012 需要），並指定獨立 reviewer。核准後在同一個 candidate 上重跑 gate。S1 gate 通過前，S2 不會是 GO。
