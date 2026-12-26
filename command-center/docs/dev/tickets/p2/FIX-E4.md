# FIX-E4：E4（F4 AD 登入後端與測試 LDAP）審查後的修正單

## 使用者原話
> （2026-12-17）上面討論到的功能都要做 還要有地方可以輸入notion api key 讓某些文件可以上notion 歸檔
> （2026-12-26）全部開工 平行開幹

你是 E4 的原開發者。獨立審查的結果在 `docs/dev/reviews/P2-RE4.result.md`，請先完整讀過，再照 `docs/dev/P2-CONTRACT.md` §1 的工作方式（TDD、只改自己擁有的檔案、不 commit）處理下面每一項。五個後端包都已合併；整合者已經把 `ad_login.login`／`recheck` 接進 `auth.login` 與 `api/app.py` 的 `_user`、登入路由（見 `tests/unit/engine/test_auth_ad.py`）。

## 要修的
| 審查項 | 要做到 |
|---|---|
| 2（blocker） | 測試 LDAP 的 compose overlay 要能 build：build context 與 Dockerfile 路徑以「第一個 compose 檔所在目錄（`deploy/s1`）」為基準寫對。用測試固定路徑真的存在。 |
| 5 | 搜尋被截斷（size limit、time limit、admin limit 等非完整成功的結果碼）→ 不當成唯一結果：登入拒絕、探測回 fail；`recheck` 要分辨「無法確認」（續用）與「確定不在或已停用」（撤銷）。 |
| 6 | 一次登入（查詢帳號 bind、搜尋、使用者 bind，含解析、連線、握手）共用一個以單調時鐘計算的截止時間，總共不超過設定的逾時（上限 10 秒）。 |
| 7 | 同一個 AD 帳號同時第一次登入：兩邊都要成功、只有一列。AD 改名時撞到剛建立的同名本機帳號：不可報 500、不可取得別人的列，保留舊名稱。 |
| 8 | 整合測試只清理自己建立的資料（追蹤本次建立的使用者 id），不動其他 AD 使用者與同名的本機帳號。 |
| 9 | 權限測試要真的送到請求：註冊測試用 agent 的方式要是 CLI 接受的（例如只有 `plan` 能力，或給一個測試專案）。另測「有效的管理員 cookie 同時帶 Bearer」。 |
| 11 | 測試不把密碼放進任何程序的參數列；失敗訊息只報欄位與筆數。 |
| 12 | D7-001 的斷言與 PostgreSQL 實際輸出的格式一致。 |
| 13 | 查詢帳號密碼檔的狀態判定與實際讀取用同一段程式：空檔是 `missing`；只去掉結尾的換行。 |
| ADR §2.6 | AD 使用者登入成功、還沒有綁定 Planka 身分、而且有 Email 時：找 Email 相同的 Planka 使用者，**剛好一位、而且那個 Planka 身分還沒被別的帳號綁定**才寫入 `engine.users.planka_user_id`；其他情況什麼都不做。Planka 的查詢要可注入（預設實作用 Engine 既有的 Planka client 與 service user）；Planka 查不到或回錯誤不可以讓登入失敗。這一項你可以改 `domain/ad_login.py`；需要 `auth.py` 或 `api/app.py` 多傳參數的話寫在回報，由整合者接。 |
| 表格 R10、R12 的測試缺口 | `L:340` 的恆真斷言改成有效的；探測的 audit 斷言只算這一次請求的那一筆。 |

## 整合者補充（建議）
- 審查項 1 已由整合者完成。審查項 3（NUL）、4（登入頻率限制用正規化後的名稱）、10（沒有任何授權的帳號看到的 `snapshot_version` 洩漏全域事件數）在 `auth.py`／`api/app.py`，由整合者處理，你不用做。
- slapd 與 ldap-utils 的套件版本由整合者在有網路的環境查到後鎖定。
- 你在回報 §8 第 9 點問的顯示名稱：**建議**有 `displayName` 就用它，沒有才用「名 姓」。
- 這次若有新的或改動的端點，把片段寫到 `.cc-dev/openapi.yaml`。
