# STAGE-3 驗收報告：Planning & overview（P3）

狀態：**BLOCKED**（不是 GO；最新 candidate 沒有任何 FAIL）｜更新：2026-12-14｜分支 `cc/s3-conformance`｜Reviewer：**無**（缺獨立審查，D-05）

> S1 gate 仍是 BLOCKED（STAGE-1.md），S2 gate 也是 BLOCKED（STAGE-2.md）。依 SPEC §8，S3 可以先寫測試和實作，但前一個 gate 通過前，不能宣告 S3 驗收。本報告只記錄證據，**不標 Done、不宣告 GO**。

## 0. 2026-12-14 更新（最新 candidate `70a5b3e3`）

### 0.1 這次改了什麼
- **ADR-0013：照規格修正兩處偏離。**
  - 原本沒有真正 merge 也能到 DONE。現在改成 Engine 的本地 Git broker 先做真正的 merge，再跑 post-merge smoke，通過才算 DONE。
  - review、validation、queued 各階段和 MERGE_PENDING 都可以取消。
- **ADR-0014：SPEC §3.2 卡片 detail 第一版。**
  - 卡片描述加上 Command Center 任務頁的連結。
  - 每個階段結果發一則留言，不會重複。
  - 卡片上的問答和 `/cc` 指令規格沒寫，延到第二階段。
- **內部審查修正（ADR-0015）。** 三個只讀的 Claude subagent 審查後，主 session 逐條核對再修正。
  - 這**不是** D-05 要求的獨立審查。
  - 逐條狀態見 `docs/acceptance/REVIEW-S3-internal.md`。

### 0.2 Candidate 與 gate
- Candidate **`70a5b3e3b90aed0d502451e894e94ba58223c7c7`**。
- Gate：`artifacts/command-center/S3/70a5b3e3…/gate-20261214T021822Z.json` → **BLOCKED**
  - `failed_case_ids` 為空。
  - `missing_case_ids` 只有 B0-004、F2-012（D-01..D-06 未決）。

| Run | Suite | 結果 | evidence_errors |
|---|---|---|---|
| `e94ee679-3790-437e-95bd-84343d760c14` | S3 e2e | 28/28 PASS：P3-001..004、P3-006..011，以及 B0/C1/F2 回歸；包含 F2-005 新增的取消階段、P3-004 的真實 merge 與卡片回寫 | 0 |
| `67ae7043-743d-401c-b836-23ce65c01816` | S3 terminal | P3-005、B0-003/005、C1-003/006/007、F2-003/013 PASS；B0-004、F2-012 BLOCKED | 0 |
| `bfb2c8e4-d255-4234-84e1-55f525dee3cf` | S3 contract | B0-006 PASS | 0 |
| `7df1a2c5-de54-489e-b41b-c2bf31a2eded` | S3 negative-control | B0-003 FAIL（**預期**） | 0 |
| `37fbce86-c992-41e7-9b0e-8f7b57284d09` | S0 e2e（ccs0 回歸，`4514d1ba`） | B0-001/002/003 PASS | 0 |
| `ac1f6fb3-3bf1-47b8-9614-7adadae3b15d` | S0 terminal | B0-003/005 PASS；B0-004 BLOCKED | 0 |
| `b239e8b5-042a-4401-9532-876c3cde28d3` | S0 contract | B0-006 PASS | 0 |

其他檢查（`4514d1ba`；與 candidate 只差 integration 測試）：
- `make lint`：ruff、mypy 63 個檔、tsc 全過。
- unit 739 passed；contract 97 passed。
- 回歸測試 `tests/integration`：13/13 PASS。
  - 這是新的回歸 suite，跑在 ccs1 上，**不是驗收案例**：沒有 case id、不留證據、gate 不計入。
  - 12 個在 `70a5b3e3` 上 PASS；S3 修正測試瑕疵後，在 `4514d1ba` 上 PASS。

