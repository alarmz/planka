# STAGE-1 TDD RED 紀錄（測試與 fixture 先行，尚無 Engine 程式碼）

**狀態：RED（預期）**｜S1 gate = **NO-GO**（8 個 C1 case 全部 FAIL）｜S1 **未開始實作，未 Done**。

| 項目 | 值 |
|---|---|
| Branch | `cc/s1-tests`（基於 `cc/phase0-s0` 38e60a78；未合併、未 push） |
| Candidate | `50191714`（RED 證據）；測試首次提交 `b3d7beef` |
| 介面契約 | `docs/adr/ADR-0010-s1-test-seams.md`、`contracts/openapi/engine-v1.yaml` draft.2（皆需 owner contracts_freeze） |
| Stack | `ccs1`：Planka 2.3.1 `127.0.0.1:47110` + Engine PostgreSQL（`cc_engine` owner role、`cc_engine_ro` 唯讀 role，`127.0.0.1:47211`）；Engine API 尚不存在 |
| Gate | `artifacts/command-center/S1/50191714…/gate-20261211T120758Z.json` |

## 測試與 RED 原因

| Case | 測試 | RED 原因（真的失敗，非 skip） |
|---|---|---|
| C1-001/002/004/005/008 | `tests/e2e/s1/*.spec.ts` | `scripts/engine-admin.sh: No such file`（Planka 端 seed 已真的成功） |
| C1-003/006/007 | `tests/terminal/test_c1_00{3,6,7}_*.py` | 同上 |
| state machine | `tests/unit/engine/test_state_machine.py`（330） | `No module named 'cc_engine'` |
| runner normalizer | `tests/unit/runner/test_normalize.py`（26） | `No module named 'cc_runner'` |

Run：S1 terminal `36c3004d-…`、S1 e2e `0fed7710-…`、S1 contract `29a2171a-…`（B0-006 PASS）、unit RED `S1/tooling/red-s1-unit-20261211T115923Z`。
累積回歸：B0-001/002/003/005/006 在 ccs1 上 PASS；B0-004 仍 BLOCKED（D-01..D-06）。S0 在 ccs0 上重跑：e2e `246b1123-…` PASS、terminal `4068de8b-…`（B0-004 BLOCKED）。

## 已是 GREEN 的 fixture（測試基礎設施本身也有測試）
- `tests/fixtures/fake_provider/fake_cli.py`：13 個情境 × claude/codex 兩種輸出；`tests/unit/test_fake_provider.py` 全過。
- `tests/fixtures/planka_webhooks/captured/`：**從隔離 stack 實際擷取**的 16 筆 Planka webhook（已脫敏），`capture.py` 可重現；`planka-webhook.schema.json` + contract tests。
- `tools/cc_testkit/`：黑箱 kit（Engine API、admin CLI、Planka API、唯讀 DB）。

## RED 過程中發現並修正的真缺陷（各有證據 run）
1. Planka 2.3.1 登入限流（每帳號 10 次/60s）被每次呼叫都登入的 helper 觸發 → S1 e2e `7f021f12` 全部 NOT_RUN；改為共用、驗證過的 0600 token cache。
2. B0-003 寫死 `stage="S0"` → S1 下 gate 忽略 negative run（run `d17d2d72`）。
3. B0-005 依賴其他測試留下的資料（同上 run）→ 自行 seed。
4. `restore.sh` 會還原到殘留 volume，混入舊檔（run `7690ec32`：來源 1 檔、還原 16 檔）→ 只允許全新 volume，teardown 明確刪除並驗證。S0 先前的 PASS 沒抓到這個問題。
5. psycopg-binary 內附 libpq 在本機 GSSAPI 協商時 segfault → `gssencmode=disable`（loopback、密碼認證）。

## 待 owner 確認
- **Q-S1-01**：核准後 task 進 HOLD，拖到 Ready 才釋出（SPEC §5 圖是核准後直接 READY；C1-001 文字要求「核准卡片，拖至 Ready」）。
- `submit` 命令、`release_policy`、`GET /approvals/{id}`、`/auth/login`、`/sync/status`、`/tasks/{id}/attempts|test-runs`、`GET /test-runs/{id}` 的契約新增。
- 狀態機允許集合（`test_state_machine.py` 的 EXPECTED，含 SPEC 表格推得的補充路徑，例如 `RUNNING → READY` 重試）。
- 「無 echo」目前以「非 admin 的動作 ≤2 / 20s」近似；Engine service user 建立後改為精確比對 service user id。
