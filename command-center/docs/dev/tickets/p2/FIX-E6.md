# FIX-E6：E6（F6 Notion 歸檔後端）審查後的修正單

## 使用者原話
> （2026-12-17）上面討論到的功能都要做 還要有地方可以輸入notion api key 讓某些文件可以上notion 歸檔
> （2026-12-26）全部開工 平行開幹

你是 E6 的原開發者。獨立審查的結果在 `docs/dev/reviews/P2-RE6.result.md`，請先完整讀過，再照 `docs/dev/P2-CONTRACT.md` §1 的工作方式（TDD、只改自己擁有的檔案、不 commit）處理下面每一項。五個後端包現在都已合併在這個分支上。

## 要修的
| 審查項 | 要做到 |
|---|---|
| M1 | `master.key` 與 `notion/token` 的權限規則改成與 `domain/repos.py` 的既有 secret 一致：只拒絕 other 可存取（群組可讀是這個部署的掛載方式）。同步改測試。掛載與產生金鑰由整合者做（見下）。 |
| M2 | TLS 檢查：`CC_PUBLIC_URL` 是 `https://…` 時，要求這次請求是 https（含受信任代理轉來的 scheme）；`CC_PUBLIC_URL` 未設定或是 loopback 的 `http://127.0.0.1…`／`http://localhost…`（本機測試 stack）時放行。`DELETE` 不受 TLS 檢查。真實模式（非假 Notion）的這幾個分支要有單元測試。 |
| M3 | ADR 目錄改由環境變數 `CC_ADR_DIR` 決定（未設定時維持現在的相對路徑）；目錄不存在時 `GET …/notion/adrs` 與 ADR 的 preview／archive 回清楚的錯誤（不是空清單、不是 404 找不到文件）。映像檔加入 `docs/adr` 由整合者做。 |
| M4 | 目的地是資料庫時：儲存設定時讀取該資料庫的欄位，title 欄以型別找（不靠名稱），其餘六欄缺少或型別不符 → 409 並列出缺少的欄位名稱與應有型別。不自動改使用者的資料庫。假 Notion 要能回資料庫結構，讓這條有測試。 |
| M5 | 更新時 Notion 回 404 或頁面已封存 → 清掉記錄的 page id、改走建立新頁。 |
| M6 | N7-R2 的測試要在「沒加密就存」時失敗：直接比對 `ciphertext` 位元組不含 key；並斷言唯讀角色讀不到 `engine.integration_secrets`。 |
| m1 | 自動歸檔的游標不論有沒有符合的事件都往前推。 |
| m2 | 只有 `enabled` 由關轉開或目的地變更時才重設 `since`。 |
| m3 | 秘密掃描命中時回傳規則名稱與行號（不回命中的值）；`名稱: 值` 規則要求值看起來像憑證（長度與字元集），不要把一般敘述文字擋掉。`docs/adr` 裡目前的 ADR 不應該被誤擋（ADR-0025 自己要能歸檔）——用測試固定幾份。 |
| m4 | 401 → 憑證標成無效並立即 `failed`；400／403／404 不重試、立即 `failed` 並帶清楚訊息。只有 429、5xx、逾時才退避重試。 |
| m5 | 重送成功後把同一個 dedup key 的 attention 解除。 |
| m6 | 有檔案 token 時 `DELETE credential` 回 409，訊息說明要從伺服器移除檔案。 |
| m7 | 只有帶 `confirm` 的請求沿用預覽的時間；其餘用現在時間。 |
| m9 | Notion 回應形狀不對 → 502，不是 500。 |
| m11 | 補測試：agent token 打每個端點 401／403；`test_registered_routes` 標的每一條要有真的會失敗的斷言（否則拿掉那些標號）；N7-R4 整合測試要驗證檔案的 key 真的被用到。 |
| 待確認 1 | 分段同時滿足「不超過 2,000 個 code point」與「不超過 2,000 個 UTF-16 code unit」。 |
| 待確認 6 | `CC_PUBLIC_URL` 未設定時不送相對路徑：連結欄位省略。 |

## 整合者補充（建議）
- m8（`test_run_links` 的 trigger）：接受，不用改。
- m10（建頁成功但回應遺失會重複建頁）：不處理，在回報的「已知限制」保留這一條即可。
- 待確認 3（AD 帳號的 `repo_admin` 無法重新輸入密碼）：這次維持拒絕，但訊息要說明「這個動作需要本機帳號」。
- 待確認 5（換成另一個整合的 key）：不處理。
- 整合者會做的事（你不用做）：s1 compose 掛載 `CC_SECRETS_DIR`、`env-up.sh` 產生 `master.key`、映像檔加入 `docs/adr` 並設 `CC_ADR_DIR`、假 Notion 在測試 stack 的接線（engine 容器要連得到）。為了最後一項，請讓 `python -m cc_testkit.fake_notion` 可以用參數或環境變數指定綁定的位址與埠（預設維持 127.0.0.1:9900）。
- migration 的 `revision`／`down_revision` 已改成 `0027`／`0026`；OpenAPI 已併入。這次若有新的或改動的端點，把片段寫到 `.cc-dev/openapi.yaml`（只寫新增或改動的 path 與 schema）。