### 0.3 RED 證據與強度（照實揭露）
| 項目 | RED | 強度 |
|---|---|---|
| ADR-0013 | e2e `6f25433b`（`d420ae9e`，dev-partial）：F2-005、P3-004、P3-006 FAIL | **弱**：三案都在 `engine-admin repo-bind` 失敗（指令不存在，屬依賴缺失），沒走到 merge/cancel 的斷言 |
| 卡片回寫 | unit `68216c58`：22 項 FAIL | 函式不存在（依賴缺失） |
| migration 缺欄位 | unit `489e124f`：點出 attempts.base_sha/head_sha/candidate_sha | 斷言失敗 |
| 審查 E1、S1、S2、S3、S7、S10、E8 | integration，舊 image `7ba04971` | 斷言失敗（S1、S7 修正測試瑕疵後重跑） |
| 審查 E2、E3、E5、E6、S4 | integration，舊 image | **弱**：舊 server 以 400 拒絕新的 `fencing_token` 欄位，沒走到要驗的行為 |
| 審查 S5 | 無 | admin CLI 在主機上執行工作目錄的程式，無法用舊 image 證明 RED |
| 審查 R1、R3、R5、R12、S9、E4、review 階段 workspace | unit | R1、R5、S9、R12、workspace：斷言失敗；R3：舊 API 下 4 個繞過全部成立（另外記錄）；E4：狀態機為斷言失敗、policy 為依賴缺失 |

### 0.4 正式驗收中發現並修正的缺陷
1. GREEN `de62c4f3` 的 e2e `fd3af505` 中，F2-005、P3-004、P3-006 FAIL。
   - 原因：migration 0005 以為 S1 已建好 attempts 的 git 欄位，實際上沒有，綁 repo 的專案每次 claim 都回 500。
   - 修正：migration 0006；並新增守門測試，檢查程式寫入的欄位都有 migration 建立。
2. `7ba04971` 的 e2e `351a7c7c` 中，同樣三案 FAIL。
   - 原因：review workspace 用 `git clone` 拿 bundle，只會抓 `refs/heads/*`，抓不到 `refs/cc/candidates/*` 裡的 candidate。
   - 修正：runner 改成 fetch bundle 的所有 ref（`9f1dc216`）。

### 0.5 已揭露的測試修改（沒有放寬任何斷言）
- `64d1faef`：ADR-0013 的 fake provider RED 測試有兩個瑕疵（untracked 檔案目錄、tool_use 內容），已修正。
- `b3086965`：
  - 測試輔助函式的任務核准，改由 owner 帳號、使用自己的 session 進行（SPEC §3.1 四眼原則）。
  - P3-008 改為在撤銷 operator 權限前，由 operator 建立另一個專案的任務。
- `c5842116`：C1-003 的 events 請求補上 `fencing_token`（契約變更，見 §5 第 8 點）。
- `e558a118`：S3 測試中額外開的頁面都掛上 console guard（加嚴）。
- `70a5b3e3`、`4514d1ba`：integration 測試瑕疵修正（S1 建 Planka 使用者、S7 非同步、S3 不用 fleet_admin）。

### 0.6 S0 回歸
- 在 `4514d1ba` 上執行（和 candidate 只差 integration 測試），沒有退化，run 見 §0.2。

## 0.7 2026-12-14 補充：E7 修正後的 candidate `1888999b`
- 修正：E7（git 已合併但 DB 沒記錄時，不能取消或拒絕，sweeper 會開 critical attention，再按一次 approve 就會補記），ADR-0015 §10。
- RED：integration `test_E7_…`，舊 image `70a5b3e3` 上 cancel 回 200 CANCELED（斷言失敗，強 RED）。
- Gate `artifacts/command-center/S3/1888999b…/gate-20261214T041520Z.json` → **BLOCKED**：`failed_case_ids` 為空，缺 B0-004、F2-012。

| Run | Suite | 結果 |
|---|---|---|
| `be83aaf9-4bca-4391-8446-afd5d3d06c67` | S3 e2e | 28/28 PASS |
| `02d5fb31-521d-45da-92dc-9fff0da977de` | S3 terminal | PASS；B0-004、F2-012 BLOCKED |
| `6cfb8455-5d42-4987-8142-fa4f3639bc2a` | S3 contract | B0-006 PASS |
| `c2ca18ef-00e0-4474-8588-309552ece9cb` | S3 negative-control | B0-003 FAIL（預期） |

- integration 回歸：14/14 PASS（含 E7）。

## 1. 範圍
SPEC §8 S3（P3-001..P3-011）：
- Spec Studio：討論、圖片附件、不可變的 revision、owner 核准綁 content digest、四眼原則。
- 任務拆解：原子化 materialize，可重送。
- 依賴 DAG：循環偵測、阻塞與解除、replan。
- fake profile 的 DONE 管線：dev → review → validation → owner 核准 merge，沒有 repo。
- Global View 與計數、SSE 斷線續接與過期 cursor、跨專案 ACL/RBAC。
- 附件與惡意輸入、attention 去重與 resolve、刪除 managed card。

設計與測試縫見 ADR-0012。

