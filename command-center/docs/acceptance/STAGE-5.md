# STAGE-5 驗收報告：Test & Evidence Center（E5）

- Workstream：W7/W8（Test Center、證據、重跑）
- 狀態：**NOT GO**。S1、S2 gate 仍 BLOCKED（SPEC §8：不能跳過前一 gate 宣告驗收），S5 只記錄證據。
- 設計：ADR-0016（Proposed，待 owner 核准）
- Reviewer：未指派（D-05 independent reviewer 待 owner 決定）

## 1. 範圍（照 SPEC §3.5、§9、§10，不超出）
- Test catalog：acceptance-cases.json + tests/registry.json，列 REGISTERED / PLANNED、未覆蓋需求。
- 案例歷史：每次嘗試都保留；FAIL 不會被後來的 PASS 蓋掉；FLAKY 判定。
- 證據：content-addressed store（0444、Engine 唯讀掛載），依 id + ACL 存取，每次讀取核對 sha256，Range，report/trace 強制下載（sandbox CSP）。
- 重跑：凍結契約的 `POST /test-runs`（只收 case_ids/commit_sha/env），host worker 以同一 run_id 執行。
- Quota 80%/95% 告警；retention 30/90/365 天，legal hold 與待核准 candidate 的證據不刪。
- Run intake：簽章或 schema 不符一律拒絕；簽章正確但檔案缺失/被改，匯入為 EVIDENCE_INCOMPLETE，不顯示為 PASS。

## 2. Candidate 與證據
- Candidate：`20440b722180036b47a22e1919c562bdea17132d`（branch `cc/s3-conformance`，未 push）
- Gate：`artifacts/command-center/S5/20440b72…/gate-20261214T055751Z.json` → **BLOCKED**，`failed_case_ids` 為空。
  missing：B0-004、F2-012（S0/S2 既有阻擋）、E5-007（未做）、E5-009（部分 BLOCKED）、G4-001..（S4，D-02 未就緒）。

| Run | Suite | 結果 |
|---|---|---|
| `dcf7ede5-f535-43ea-a7c3-b3dbafa0e9f6` | S5 e2e | 35/35 PASS（含 E5-001、002、003、005、006、008、010，以及 S0–S3 回歸 28 案） |
| `a7575b60-a9b4-4625-b4e4-a36e888d1636` | S5 terminal | 9 PASS（含 E5-004）；B0-004、F2-012、E5-009 BLOCKED |
| `4f8a751f-bc43-44f2-b3d8-87223baeb4e8` | S5 contract | B0-006 PASS |
| `ed0e9b37-b5a0-48ab-8938-ddc45aec47aa` | S5 negative-control | B0-003 FAIL（預期） |

- integration 回歸：19/19 PASS（含 S5 API 5 項、E7）。unit + contract：890 PASS。
- 先前未通過的執行（照實保留）：`31a6aaeb` e2e `ee1d0b26` NO-GO（E5 6 案 FAIL）；`dcdb8b3a` e2e `a98b629c` NO-GO（E5-003、E5-005 FAIL，均為測試缺陷，見 §6）。

### 2.1 獨立 review 修正後的 candidate `8c7661120411cfc86cc99eab7d8b8430f3e2a7dd`
- Gate `artifacts/command-center/S5/8c766112…/gate-20261214T063349Z.json` → **BLOCKED**，`failed_case_ids` 為空（missing 同上）。

| Run | Suite | 結果 |
|---|---|---|
| `c7e7b921-9a9f-4af5-9c58-0d140eb9515e` | S5 e2e | 35/35 PASS |
| `6b09882d-01d2-499b-a15c-79bf12a6de16` | S5 terminal | 9 PASS；B0-004、F2-012、E5-009 BLOCKED |
| `cc28a2f9-ccd7-43b8-8e91-0b88879957e1` | S5 contract | PASS |
| `5ea41be9-4e12-46cb-8434-8d4da81a4760` | S5 negative-control | B0-003 FAIL（預期） |

- integration 19/19 PASS；unit + contract 897 PASS。

