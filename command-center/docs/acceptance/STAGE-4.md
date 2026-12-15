# STAGE-4 驗收報告：GitLab / review / CI（G4）

狀態：**BLOCKED**（不是 GO；candidate 沒有任何 FAIL）｜更新：2026-12-14｜分支 `cc/s4-gitlab`｜Reviewer：**無**（缺獨立審查，D-05）

> S1、S2、S3 gate 都還是 BLOCKED（各 STAGE 報告）。依 SPEC §8，S4 可以先寫測試和實作，但前一個 gate 通過前不能宣告 S4 驗收。
> 本報告只記錄證據，**不標 Done、不宣告 GO**。

## 1. 用什麼 GitLab 驗收（請 owner 決定）
- D-02（公司 sandbox GitLab 專案、公司 CA、token scope、tier、branch protection）尚未定案。
- 使用者 2026-12-14 選擇先用**本機 GitLab CE** 開發與驗收 S4：ADR-0018。
  - 映像以 digest 固定：GitLab CE 19.6.3、gitlab-runner 19.6.2。
  - 只綁 loopback，HTTPS 使用本機測試 CA。
  - 帳號全是合成帳號：broker（Maintainer）和 reviewer（Reporter）。
  - main 受保護：只有 Maintainer 能 push，禁止 force push。
- 這**不是** SPEC §8 禁止的「本機 bare Git 代替 GitLab」：它是真的 GitLab，有真的 MR、pipeline、webhook、protected branch 和 runner。
  但它是否可以作為 D-02 的代替品，**由 owner 決定**。
  - gate 的 `approval:gitlab_sandbox` 已在 2026-12-15 由 owner 核准（`approvals.json`），重跑 gate `gate-20261215T003215Z.json` 該項 pass。
  - owner 核准 ADR-0018（或 D-02 定案後改接公司 sandbox 重跑）之前，G4 不會 GO。

## 2. Candidate 與 gate
- Candidate **`daf648c826761dba186759faeb17bd151ff0067c`**（Engine 映像由同一個 SHA 建置，run-suite 已核對 `cc.source_sha`）。
- Gate：`artifacts/command-center/S4/daf648c8…/gate-20261214T101829Z.json` → **BLOCKED**
  - `failed_case_ids` 為空；`evidence_errors` 為空。
  - `missing_case_ids` 只有 B0-004、F2-012（D-01..D-06 未決，與 S1–S3 相同）。
  - blocked 的檢查：review（D-05）、approvals（license、security_plan、contracts_freeze、independent_verifier、gitlab_sandbox）。

| Run | Suite（profile） | 結果 | evidence_errors |
|---|---|---|---|
| `0ed19123-e540-4696-92e8-2aa17e0228ca` | S4 e2e（**sandbox**） | 8/8 PASS：G4-001/002/003/004/006/008/009/010 | 0 |
| `faf5ca6b-6eec-43e0-9047-303735021c87` | S4 terminal（**sandbox**） | 2/2 PASS：G4-005、G4-007 | 0 |
| `f18e7a6c-4e4f-48d3-836a-a8ef5433f71a` | S4 e2e（fake，B0/C1/F2/P3 回歸） | 28/28 PASS | 0 |
| `f4736af2-83c3-4d4e-a727-0044611a8d06` | S4 terminal（fake 回歸） | 8 PASS；B0-004、F2-012 BLOCKED | 0 |
| `3fe1b3f0-1c61-4569-877a-59f593c05527` | S4 contract | B0-006 PASS | 0 |
| `4ad0edf2-662f-43db-aa78-fd5659633ced` | S4 negative-control | B0-003 FAIL（**預期**） | 0 |

其他檢查（同一個 candidate）：
- ruff、mypy（76 個檔）、tsc（e2e + web）全過；unit + contract 938 passed。
- 回歸測試（**不是驗收案例**，不留證據、gate 不計入）：
  - `tests/integration_s4` 29/29 PASS：GitLab adapter 20 個 + Engine 端到端 9 個。
  - `tests/integration`（ccs1）19/19 PASS。

### 2.1 一個 run 只有一種 profile
- gate 會逐案檢查 run 的 profile，所以 sandbox 案例不能用 fake run 證明。
- 新增 `PROFILE=sandbox scripts/run-suite.sh <suite>`：
  - 只選 sandbox profile 的案例。
  - 證據存到 `S4-sandbox` bucket，manifest 記 `profile: sandbox`。
  - gate 同時讀 `S4` 和 `S4-sandbox`。