## 2. 候選版本與證據
- RED：`b07d35eb`（tests + fixtures）→ GREEN candidate **`270e69587282f99da98865ced188e924799fd2cb`**
- Gate：``artifacts/command-center/S3/270e6958…/gate-20261213T112642Z.json`` → **BLOCKED（failed_case_ids 為空、evidence_errors 為空）**

| Run | Stage / suite | 結果 | evidence_errors |
|---|---|---|---|
| `1d04a282-165b-40a5-b717-4081ff023b71` | S3 e2e | P3-001..004、P3-006..011 全 PASS；B0-001/002/003、C1-001/002/004/005/008、F2-001/002/004..011 回歸 PASS | 0 |
| `a32687fe-9f2c-4e73-bbdf-2907adfa13f0` | S3 terminal | P3-005 PASS；B0-003/005、C1-003/006/007、F2-003/013 PASS；B0-004、F2-012 BLOCKED | 0 |
| `0f7903cb-d266-41d6-a91c-c348b9c509b5` | S3 contract | B0-006 PASS | 0 |
| `ac26d3fb-b0fc-4191-9ee3-b3b860b2a93a` | S3 negative-control | B0-003 FAIL（**預期**：mock UI 必須被抓到） | 0 |
| `a59bf08e-7a73-4d30-b575-fb73e0bd2ee3` | S0 e2e（ccs0 回歸） | B0-001/002/003 全 PASS | 0 |
| `9b744a75-1148-42b9-ba0b-cf507ef3cd39` | S0 terminal | B0-003/005 PASS；B0-004 BLOCKED | 0 |
| `0af9e315-c211-4dc8-b5e1-4d5815796a4e` | S0 contract | B0-006 PASS | 0 |

RED 證據（candidate `b07d35eb`，`STAGE=S3`）：
- terminal `be9c481e-2871-4411-8b6d-1d83c1217877`：
  - P3-005 FAIL，原因是 `engine.dependencies` 不存在。
  - 有一個 evidence error：測試在第一次 `record` 前就崩潰，所以缺 `assertion_result`。
  - B0/C1/F2 回歸 PASS；B0-004、F2-012 BLOCKED。
- e2e `d687bd50-3611-4b6c-ad0b-9246e4dcdba2`，失敗原因正確的案例：
  - P3-002/003/004/006/008/010/011 是 `grant --role owner`、`revoke` 指令不存在。
  - P3-009 是 `POST /projects/{id}/specs` 回 405。
- e2e `d687bd50`，**部分無效**的案例：
  - C1/F2 回歸，以及 P3-001、P3-007，都因 RED commit 的環境缺陷而失敗（見 §4 第 1 點）。
  - 這些結果不能當 RED 或回歸證據。

保留的無效或被取代的 run（都不刪）：

| Candidate | Run | 為何無效／被取代 |
|---|---|---|
| `d1fb589d` | `7cb91425-…`、`8d9c4280-…` | engine image 建置失敗（§4 第 2 點），容器仍是舊 image，run-suite 拒絕執行，沒有 manifest |
| `d1fb589d` | contract `34fa5e0a-…`、negative `6ee3e654-…` | 正常執行，被後續 candidate 取代 |
| `06bc93be` | terminal `e1bb38f3-…`、contract `593d3d32-…`、negative `a2afd153-…`、e2e `d4143a29-…` | e2e 中 P3-002/003/004/006/007/008/009 FAIL，都是 RED 測試缺陷（§4 第 3 點）；引擎行為已用 DB 核對過 |
| `68553551` | terminal `01aedea6-…`、contract `8983481a-…`、negative `1d1bf909-…`、e2e `b3e643ae-…` | P3-006 被 evidence 判 FAIL：`expect.poll` 把中間的重試記成失敗斷言（§4 第 4 點） |
| `31b0d808` | terminal `48ca531f-…`、contract `16b1f5c0-…`、negative `3461e789-…`、e2e `36d68238-…` | P3-006 FAIL：Global View 一直停在「載入中」（§4 第 5 點，產品缺陷） |

其他檢查（candidate `270e6958`）：
- `make test-unit` 644 passed（cc_evidence coverage 97.55%）。
- contract tests 97 passed。
- `make lint`（ruff、mypy 56 個檔、tsc）全過。
- web build 成功。

## 3. Gate 判定
| Check | 狀態 |
|---|---|
| P3-001 … P3-011 | pass |
| B0-001/002/003/005/006、C1-001 … C1-008、F2-001 … F2-011、F2-013 | pass（回歸） |
| B0-004 | blocked（D-01..D-06 未決） |
| F2-012 | blocked（D-03/D-06 未決，8 個 agent 帳號與 runner unit 不存在） |
| evidence | pass（evidence_errors 為空） |
| coverage | blocked：缺 B0-004、F2-012 |
| review | blocked：沒有獨立審查紀錄 |
| approvals | blocked：contracts_freeze、independent_verifier、license、security_plan |