### 2.2 試用版改動後的回歸 candidate `fcc18d9992205d394af1c7b0c38e5c3884e6abfe`（2026-12-14）
- 目的：確認 ADR-0017 試用版對 env-up / compose / lib.sh 的改動沒有影響驗收環境 ccs1。
- Gate `artifacts/command-center/S5/fcc18d99…/gate-20261214T072408Z.json` → **NO-GO**，`failed_case_ids` 為空。
  **唯一原因**：e2e run `4480d69e-8cf2-4798-9aad-eebcb77a6194` 執行到一半時主機重開機，留下沒有 manifest 的 run 目錄，
  gate 判定為 crashed/incomplete run（`evidence_errors`）。照 SPEC §10，當掉的 run 照實保留、不刪除，所以此 candidate 的 S5 gate 會一直是 NO-GO。
  重開機後在同一 commit 重建 ccs1 並重跑 e2e，結果與 8c766112 相同。

| Run | Suite | 結果 |
|---|---|---|
| `4480d69e-8cf2-4798-9aad-eebcb77a6194` | S5 e2e | 主機重開機中斷（沒有 manifest，保留） |
| `064f47f2-be28-4476-8cf1-02d1b69a143c` | S5 e2e | 35/35 PASS（重開機後重跑） |
| `29b27314-b20d-4d1b-8fe0-9ef05c71b89c` | S5 terminal | 9 PASS；B0-004、F2-012、E5-009 BLOCKED |
| `094df8aa-f8a1-4ce3-acb2-e801db0315ef` | S5 contract | PASS |
| `ae8402fa-9175-48af-b739-0901b3dc3301` | S5 negative-control | B0-003 FAIL（預期） |

- integration 19/19 PASS。結論：試用版的改動沒有改變任何驗收結果；下一個 S5 gate 要在新的 candidate 上重跑。

## 3. 案例狀態
| 案例 | 狀態 | 說明 |
|---|---|---|
| E5-001 | PASS（dcf7ede5） | 目錄、覆蓋、追溯 |
| E5-002 | PASS（dcf7ede5） | 成功/失敗影片、trace、截圖 |
| E5-003 | PASS（dcf7ede5） | 缺證據 EVIDENCE_INCOMPLETE、偽造 PASS 被拒、agent 無法寫結果 |
| E5-004 | PASS（a7575b60） | gate 變異（錯 SHA、缺 case、skip、假簽章、改 metadata）；現有 gate 已具備，沒有 RED |
| E5-005 | PASS（dcf7ede5） | 重跑白名單、新 run ID、舊歷史保留 |
| E5-006 | PASS（dcf7ede5） | RED/GREEN/fix 追溯（本專案真實缺陷歷史） |
| E5-007 | **未做** | 解除 FLAKY 需「之後的 candidate」連續 3 次乾淨 pass，單一測試執行無法產生新 commit；FLAKY 判定與 gate 的 mixed-results 檢查已有 unit/既有 gate 覆蓋 |
| E5-008 | PASS（dcf7ede5） | 跨專案 404 + audit、XSS 檔案只能下載 |
| E5-009 | **BLOCKED（部分）** | 80%/95% 告警、required 證據照存、audit 已驗；「95% 阻擋 gate」要改 gate，SPEC §6.2 需 owner + independent reviewer |
| E5-010 | PASS（dcf7ede5） | 只刪過期、無 hold、非待核准的證據；歷史保留；audit |

## 4. RED 證據與強度（照實揭露）
- S5 RED 在舊 image `1888999b`（無 migration 0008）上執行：integration、E5 e2e 全部失敗，原因是 `engine.test_cases` 不存在 → **依賴缺失型 RED（弱）**。
  Log：scratchpad `s5-red-integration.log`、`s5-red-e2e.log`、`s5-red-terminal.log`。不是透過 run-suite 產生（run-suite 只接受 HEAD 建置的 image），不具 gate 資格。
- 強 RED：
  - unit：`test_s5_catalog.py`、`test_s5_evidence.py`、`test_s5_intake.py` 先於實作 commit。
  - E5-008 在 `31a6aaeb`（run `ee1d0b26`）：被拒的跨專案讀取沒有 audit（received 0）→ 修正 `c92a394b`。
- Test Center UI（7821f17b）比它的 e2e spec 早寫，已揭露。

