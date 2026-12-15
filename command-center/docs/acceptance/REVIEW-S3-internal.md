# S3 內部程式審查與修正追蹤（2026-12-14）

- 審查對象：`cc/s3-card-notes` @ `93153fb6`（ADR-0013 + 卡片回寫 v1）。
- 審查者：三個只讀的 Claude subagent，分別負責 Engine 核心、安全與 RBAC、runner/web/證據工具；只做靜態閱讀。
- **這不是 gate 要求的獨立審查。** D-05 要求跨 provider（Codex 身份）的 reviewer，這次不能用來把 gate 標成 GO。
- 主 session 逐條對照程式碼核對過：✔ 表示已核對、確實成立；○ 表示尚未核對。
- 修正一律照 TDD 進行：先 RED，再修，最後跑正式驗收。

## 分級與處理狀態

狀態欄位：
- `已修`：RED 與修正都已 commit，但還沒在正式 stack 上驗證（integration/正式驗收待跑）。
- `待 owner`：依規格需要 owner 決定或核准。
- `未處理`：照批次排定，尚未動工。

| # | 來源 | 等級 | 核對 | 問題 | 狀態 / commit |
|---|---|---|---|---|---|
| E1 | core | critical | ✔ | WAIT_APPROVAL→hold→ready 繞過核准即可派工 | 已修 `be36d3e5`→`d87d78e1` |
| R1 | runner | critical | ✔ | Engine 5xx 時 runner 丟下 provider | 已修 `be36d3e5`→`d87d78e1` |
| S2 | security | major | ✔ | 四眼原則：operator 可核准自己的任務 | 已修 `80d67f72`→`b3086965`（測試輔助，已揭露）、`d8127adf` |
| S1 | security | major | ✔ | Planka 拖到 Ready 不檢查 CC 權限 | 已修 `80d67f72`→`d8127adf` |
| S3 | security | major | ✔ | operator 可 resolve、viewer 可 ack | 已修 `80d67f72`→`d8127adf` |
| S4 | security | major | ✔ | 共用 agent 洩漏其他專案的 attention | 已修 `80d67f72`→`d8127adf` |
| S5 | security | major | ✔ | 無法撤銷 session | 已修 `b4e53cf0`→`61b660ad` |
| S6 | security | major | ✔ | cookie 沒有 Secure／CSRF 攻擊鏈 | CSRF 已修（S10）；Secure 屬性待 TLS（S6 stage） |
| E2 | core | major | ✔ | LEASED 取消到不了 CANCELED | 已修 `be36d3e5`→`d87d78e1` |
| E3 | core | major | ✔ | 審查 tree_clear=false 卡死 | 已修 `be36d3e5`→`d87d78e1` |
| E4 | core | major | ✔ | 審查/驗證 lease 遺失被送回 dev | 已修 `7e50d8bb`→`6d17216f`（狀態機變更，ADR-0015 §9） |
| E5 | core | major | ✔ | 未確認停止的 agent 又領到新工作 | 已修 `447b8c55`→`c5842116` |
| E6 | core | major | ✔ | events 沒驗 fencing token | 已修 `447b8c55`→`c5842116`（**契約破壞性變更，待 owner 確認**） |
| E7 | core | major | ✔ | merge 後 DB 交易失敗時沒有對帳 | 已修：RED `4f999035`（integration：已合併仍能 cancel，回 200 CANCELED）；修正見 ADR-0015 §10 |
| E8 | core | major | ✔ | 派工和自動放行時跳過 spec gate | 已修 `c7a051d6`→`a87915a0` |
| R2 | runner | major | ○ | setsid 脫離的子程序看不到 | 未處理（要靠 cgroup/systemd，屬 S6 的 live sandbox） |
| R3 | runner | major | ✔ | untouched 檢查可被繞過 | 已修 `600b219c`/`914f63da`→`4843f0ed` |
| R4 | runner | major | ○ | provider 讀得到 runner token | 未處理（provider 要用不同 uid，屬 S6 部署） |
| R5 | runner | major | ✔ | 脫敏漏洞 | 已修 `600b219c`/`914f63da`→`4843f0ed` |
| R6 | evidence | major | ○ | 刪除或搬移 run 資料夾就能讓 gate 判 GO | **待 owner**（SPEC §6.2：verifier 變更須 owner + independent reviewer 核准） |
| R7 | evidence | major | ○ | verifier 沒交叉比對 JUnit 與 exit code | **待 owner**（同上） |
| R8 | evidence | major | ○ | approvals/reviews 沒簽章 | **待 owner**（同上；ADR-0006 已列為已知限制） |
| R9 | evidence | major | ✔ | S3 額外開的頁面沒掛 console guard | 已修 `e558a118`（加嚴測試） |
| S7 | security | minor | ✔ | cardDelete 不回查 Planka | 已修 `b4e53cf0`→`61b660ad` |
| S9/E11 | security/core | minor | ✔ | diff-tree 引號繞過受保護路徑 | 已修 `b4e53cf0`→`61b660ad` |
| S10 | security | minor | ✔ | 沒有 CSP 與 Origin 檢查 | 已修 `b4e53cf0`→`61b660ad` |
| R11 | runner | minor | ✔ | 正常結束後才收到取消，成果被丟棄 | 不算缺陷：任務已是 CANCEL_REQUESTED，依規格取消優先 |
| R12 | runner | minor | ✔ | 準備 workspace 時沒有 heartbeat | 已修 `3a6d5753`→`ca97fb3b` |
| E9, E10, E12–E15, S8, S11–S15, R10, R13 | | minor | ○ | 詳見審查原文 | 未處理 |

## 本次另外發現（來自正式 E2E）
- 正式 GREEN 驗收 `fd3af505`（`de62c4f3`）：F2-005、P3-004、P3-006 FAIL，原因是 `attempts.base_sha` 欄位從未建立，有綁 repo 的專案每次 claim 都回 500。
- 已修：RED 測試 `489e124f`、migration 0006 `7ba04971`。