failed_case_ids 為空。gate 判 BLOCKED，不是 NO-GO；但沒有 owner 核准與獨立審查，不能宣告 GO。

## 4. GREEN 階段發現並修正的缺陷
1. **env-up 的 umask 外洩（`d1fb589d`，RED commit 造成的環境缺陷）**
   - 原因：`b07d35eb` 新增 OWNER/VIEWER 帳號那段，在 `{ }` 裡執行 `umask 077`。之後的 `build:web` 因此產出 0600 的檔案，Engine（uid 10001）讀不到。
   - 症狀：`/login` 宣告 Content-Length 407，實際內容卻是空的，所有 UI 案例都出現 `ERR_CONTENT_LENGTH_MISMATCH`。
   - 修正：該段改在 subshell 執行；web build 固定 `umask 022`；image 內的程式檔一律設為可讀。
2. **build context 漏掉 fixture（`06bc93be`）**
   - `.dockerignore` 採 allowlist，沒有列入 `tests/fixtures/spec_conversation`，S3 image 建置失敗。
   - 修正：只放行該目錄的 `*.json`；`.state/`、artifacts 仍被排除。
3. **RED 測試缺陷（`68553551`，測試修正，沒有放寬斷言）**
   - 這 7 個失敗的引擎行為都已用 DB 核對過，是正確的。
   - **P3-002/003/007/009**：測試刻意觸發的錯誤沒有宣告，SPEC §9.3 要求要宣告。
     - 觸發的錯誤：未核准 materialize 回 409、中斷回應、無效 proposal 回 422、離線、過期 cursor 回 410、惡意上傳回 415/413/422。
     - 修正：以狀態碼逐一宣告，並寫明是哪一步造成。這套機制 C1-008 已經在用。
   - **P3-004**：原本在 B 已經 DONE 之後才檢查「C 沒有派工」，與正常派工搶時間（B DONE 08:05:50.831，C attempt 50.947）。
     - 修正：B 在 MERGE_PENDING 時，C 必須沒有 attempt 且是 BLOCKED。
     - 另外，C 的所有 attempt 都要晚於 B 的 DONE 轉移時間（DB）。
   - **P3-006**：共用的隔離 stack 上，HOLD 篩選後的列數不可能固定（operator 看得到的專案中，25 個真的有 HOLD）。
     - 修正：自己的專案必須完全一致；畫面上每一列都要在 DB 有 HOLD；UI 結果要等於 server 篩選結果。
   - **P3-007**：held[0] 已被 runner 接走時，對它下 `hold` 是非法轉移，回 422 是正確的。
     - 修正：離線時的狀態變化改成新建一個已核准任務。
   - **P3-008**：`command()` helper 會先 GET 他人的任務，在 helper 裡就失敗了。
     - 修正：用 owner 讀到的真實版本號直接送指令，這樣 404 只可能是 ACL 造成的。
4. **P3-006 的 `expect.poll`（`31b0d808`，測試修正）**
   - evidence recorder 會把 `expect.poll` 每次中間的嘗試都記成 `ok:false`，verifier 因此判 FAIL，即使 Playwright 判通過。
   - 修正：改用不記錄的 `pollUntil` 等待，最後只斷言一次；斷言內容不變。
5. **Global View 刷新被餓死（`270e6958`，產品缺陷）**
   - 原因：snapshot 刷新是純 250 ms debounce，每個 SSE 事件都會重新計時。
   - 觸發：RED run 的 P3-007 逾時，Playwright 不會等 `finally`，所以它啟動的 runner 沒被停掉。這個 runner 持續送事件約 1.5 小時，間隔都小於 250 ms，總覽因此一直停在「載入中」。
   - 修正：第一個事件啟動一次計時，之後的事件不重設；同時最多一個載入；載入期間有事件就再載入一次。
   - 另外：`runner-ctl stop-all`，run-suite 每次 S1+ run 結束都會呼叫，結果記在 `terminal/runner-cleanup.json`。外洩的 runner 已手動停止，它是我啟動的。
6. 實作期間在 smoke 與 unit 抓到並修正的缺陷，細節見 commit `37d7eb63`、`5c0b3f5c`：
   - reconcile 在 board 讀取時，可能把剛好不在畫面上的卡片誤判為已刪除；現在只有 Planka 回 404 才算刪除。
   - 超過上限的上傳，server 現在會讀完 body，client 才收得到 413。
