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

## 驗證
- 先寫 RED：unit、contract 與 E5 的 e2e/terminal 測試，再實作。
- S1–S4 gate 未通過前，S5 只記錄證據，不宣告 GO。
