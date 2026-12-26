# FIX-E5：E5（F5 匯入精靈後端）審查後的修正單

## 使用者原話
> （2026-12-17）上面討論到的功能都要做 還要有地方可以輸入notion api key 讓某些文件可以上notion 歸檔
> （2026-12-26）全部開工 平行開幹

你是 E5 的原開發者。獨立審查的結果在 `docs/dev/reviews/P2-RE5.result.md`，請先完整讀過，再照 `docs/dev/P2-CONTRACT.md` §1 的工作方式（TDD、只改自己擁有的檔案、不 commit）處理下面每一項。五個後端包現在都已合併在這個分支上（`board_factory`、`planning`、`users` 都是真的實作了）。

## 要修的
| 審查項 | 要做到 |
|---|---|
| 1（blocker） | 評估結果不保存也不回傳任何從 repo 檔案讀到的原文。測試指令只回固定白名單裡的工具名稱（例如 `pytest`）與「有／沒有」。migration 0026 撤掉唯讀角色對整張表的 SELECT，只開放不含 repo 內容的欄位。測試：CI 檔的測試指令帶著像密碼的參數 → 回應、資料庫、唯讀角色都看不到那個值。 |
| 2（blocker） | `import-repo.sh`：不在來源 repo 裡執行 push。改成在乾淨的暫存 bare repo、不讀使用者與系統的 git 設定（`GIT_CONFIG_GLOBAL=/dev/null`、`GIT_CONFIG_NOSYSTEM=1`）、目的地用完整固定的 sandbox HTTPS 網址、認證只對那個主機有效、不跟隨轉址、不執行 hook；子程序不繼承整份環境。明確指定但不認得的 stage 要拒絕（不可改成 S1）。補離線測試：來源 repo 設了 `url.*.insteadOf` 或 `pushurl` 時，實際推送的目的地仍是 sandbox（或拒絕）。 |
| 3 | 讀取（清單、單筆）每次都重查呼叫者**現在**的資格：發起人失去 `project_creator`／`repo_admin` 且對該專案沒有授權 → 404。只有 `fleet_admin` 的人打開別人的匯入時，只拿到完成第 6 步需要的欄位（專案名稱、agent 清單與缺少的能力、第 6 步狀態），沒有成員、repo 路徑、評估內容。 |
| 4 | 新端點 `GET /imports/targets`：`project_creator` 或 `repo_admin` 可以列出可選的 repo target（只回選擇需要的欄位與是否可選、不可選的原因）。整合測試從「不知道 target id 的新 `project_creator`」開始。 |
| 6 | 選既有看板：呼叫者必須是那個 Planka 看板的成員且有編輯權（用呼叫者在 `engine.users.planka_user_id` 綁定的 Planka 身分，透過 service user 讀看板成員判斷）；沒綁定 Planka 身分、不是成員、看板不存在、service user 看不到 → 一律同一個 409 回應，不能分辨。欄位對應的形狀錯誤（400）要在碰看板之前就回。 |
| 7 | 第 7 步選「請 AI 起草」之後的狀態要反映真實進度：已請求／規劃中／失敗／草稿已建立（讀 E3 的 proposal 狀態）。只有草稿已建立才算完成。專案沒有可接規劃工作的 `plan` agent 時要提示。失敗後可以重新請求，也可以改選「我自己寫」。整合測試要有一個 `plan` agent 實際領取、交回，並確認草稿版本與作者。 |
| 8 | 評估：保存前重新確認 target 的檢查結果與版本仍然有效，過期就丟掉這次結果並回 409；較早發出的評估不可以覆蓋較新的。 |
| 9 | 缺少能力的計算只算**可接工**的 agent（沿用 `domain/fleet.py` 的判斷）；回傳把「已指派」與「可接工」分開。 |
| 10 | 兩筆匯入搶同一個既有看板 → 第二筆 409，不是 500。 |
| 11 | 未合併 MR 數要是真的總數（讀 GitLab 的總數標頭或翻頁）。匯入清單加游標分頁。 |
| 12 | 測試指令偵測不把註解當成指令。 |
| 表格裡各條的測試缺口 | 照審查表格補：開始後檢查失效、新增另一位 owner 與改角色、停用 agent 後重讀、R8 整合測試要能分辨固定假 ID。 |

## 整合者補充（建議）
- 審查項 5（Planka 建到一半失敗後重跑會重建看板）在 E3 的 `board_factory`，不是你的檔案，會放進 E3 的修正單。你這邊不用處理。
- 「待確認」第一點（`repo_check` 把 main 受保護與有 CI 都算進「檢查通過」，所以沒有 CI 的 repo 連第 1 步都過不了，與 ADR-0024 §2.1「評估項目不合格不擋匯入」矛盾）：**建議**第 1 步改成「檢查有執行過，而且連線、認證、專案存在這幾項通過」就可以選；`main` 未受保護、沒有 CI 這類項目不擋第 1–3、5–7 步，只讓第 4 步（綁 repo，仍然走 `repos.bind(require_check=True)`）維持被擋，並把原因顯示在第 4 步。哪些檢查項目算「連線類」請讀 `domain/repo_check.py` 決定並寫在回報。`domain/repos.py`、`repo_check.py` 不要改。
- 「待確認」第二點：第 5、6 步維持只增不減，回應裡加一個欄位明講「這一步只新增，不會移除」，讓畫面不會做成整份取代。
- migration 與 OpenAPI 已併入。這次新增或改動的端點，把片段寫到 `.cc-dev/openapi.yaml`（只寫新增或改動的 path 與 schema）。