7. RED unit test 改了一個預期值：`"<script>alert(1)</script>.png"` 清理後改為 `script.png`，原本是 `scriptalert(1)script.png`。兩者都不含標記字元與路徑，強度相同，已在 commit 訊息中揭露。

## 5. 需要 owner 決定或核准
1. ~~**Q-S3-01**~~：已不需要決定。它其實偏離了規格，ADR-0013 已依規格修正：DONE 前必須真正 merge，並通過 post-merge smoke。
2. **Q-S3-02**：S3 的 Spec 討論 agent 只用 fixture responder（`CC_SPEC_AGENT=fixture`，只出現在 `deploy/s1/compose.yml`）。真正的 CLI 唯讀釐清延到 live profile。security_plan 需要確認正式部署不會帶這個變數。
3. **Q-S3-03**：附件的設定需要核准：
   - 型別白名單：以 magic bytes 判斷，限 PNG/JPEG/GIF/WebP/PDF，以及 UTF-8 的 text/plain、text/markdown。
   - 大小上限：5 MiB。
   - 秘密樣式清單。
   - 儲存方式：engine-data volume、0600、key = id。
4. **Q-S3-04**：spec 核准採四眼原則，作者不能核准自己的 revision。
5. **contracts_freeze**：
   - OpenAPI 升為 1.0.0-draft.5，新增 specs、revisions、messages、attachments、dashboard、graph、dependencies、events SSE、attentions resolve 等端點。
   - 新增 migration 0004。
   - state machine 的允許轉移集合沒有改變，HOLD 放行改走 HOLD→READY→BLOCKED。
6. **owner 角色**由 `engine-admin grant --role owner` 授予；`revoke` 立即生效，下一個 request 與進行中的 SSE 都會失效。需要 security_plan 核准。
7. **獨立審查**：所有程式碼都由 claude-ai01 撰寫，需要 codex-* 做跨 provider 審查（D-05），範圍 `ae664ddf..70a5b3e3`。內部審查不能代替。
8. **契約破壞性變更（ADR-0015 §7）**：`POST /attempts/{id}/events` 改成必須帶 `fencing_token`（OpenAPI draft.7）。這是加嚴，所有 client 都已同步修改。請確認是否接受。
9. **證據與 gate 工具（R6、R7、R8）**：SPEC §6.2 規定 verifier 的變更須經 owner + independent reviewer 核准，所以我沒有修改，請決定。
   - R6：刪除或搬移 run 資料夾，gate 就會照剩下的判定。
   - R7：verifier 沒把 JUnit 結果和 exit code 交叉比對。
   - R8：approvals/reviews 沒有簽章。
10. **權限模型變更（ADR-0015 §1–§3）**：
    - 任務核准只限 owner，且不得自審。
    - 在 Planka 拖卡要經過 CC 使用者對應（`link-planka-user`）並具 operator 權限。
    - viewer 不能 ack；resolve 只限 owner 或 fleet_admin。
    - 需要 security_plan 核准。
11. **審查/驗證 stage 的 infra retry**：最多 2 次，回到原 stage 的佇列（狀態機新增 4 條邊，ADR-0015 §9）。


## 6. 已知限制（未宣稱完成）
- ~~各 stage 不能取消~~：已依 ADR-0013 修正。
- ~~stage 遺失 lease 時從 dev 重跑~~：已依 ADR-0015 §9 修正。
- Git 用的是本地 bare repo broker（ADR-0013），不是 sandbox GitLab；S4 的 GitLab gate 不能以此代替。
- 內部審查仍未處理的項目：
  - E7：merge 後 DB 交易失敗時沒有對帳。
  - R2/R4：provider 用不同 uid、以 cgroup 確認子程序都已停止，屬 S6 部署。
  - cookie 的 Secure 屬性：需要 TLS。
  - 若干 minor。
- 卡片回寫只做第一版（ADR-0014）；卡片上的互動延到第二階段。
- Global View 在 server 端計算；目前有 368 個專案時，一次 `/dashboard` 約 0.45 s，沒有分頁（上限 500 個專案）。
- SSE 每 0.5 s 輪詢一次 DB（每次開新連線），沒有連線池或 LISTEN/NOTIFY，也沒有做負載測試。
- B0-004、F2-012 照舊 BLOCKED（D-01..D-06）。

## 7. 下一步
需要 owner 處理：S1、S2 的待決事項，本報告 §5，D-01..D-06，並指定獨立 reviewer。核准後在同一個 candidate 上重跑 gate。S1、S2 gate 通過前，S3 不會是 GO。
