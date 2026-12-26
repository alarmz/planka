# FIX-E7：E7（F7 帳號與權限後端）審查後的修正單

## 使用者原話
> （2026-12-26）全部開工 平行開幹

你是 E7 的原開發者。獨立審查的結果在 `docs/dev/reviews/P2-RE7.result.md`，請先完整讀過，再照 `docs/dev/P2-CONTRACT.md` §1 的工作方式（TDD、只改自己擁有的檔案、不 commit）處理下面每一項。

## 要修的
| 審查項 | 要做到 |
|---|---|
| M1 | 建立帳號的冪等摘要不含密碼（也不含由密碼算出的任何值）。 |
| M2 | 專案 owner 能用**完全相符的帳號名稱**查到要加的人：`GET /projects/{id}/members?username=<帳號>`，只回該使用者的 `user_id`、`username`、`display_name`、`version`、目前在這個專案的 `role`（沒有就是 null）；查不到回空清單。不做模糊搜尋。整合測試要從「owner 不知道對方 id」開始加人。 |
| m1 | 補整合測試：對唯一的 `user_admin` 用管理指令移除角色會被拒。 |
| m2 | `user_admin` 的寫入端點在取得鎖之後重新檢查操作者的權限（與成員寫入一致）。 |
| m3 | 「最後一位 owner」不把已停用的帳號算進去。 |
| m4 | `engine/cc_engine/adapters/planka/sync.py` 兩處認人的查詢加上「還沒換密碼的人不受理」。這個檔案為了這一項暫時交給你，只改這兩處。 |
| m5 | audit 不記 Email。 |
| m6 | 整合測試結束時刪掉它寫進各專案的測試授權。 |
| m7 | 登入時不在持有使用者列鎖的情況下做 scrypt。 |
| 表 3、10、11、12 的測試缺口 | 補上：換密碼的負面情況、顯示名稱與 Email 的搜尋、`default_grant` 建立／刪除的 audit、`expected_version` 過期的單元測試不可恆真。 |

## 整合者補充（建議）
- Q5：建立帳號時，名稱前後有空白回 400；與既有帳號只有大小寫不同回 409。既有帳號不動。
- Q1、Q2、Q3、Q4 這次不處理（Q1、Q2 要 owner 決定；Q3 等 AD 接上後量；Q4 是既有指令的行為）。
- 你回報的整合注意事項已處理：migration 的 `revision`／`down_revision` 已改成 `0024`／`0023`；OpenAPI 已併入 `contracts/openapi/engine-v1.yaml`。這次若有新的或改動的端點，照舊把片段寫到 `.cc-dev/openapi.yaml`（只寫新增或改動的 path）。