- 預設 `PROFILE=fake` 的選案結果不變。

### 2.1 新 candidate `7f9c6698`（2026-12-15，取代 `daf648c8`）

`daf648c8` 之後改了兩件事，所以 S3、S4 都在新 candidate 重跑（舊 run 保留不刪）：

- `13423fbd` **Q-S4-01（owner 同意）**：本機 Git 專案 target race 後也重審重驗（`MERGE_PENDING → REVIEW_QUEUED`）。
  RED：`tests/integration/test_q_s4_01_local_target_race.py` 在舊 engine 回 `VALIDATION_QUEUED`。
- `7f9c6698` **reconcile 太慢（C1-004 會偶發 FAIL）**：1352 個 board 逐一讀＋每個 board 一個 transaction，一輪 50 秒，超過
  30 秒的 live 窗口，Engine 正常卻顯示「資料可能過期」。改成 8 路並行讀 board、task 一次查；發現不一致時先重讀那張卡再動
  （避免用舊快照把人剛拖的卡拉回去）。一輪約 12～17 秒。RED：`tests/unit/engine/test_reconcile_reads.py`。
  13423fbd 那輪的 S3 e2e（run `d9a96963`）C1-004 就是這個原因 FAIL，證據保留。

| Run | 結果 |
|---|---|
| S3 e2e `1d6c2ab3` | 28/28 PASS |
| S3 terminal `f0c32c90` | 8 PASS，B0-004／F2-012 BLOCKED |
| S3 contract `552dfce4`／negative `195ca5a5` | PASS／FAIL（預期） |
| S4 e2e `77244e3a` | 28/28 PASS |
| S4 terminal `231cf04b` | 8 PASS，B0-004／F2-012 BLOCKED |
| S4 contract `03da2ef2`／negative `037ca150` | PASS／FAIL（預期） |
| S4-sandbox e2e `995c69c4` | G4 8/8 PASS |
| S4-sandbox terminal `121444be` | G4-005、G4-007 PASS |
| 開發用整合測試 | ccs1 20/20、integration_s4 29/29 |

- Gate S4 `gate-20261215T023246Z.json`：**BLOCKED**，failed 無、evidence_errors 無；`approval:gitlab_sandbox` pass。
  剩下：B0-004／F2-012、review、contracts_freeze／independent_verifier／license／security_plan。
- Gate S3 `gate-20261215T023234Z.json`：**BLOCKED**，同樣沒有 FAIL。另外 gate 把同一 candidate 的 S4 run 列成
  「later than gate stage; ignored」的 blocked 項；這是既有 gate 規則（受保護的 gate 程式，我沒改），先跑 S3 gate 再跑 S4 run 就不會出現。

## 3. 案例對照
| Case | 怎麼驗 | 重點證據 |
|---|---|---|
| G4-001 | broker push agent 分支、建 MR、推 candidate 分支 | 每個 attempt 只有一個 MR（帶 `cc-op` marker）；main 在核准前不動；main 保護等級 40、禁 force push；agent 沒有 GitLab 帳號；頁面與 API 都沒有 token |
| G4-002 | 作者和另一個 Claude reviewer 都在線 | 25 秒內沒有人接 review（不自審、不同 provider 才能審）；Codex 上線後才審，留言綁 exact candidate SHA |
| G4-003 | reviewer 第一次要求修改 | 舊 MR 與留言保留；修正後產生新 candidate、新 MR；新 review 只認新 candidate；merge 核准綁最新 review |
| G4-004 | dev 第一次提交會讓 CI 測試失敗 | 失敗 pipeline 綁 exact candidate；UI 顯示「CI 未通過前不可合併」；修正後同一個 SHA 的 pipeline 成功才待核准 |
| G4-005 | 注入「MR 已建立但 response 遺失」 | reconcile 依 operation marker 找回同一個 MR；重送後仍只有一個 MR；非 fast-forward push 被拒 |
| G4-006 | 兩個綠的 candidate 指向同一個 main，先合 A | B 的舊 candidate 不會被合併；產生新 candidate 分支（舊分支保留）；**重新 review 和 validation** 後才可合併 |
| G4-007 | 越權 ref、惡意 bundle、惡意 remote、錯 CA、植入 hooks | 全部拒絕；TLS 驗證保持開啟；token 不在任何 process 命令列；植入的 hooks 從未執行 |
| G4-008 | operator 試圖核准、owner 在 UI 核准 | operator 沒有按鈕且 API 回 403；核准後 broker 合併並回查 GitLab main 的 SHA/tree；smoke PASS 才 DONE |
| G4-009 | 在 GitLab 端關掉 pipeline webhook | Engine 以輪詢取得正確 CI 狀態（UI 顯示「輪詢」）；重送舊事件：重複、過時、較舊 pipeline 都不會讓狀態倒退；簽章錯誤回 401 |
| G4-010 | 變更刪掉 CI 沒涵蓋、但 smoke 必要的檔案 | 合併後 smoke 失敗 → 不 DONE、開 critical incident、release blocked；只有 owner 有受控 revert；revert 是 main 上的新 commit，歷史保留 |