## 5. 正式執行中發現並修正的缺陷
| 缺陷 | RED | 修正 |
|---|---|---|
| 被拒的證據讀取（404/410/409）audit 隨 rollback 消失 | E5-008，run `ee1d0b26` | `c92a394b`：先 commit audit 再回錯誤 |
| 已索引的 run 連到新專案時沒檢查 quota | E5-009 smoke | `6f19937b` |
| 缺件 run 被整個拒絕，Test Center 看不到缺什麼 | unit `test_s5_intake.py` | `2d85f913`：簽章對 → EVIDENCE_INCOMPLETE + 缺件明細 |

## 5.1 獨立 review（2026-12-14，唯讀 agent）
沒有發現跨專案外洩、IDOR、path traversal、shell/SQL injection、XSS。處理結果：

| # | 發現 | 處理 |
|---|---|---|
| 1 高 | verifier 的 case 層級問題（零斷言、影片無法解碼、引用不存在的 evidence、case 不在 catalog）不會讓該 case 的 PASS 降級 | 已修，有 unit RED |
| 2 中高 | 95% 拒收時 critical attention 隨 rollback 消失 | 已修（rollback 後另開 transaction 記 attention + audit）；目前 catalog 沒有 optional case，觸發不了，**沒有 RED** |
| 3 中 | 同一 run 內同 case 先 FAIL 後 PASS 被合併成 PASS | 已修：標 FLAKY，有 unit RED |
| 4 中 | FLAKY 未解除前，失敗證據可能被過期刪除 | 已修：cleanup 跳過仍 FLAKY 的 case，有 unit RED |
| 5 中 | rerun job 卡在 running 沒有回收；產出前 `GET /test-runs/{id}` 回 404 | **未修**，列為已知限制 |
| 6 低 | retention 刪檔與同 sha 的 import 競態 | 未修（只由 admin 觸發），已知限制 |
| 7 低 | 95% 時 optional 證據跟著 required run 一起存 | 已修（只存 required case 與 run 層級檔案），沒有 RED |
| 8 低 | rerun 產生的 run 被當 gate 證據保留 365 天 | 已修，沒有 RED |
| 9 低 | 每次 Range 都重算整檔 hash | 未修：契約要求每次讀取都驗 hash |
| 10 低 | 檔案無法讀取時 import 直接 traceback | 已修：記為 unreadable，有 unit RED |
| 11 低 | FLAKY 判定依使用者可見的歷史，不同人看到的可能不同 | 未修：權限隔離的取捨，待 owner 決定 |

## 6. 已揭露的測試修改（沒有移除或放寬斷言）
- `3a3a10ba`：integration 測試在首次執行前改成凍結契約的形狀。
- `dcdb8b3a`：fixture 只取通過現行 verifier 的 run；E5-005 改用 C1-007；integration 的 PLANNED 範例改 G4-001（E5-001 已登錄）；E5-009 quota 以不重複的 blob 計算。
- `20440b72`：E5-003 偽造來源改用含非 PASS 結果的 run，並斷言偽造確實改到結果（更嚴格）；E5-005 讓 worker 處理到自己的 job 為止（worker 依設計先處理最舊的 job）。
- `0adbdc1f`：fixture 跳過舊 manifest schema 的 run（主機上 10 個早期 S0 run）。

## 7. 需要 owner 決定或核准
- ADR-0016、OpenAPI draft.8（新增 `/test-catalog`、`/test-catalog/{caseId}`、`/test-runs/{runId}/evidence-items`，不破壞）。
- retention 30/90/365 天、quota 預設 10 GiB（待公司 data policy）。
- E5-009「95% 阻擋 gate」的 gate 修改（§6.2）。
- E5-007 的驗收方式（例如以真實的後續 candidate 歷史分次驗收）。

## 8. 已知限制
- env 只開放 `fake`；sandbox/live 回 409 `env_unavailable`（S4 的 D-02 sandbox GitLab 未就緒）。
- 重跑 worker 只能在 stack 目前的 commit 執行；其他 commit 的 job 以 BLOCKED 結束。
- 過期刪除是永久的，S0 run 保留給 E5-010。

## 9. 下一步
- owner 核准上述事項；S1、S2 gate 解除後再做 S5 正式 gate。
- E5-007 驗收方式定案後補測試。
