# STAGE-1 驗收報告：Core vertical slice（C1）

狀態：**BLOCKED**（不是 GO；沒有任何 FAIL）｜日期：2026-12-11｜分支 `cc/s1-engine`（基於 `cc/s1-tests`）｜Reviewer：**無**（缺獨立審查）

## 1. 範圍
SPEC §8 S1：真 Planka → Engine → DB → runner → UI；重複事件與雙 scheduler 無重派；最小 test run 結果可查。
實作：W1 Engine（domain transition service、Alembic schema、API、idempotency、approval）、W2 scheduler（SKIP LOCKED claim、lease/epoch/fencing）、W3 runner（normalizer + 真 worker process）、W4 Planka adapter（service user API key、webhook inbox、reconcile、echo 抑制、Done 拒絕）、W5 web（React/TS：登入、專案、任務頁）、W7 evidence 匯入與查詢、W8 部署與控制腳本。

## 2. 候選版本與證據
- Base：`af9a6a67`（STAGE-1-RED）→ candidate **`16e5615b224b47c51b7eee12dde391a1bbe164ae`**
- Engine image `cc-engine:s1-local` 的 label `cc.source_sha` = candidate（run-suite 會拒絕在其他 image 上跑 S1 證據）
- Gate：`artifacts/command-center/S1/16e5615b…/gate-20261211T143154Z.json` → **BLOCKED**

| Run | Stage / suite | 結果 | evidence_errors |
|---|---|---|---|
| `4434add2-2775-4caa-80e9-63a5d569b899` | S1 e2e | B0-001/002/003、C1-001/002/004/005/008 全 PASS | 0 |
| `8a787a60-4d6e-4d78-9cae-e548d6350147` | S1 terminal | B0-003/005、C1-003/006/007 PASS；B0-004 BLOCKED | 0 |
| `ffb838c8-c181-40b9-bac6-f382e67f148f` | S1 contract | B0-006 PASS | 0 |
| `ed5840d1-8c0b-4b2d-928b-cc6390cd28c7` | S0 e2e（ccs0 回歸） | 全 PASS | 0 |
| `b08e4636-ff61-49cb-ad7f-c4d0507c35d3` | S0 terminal | B0-003/005 PASS；B0-004 BLOCKED | 0 |
| `f33a8c3e-7c6a-4c2f-8e13-957d1bf9b944` | S0 contract | B0-006 PASS | 0 |

保留的失敗/無效 run（不刪）：
- `6e0167f5-…`（candidate `27db87cb`）：案例全 PASS，但證據驗證失敗（collector 覆蓋檔案，見 §4 第 3 點），不能算證據。
- `47465825-…`（candidate `27db87cb`）：terminal，結果同上表，只是候選版本較舊。

其他檢查（candidate `16e5615b`）：`make test-unit` 503 passed（cc_evidence coverage 97.55%）；`ruff`、`mypy --strict`（43 個檔）、`tsc`（測試與 web）全過；契約測試 97 passed。

C1-003 實際有競爭：100 輪中 sched-A 贏 46 輪、sched-B 贏 54 輪，沒有任何一輪重複派工。

## 3. Gate 判定
| Check | 狀態 |
|---|---|
| C1-001 … C1-008 | pass |
| B0-001/002/003/005/006 | pass |
| B0-004 | blocked（D-01..D-06 未決） |
| evidence | pass |
| review | blocked：沒有獨立審查紀錄 |
| approvals | blocked：contracts_freeze、independent_verifier、license、security_plan |

## 4. GREEN 階段發現並修正的缺陷
1. **測試不隔離＋缺 SPEC `Agent.allowed_projects`**：C1-005 留下的 READY 任務被下一個測試的 runner 領走，C1-001/002 因錯誤原因失敗。修正：agent 必須綁定允許的專案（預設拒絕），新增 migration 0002；`register-agent` 加上必填的 `--project-id`（ADR-0010 §2 已修訂）。測試的斷言沒有放寬。
2. **C1-004 console 允許清單**：docker 移除停止中 container 的 port 綁定後，Chromium 回報 `ERR_SOCKET_NOT_CONNECTED`。這和清單裡已有的錯誤碼屬於同一個受測中斷；其他錯誤仍然會讓測試失敗。
3. **Collector 覆蓋證據（W8）**：多頁面測試每頁各有一支影片和一張截圖，原本都複製成 `video.webm`/`final.png`，後面的檔案蓋掉已記 hash 的前一個。先寫回歸測試（RED）再修正：不覆蓋，改用下一個可用檔名。
4. **契約漂移**：新的漂移測試發現 `/auth/logout` 不在 OpenAPI 中，已加入（draft.3）。

## 5. 需要 owner 決定或核准
1. **Q-S1-01**：核准後進 HOLD，拖到 Ready 才放行（ADR-0010 §3）。實作依此假設。
2. **contracts_freeze**：OpenAPI 1.0.0-draft.3（draft.2 新增項目＋`/auth/logout`）、ADR-0010（含 §2 `--project-id` 修訂）、state machine 允許轉換集合。
3. **Planka 拖曳放行的授權**：目前任何可編輯該看板的 Planka 使用者都能把 HOLD 任務拖到 Ready 放行（記錄 Planka user id，尚未綁定 Command Center 使用者）。SPEC §2 要求綁定 Planka user ID，這一項需要 security_plan 決定。
4. **S1 失敗策略**：attempt 失敗一律進 NEEDS_ATTENTION，不自動重試，因為 S1 無法檢查 workspace/Git 副作用（SPEC §5.2）。輸出畸形且 exit 0 → `evidence_missing`；其他非 0 exit → `unknown_side_effect`。
5. **獨立審查**：所有程式碼都由 claude-ai01 撰寫，需要 codex-* 做跨 provider 審查（D-05）。

## 6. 已知限制（未宣稱完成）
- Runner worker 以執行腳本的使用者身份跑在 host 上，不是 8 個 agent 帳號；systemd/cgroup 隔離屬 S2，被 D-03/D-06 擋住。
- Envelope 的 `base_sha`、`spec_digest` 是全 0 佔位值：S1 沒有 repo 綁定（S4）和規格修訂（S3）。
- Reconcile 不發命令，只恢復投影。Engine 停機期間的 Ready 拖曳會被還原，需要人重新拖一次。
- 契約中的 `/dashboard`、`/events`（SSE）、specs、dependencies、graph、agents、gitlab、test-cases、evidence content 尚未提供（不是 S1 案例）。
- Engine API 只在 loopback 走 HTTP，沒有 TLS（隔離測試 stack）。Planka webhook 只有靜態 bearer（2.3.1 的限制）。
- `make test-unit` 的 coverage 門檻只量 cc_evidence；Engine 邏輯由單元測試加上 C1 整合/E2E run 覆蓋，沒有個別的 coverage 數字。

## 7. 下一步
需要 owner 處理：核准 §5 各項，指定獨立 reviewer 審 `af9a6a67..16e5615b`。之後重跑 gate。D-01..D-06 解決前，S1 不會是 GO。