## 4. 這輪改了什麼（ADR-0018 §5–6）
- **跨 provider review + SPEC §6.2 review schema + MR 留言**（F-S4-W6-02）。
- **target race 後重審重驗**：GitLab 專案 retarget 改走 `MERGE_PENDING → REVIEW_QUEUED`（狀態機新增邊）。
- **sweeper 誤報**：broker 推上 main、還沒記錄的那幾秒，不再誤發 `merge_unrecorded`。
- **共用 mirror**：所有綁定專案共用同一個 GitLab mirror。原本試跑時 47 個專案讓 worker 每輪 40–90 秒。
- **共用 sandbox 自我修復**：案例開始前檢查 main；G4-010 失敗時也會 revert。
- **B0-005 回歸**：GitLab overlay 原本也套到 restore stack，導致 restore 失敗；現在只套 ccs1 本身。

## 5. RED 證據與強度（照實揭露）
| 項目 | RED | 強度 |
|---|---|---|
| GitLab adapter（20 個 integration） | `5d6670ac`：模組不存在 | 弱（import 失敗），之後全部對真 GitLab 跑 |
| review 三案（G4-002/003、schema） | 舊 Engine 映像上 3 個 integration 失敗（同 provider 接 review、schema 被接受、沒有 MR 留言） | 強 |
| target race 重審 | 舊 Engine 上 integration 失敗：stages 為 dev, review, validation, validation | 強 |
| merge 進行中誤報 | 舊 Engine 上 integration 失敗：發出 `merge_unrecorded` | 強（以「merge op 延後執行」重現 race） |
| 共用 mirror | unit 2 個失敗 | 中（monkeypatch DB/網路） |
| select `--profile` | unit 失敗 | 中 |
| B0-005 overlay | S4 terminal run `e1a136be-87ea-4c86-8e28-6e42f66589a0`（`e0a8be0c`）B0-005 FAIL | 強（正式 run） |
| G4 UI 案例本身 | 第一次試跑 5/8：G4-006 抓到重審缺口；G4-003、G4-010 是測試本身寫錯（attempt 排序、smoke 欄位名稱） | 揭露：兩個是測試修正，不是產品修正 |

`e0a8be0c` 的 runs 保留不刪（SPEC §10）：那次 gate 的 FAIL 只有 B0-005，已在 `daf648c8` 修正。

## 6. 待 owner 決定
1. **ADR-0018**：本機 GitLab CE 能不能作為 D-02 的 sandbox 代替（`approval:gitlab_sandbox`）。 → **2026-12-15 已核准**：先用本機 GitLab CE，之後改接公司 GitLab 時重跑 G4。
2. **Q-S4-01**：S3 local 專案在 target race 後要不要也重新 review？
   - SPEC §5 表格字面上是要的。
   - 目前維持 ADR-0013 的「只重驗」，避免影響 S3 已收集的證據。
3. 沿用：D-01..D-06、D-05 independent reviewer。另外，review 留言目前以 broker 身份發出；`cc-reviewer` 專用 token 等 D-05 定案後啟用。

## 7. 已知限制
- sandbox 是共用狀態（同一個 GitLab 專案）：案例依序跑（workers 1）；並行隔離需要每個 worker 各自一個 GitLab 專案。
- `tests/integration/test_s5_api.py` 用 L6-001 當「尚未登錄」的範例；S6 登錄時要換成仍未登錄的案例。
- 舊的逐專案 mirror（`gl-<CC project id>`）只有測試資料，留在原地沒刪。
