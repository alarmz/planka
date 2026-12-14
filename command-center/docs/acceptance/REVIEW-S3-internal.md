# S3 內部程式審查與修正追蹤（2026-12-14）

- 審查對象：`cc/s3-card-notes` @ `93153fb6`（ADR-0013 + 卡片回寫 v1）。
- 審查者：三個只讀的 Claude subagent，分別負責 Engine 核心、安全與 RBAC、runner/web/證據工具；只做靜態閱讀。
- **這不是 gate 要求的獨立審查。** D-05 要求跨 provider（Codex 身份）的 reviewer，這次不能用來把 gate 標成 GO。
- 主 session 逐條對照程式碼核對過：✔ 表示已核對、確實成立；○ 表示尚未核對。
- 修正一律照 TDD 進行：先 RED，再修，最後跑正式驗收。

## 分級

| # | 來源 | 等級 | 核對 | 問題 | 修正批次 |
|---|---|---|---|---|---|
| E1 | core | critical | ✔ | WAIT_APPROVAL→hold→ready 繞過核准即可派工 | 1 |
| R1 | runner | critical | ✔ | Engine 回 5xx 時 runner 丟下仍在跑的 provider，沒有停止它，也沒有回報 | 1 |
| S2 | security | major | ✔ | 四眼原則：operator 可核准自己的任務（SPEC §3.1：核准者是 owner，且不得自審） | 2 |
| S1 | security | major | ✔ | 在 Planka 拖到 Ready 時，不檢查拖曳者在 CC 的權限 | 2 |
| S3 | security | major | ✔ | operator 可 resolve、viewer 可 ack 專案 attention | 2 |
| S4 | security | major | ○ | 經由共用 agent 的 attention 洩漏其他專案的資料 | 2 |
| S5 | security | major | ✔ | 無法停用使用者，也無法撤銷 session | 3 |
| S6 | security | major | ○ | cookie 沒有 Secure 屬性、沒有 CSRF 防護；卡片留言的連結形成攻擊鏈 | 3 |
| E2 | core | major | ✔ | LEASED 取消後，ACK 時 CANCEL_REQUESTED→RUNNING 失敗，永遠到不了 CANCELED | 1 |
| E3 | core | major | ✔ | 審查/驗證回報 tree_clear=false 時任務卡死 | 1 |
| E4 | core | major | ○ | 審查/驗證的 lease 遺失後被送回 dev；暫時性失敗直接進 NEEDS_ATTENTION | 4 |
| E5 | core | major | ○ | 舊 attempt 未確認停止前，同一 agent 又領到新工作；RECOVERY_PENDING 沒有逾時 | 4 |
| E6 | core | major | ○ | events 只驗 epoch，沒驗 fencing token | 4 |
| E7 | core | major | ○ | git merge 已寫入，DB 交易卻失敗時沒有對帳 | 4 |
| E8 | core | major | ○ | BLOCKED 自動放行與派工時跳過 spec gate | 4 |
| R2 | runner | major | ○ | 用 setsid 脫離的子程序看不到，tree_clear 誤報為乾淨 | 5 |
| R3 | runner | major | ✔ | untouched 檢查可用 skip-worktree、exclude、fsmonitor 繞過 | 5 |
| R4 | runner | major | ○ | provider 可讀到 runner 的 bearer token | 5 |
| R5 | runner | major | ○ | 脫敏規則漏掉 JSON key、帶前綴的環境變數、PEM | 5 |
| R6 | evidence | major | ○ | 刪除或搬移 run 資料夾就能讓 gate 判 GO | 6 |
| R7 | evidence | major | ○ | verifier 沒把 JUnit/JSON 結果和 exit code 交叉比對 | 6 |
| R8 | evidence | major | ○ | approvals/reviews 檔案同一個 Unix 帳號就能改 | 6（需 owner 決定簽章方式） |
| R9 | evidence | major | ○ | S3 E2E 額外開的頁面沒掛 console guard | 6 |
| E9–E15、S7–S15、R10–R13 | | minor | ○ | 詳見審查原文（含 git_local `diff-tree` 沒加 `-z` 而被引號繞過，E11 和 S9 是同一條，✔） | 7 |

## 本次另外發現（來自正式 E2E）
- 正式 GREEN 驗收 `fd3af505`（`de62c4f3`）：F2-005、P3-004、P3-006 FAIL，原因是 `attempts.base_sha` 欄位從未建立，有綁 repo 的專案每次 claim 都回 500。
- 已修：RED 測試 `489e124f`、migration 0006 `7ba04971`。
