# FIX-E4B｜P2 E4 AD 後端第二輪修正

分支 `cc/p2-fix-e4b`，base 與 HEAD 同為 `7d9ea46c5dc07566ec6b7ca2be1685096a538388`。未 commit。依 P2-VA、P2-CONTRACT §1、ADR-0023 與 PHASE2-SUMMARY 執行。此次票沒有另列整合者補充，已參照 FIX-E4 補充。工作樹根目錄無 AGENTS.md，已讀規格目錄內的版本。

## 驗收與測試

每項先測舊行為失敗再修正。執行紀錄依 #6、#7、#8、#11 標示於 [RED.txt](RED.txt) 和 [GREEN.txt](GREEN.txt)。未刪測試、放寬斷言或跳過案例。

| P2-VA | 測試及結果 | 行為 |
| --- | --- | --- |
| #6 | `test_e4b_6_settings_cached_until_environment_changes` 通過 | 鎖內快取最近一份相關環境值，含無效結果。連續相同設定只警告一次，值改變就重算。不快取密碼檔內容。 |
| #7 | `test_e4b_7_one_lookup_per_period_even_on_failure`、`test_e4b_7_stale_due_read_loses_claim` 通過 | 先判斷到期，再以短交易條件 UPDATE RETURNING 取得本輪資格。另一個請求即使已讀到到期也不重查。離線和截斷均續用，下一週期確認不存在才撤銷。 |
| #8 | `test_e4b_8_retry_miss_after_period` 通過 | 預設 3600 秒，Engine 環境變數 `CC_AD_PLANKA_RETRY_S` 接受正整數，無效值回預設。兩個既有後續登入測試將假時鐘向前推一小時，保留全部斷言，驗證到期仍能綁定且查詢早於鎖定。 |
| #11 | `test_e4b_11_ldap_up_rollback`、`test_e4b_11_preparation_failure_stays_off` 通過 | 假 Compose 驗證兩種啟動失敗與成功。失敗移除旗標、移除 LDAP、關閉 overlay 重啟 Engine，非零退出，僅給固定排錯指引。準備階段隨機值產生失敗不寫入新環境檔。 |
| #9 | 依票不處理 | AD 離線時 503／401 可區分帳號來源。 |

## 改動與交接

- `engine/cc_engine/domain/ad.py`、`engine/cc_engine/domain/ad_login.py`、`scripts/ldap-up.sh`、`tests/unit/engine/test_ad.py`、`tests/unit/engine/test_ad_login.py`。API 請求、回應、端點及資料庫結構均不變，無 OpenAPI 片段。
- #7 依現行 Engine 使用同一個 `CC_ENGINE_DB_DSN`，僅到期時額外開連線，先提交時間戳以免持鎖等 LDAP。程序中斷仍等下一週期重試。撤銷沿用呼叫端交易。請整合者驗證 PostgreSQL 真實併發與 D7-004。
- #8 使用程序內單調時鐘，以 objectGUID 和正規化 Email 記錄無匹配、多筆或查詢失敗，上限 4096 筆。避免更動 schema 或混用登入、AD 重查時間。各 worker 獨立，重啟、淘汰或 Email 改變可提前再查，並行首次查詢也可能重複。唯一匹配仍走原有寫入與稽核。未提高 service user 權限，P2-VA #3 的 Email 信任與唯一性風險仍待整合者決策。若需從 Compose 調整間隔，請整合者傳入上述環境變數。
- #11 若 Docker 本身無法清理，腳本仍嘗試每個步驟並提示修復後執行 `scripts/ldap-up.sh down`，此時無法保證實際容器狀態。整合測試與真實 Docker／LDAP **未執行**，由整合者在測試 stack 驗證。無新增 ADR 疑問。

## 本機驗證

- `PYTHONPATH=tools:engine:runner .venv/bin/pytest tests/unit/engine/test_ad*.py -q -p no:cacheprovider` 通過 193 項，exit 0。
- `.venv/bin/ruff check engine runner tools tests`、`.venv/bin/mypy`（130 檔）、`bash -n scripts/ldap-up.sh`、`git diff --check` 均 exit 0。
- 原始 `PYTHONPATH=tools:engine:runner .venv/bin/pytest tests/unit tests/contract -q -p no:cacheprovider` 在 SSE 測試出現兩個失敗，於 30% 停滯後中斷，exit 130。最小重現確認沙箱拒絕本機 socketpair.send（EPERM），asyncio 無法正常喚醒。沙箱外重跑申請遭拒。請整合者在正常環境重跑原命令。
- 補充全套驗證使用相同 PYTHONPATH 與 pytest 參數，經 Python 的 asyncio.DefaultEventLoopPolicy 在每個新迴圈以 call_later 每 10 ms 安排一次喚醒，再呼叫 pytest.main。無更動測試、跳過案例或變更逾時。**1859 通過，2 個 setup error，exit 1**。兩個 SSE 測試均通過。僅剩 `tests/unit/test_netproxy.py` 的 `test_forwards_when_healthy`、`test_partition_breaks_open_connections_and_refuses_new_ones_then_heals` 受本機 socket 權限 EPERM 阻擋。針對此限制再次申請完整測試亦遭拒。原始輸出見 [poll.txt](poll.txt) 與 GREEN.txt。測試期間新產生的 work/ 下 14 份 UUID 命名文件已移至 .cc-dev/test-generated-work/，原有 .venv 保持不變。
- 狀態為四項修正的單元測試通過，完整驗證受環境阻擋，待整合者複驗。原審查 P2-VA，未自行核准。
