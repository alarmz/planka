# ADR-0016：Test & Evidence Center 第一版（S5，SPEC §3.5、§10、§12）

狀態：Proposed｜Stage：S5（S1–S4 gate 未通過前只寫測試與實作，不宣告驗收；SPEC §8）

## 背景
S1 已有 `engine.test_runs`、`test_run_links`、`import-run`（先用 gate 的 verifier 驗 manifest 與簽章，失敗就不寫入）和三個唯讀 API。
artifact 留在主機的 `artifacts/`，Engine 容器讀不到，所以 UI 不能播放影片、不能下載 trace，也沒有 catalog、重跑、FLAKY、配額、保留期。

## 決定（只做規格寫到的，最小版本）
1. **Catalog（E5-001）**
   - `import-catalog` 由主機端讀 Git 版控的 `tests/registry.json` 與 `acceptance-cases.json`，寫入 `engine.test_cases`，並記錄 catalog revision。
   - case ID 永不重用：已存在的 case 若 requirement_id 被改，整批拒絕。
   - UI 不能改 mandatory（`required`）狀態，也沒有寫入 API。
2. **Evidence store（E5-002、E5-008）**
   - `import-run` 驗證通過後，把 manifest 列出的每個 artifact 依 sha256 複製到內容定址的 store（`.state/evidence/<aa>/<sha256>`），
     並寫入 `engine.evidence`（SPEC §4 欄位：id, run_id, case_id, type, sha256, bytes, retention_until, sensitivity, finalized_at, state）。
   - Engine 以唯讀方式掛載這個 store。
3. **下載與播放**
   - `GET /api/v1/evidence/{id}/content`：先依 run 連到的專案檢查授權。沒有權限一律回 404，不洩漏是否存在。
   - 回應前核對大小；影片支援 Range（206）。
   - HTML、zip、trace 一律用 `Content-Disposition: attachment` 加 `Content-Security-Policy: sandbox`、`X-Content-Type-Options: nosniff`，
     主站不執行 report HTML。
   - 每次存取都寫 artifact access audit。
   - 只接受 evidence id，不接受路徑。
4. **Test Center UI（E5-001、E5-002、E5-006）**
   - `/tests`：可依 stage、requirement、commit、status 篩選，列出 catalog 與未覆蓋的需求。
   - case 頁：完整歷史，FAIL 不會被之後的 PASS 蓋掉；同一個 case 的 RED→GREEN→fix 依 commit 順序串起來。
   - run 頁：影片、截圖、trace/report 下載，並顯示 sha256 與 run/commit。
   - 必需證據不齊時，顯示 `EVIDENCE_INCOMPLETE`。
5. **重跑白名單（E5-005）**
   - `POST /api/v1/test-runs/reruns`：只收 catalog 裡的 case_ids、已存在的 commit、允許清單中的 env，其他欄位（例如 shell）一律 422。
   - 建立 rerun job，由主機上的驗證 worker（`scripts/rerun-worker.sh`，用自己的身分）取走，對同一個 commit 執行 run-suite。
     結果是新的 run ID，舊歷史保留。
6. **FLAKY（E5-007，SPEC §9）**
   - 同一個 case、candidate、env 先 FAIL 再 PASS，就標為 FLAKY，並開 attention。
   - FLAKY 的 case 在 Test Center 顯示為阻擋，直到之後的 candidate 連續 3 次乾淨 PASS。原本失敗的證據保留。
7. **配額（E5-009）**
   - 每個專案的 evidence bytes 有配額：到 80% 開 warning attention；到 95% 開 critical attention，並拒絕匯入非必需的 run。
   - 不會因為容量不足關閉錄影。
8. **保留期（E5-010）**
   - `retention-cleanup`：只刪 `retention_until` 已過的 evidence，legal hold、待核准 candidate 的證據不刪。
   - 刪除後保留 metadata 並標成 `expired`，每筆都寫 audit。
   - 預設 30/90/365 天照 SPEC §10，屬於待公司 data policy 核准的設定。

## 不改的部分（SPEC §6.2）
- evidence verifier 與 gate 演算法不改。E5-003、E5-004 用現有 verifier 驗證；若測試發現 verifier 缺陷（例如 R7），
  修正要 owner + independent reviewer 核准。

## 和凍結契約的對齊（OpenAPI draft.8，新增、不破壞）
- `GET /test-cases` 照契約回 registry（test-registry.schema.json），只列已登錄的可執行測試。
- 重跑就是契約的 `POST /test-runs`（TestRunRequest：`case_ids`、`commit_sha`、`env`，不接受其他欄位）。
  回應是預先配好 run_id 的 TestRun（`NOT_RUN`），worker 會用同一個 id 產生 run。`env` 只開放 `fake`；sandbox、live 回 409 `env_unavailable`。
- 新增 `/test-catalog`（目錄、覆蓋、FLAKY）、`/test-catalog/{caseId}`（完整歷史）、`/test-runs/{runId}/evidence-items`。
- `/evidence/{id}/content` 每次讀取都核對 sha256。

## Fixture 的取得方式（照實記錄）
- E5 的 run 都取自本機官方 suite 產生、已簽章的真實 run，不手寫 PASS metadata。主機沒有所需的 run 時，案例會因前置條件失敗，不會當成 PASS。
- 過期刪除是永久的，所以 S0 bucket 的 run 保留給 E5-010；其他 E5 案例只讀 S1–S7。
- E5-004 在暫存目錄複製一份真實 run 做變異，再交給現有 gate 評估；這些副本不會匯入 Engine。

## 案例狀態（本版）
| 案例 | 狀態 |
|---|---|
| E5-001、E5-002、E5-003、E5-005、E5-006、E5-008、E5-010 | 已寫測試與實作；candidate 20440b72 e2e run `dcf7ede5` PASS（S1/S2 gate 未解除，不宣告 GO） |
| E5-004 | 現有 gate 已具備此行為（ADR-0005），測試不需改 gate；沒有 RED |
| E5-009 | 80%/95% 告警、required 證據照存、audit 已做；「95% 阻擋 gate」要改 gate，依 §6.2 記為 BLOCKED |
| E5-007 | 未做：主機沒有同一 candidate 與 env 先 FAIL 後 PASS 的真實資料，需要一個會交替成敗的 fixture 測試；FLAKY 判定本身已有 unit test |

## 9. Run intake：缺件與偽造（E5-003）
- 簽章不對或不符 schema：整個 run 拒收，不進 Test Center。
- 簽章對、但檔案缺失、被改、不是一般檔案、讀不到，或 verifier 有該 case 的發現：run 匯入，標 EVIDENCE_INCOMPLETE；受影響 case 的 PASS 降為 EVIDENCE_INCOMPLETE，缺件明細存在 `test_runs.evidence_problems`（migration 0009）。只有完整的檔案會存進 store。
- 同一 run 內同 case 先 FAIL 後 PASS 記為 FLAKY。

## 驗證
- 先寫 RED：unit、contract 與 E5 的 e2e/terminal 測試，再實作。Test Center UI（7821f17b）比它的 e2e spec 早寫，已在 commit 訊息揭露。
- S1–S4 gate 未通過前，S5 只記錄證據，不宣告 GO。
