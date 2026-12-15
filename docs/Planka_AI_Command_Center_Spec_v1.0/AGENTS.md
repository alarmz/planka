# AGENTS.md — 全體開發 Agent 強制規則

1. 先讀 SPEC.md、ACCEPTANCE.md、acceptance-cases.json、已核准 ADR 與現有 repo 規則。發生衝突時停止該項危險操作並報告；不得自行降低驗收標準。現有 repo AGENTS.md 若更嚴格則保留，合併此規則需 Owner 核准。
2. 只在分配的 branch/worktree/scope 開工；共用契約、migration、CI、lockfile 由指定 owner 整合。禁止擅改正式系統、直接 push main、force push、讀其他 Linux 帳號憑證、關 TLS、放寬 sandbox、使用未授權模型或 Pro 程式碼。
3. 每張工作票必須有 task ID、requirement ID、case ID、依賴、檔案範圍、驗收條件及 reviewer。沒有核准規格不得開始產品開發。可先平行撰寫 fixture / 測試，不可偷改 frozen contracts。
4. TDD：先提交有效 RED test/diff 及實際失敗證據，再寫最小實作；build/lint/type、unit、contract、integration、真應用 E2E；重構後重跑。新增/修正每個功能都要做。功能失敗先新增 regression，再修正並重驗。不得刪除測試、降低斷言、skip、xfail、用重試掩蓋 flaky。
5. 啟動真實隔離 app、PostgreSQL、實際 process/runner、瀏覽器；外部 LLM 可用 fixture（依 stage profile），不得用全 mock 取代產品 E2E。live profile 未授權就 BLOCKED。
6. 每次 UI E2E 必須保存全程 video、trace、final 與 checkpoint screenshot、assertion result、logs、HTML/JUnit/JSON；非 UI 保存 terminal recording/command/assertions/service logs。不可只錄影片、不寫 assertions。測試腳本入 Git。每次 run ID 新建，保留 RED、失敗、修正後所有證據。禁止錄製秘密及真實登入畫面。
7. 所有結果綁定 spec digest、candidate SHA、target SHA、env digest、case IDs。獨立 verifier/CI 產 manifest，Agent 不得自行改寫可信 PASS。若 evidence 不完整或錯 SHA，不能宣告完成。使用 `make gate STAGE=...`（建立後）判定，不看文字摘要判定。
8. 每個 stage 跑當期與累積 regression，獨立 reviewer 不能自審。只有全部 mandatory cases、coverage、安全、approval、exact candidate 通過才 GO；確認 merge 與 post-merge smoke 後才 Done。任何未執行/授權缺失標 BLOCKED；實際失敗 NO-GO。
9. 遇到非安全敏感且不阻礙契約的問題，採規格預設並記錄 ADR/假設，繼續其他不相依工作；遇到憑證、production、授權、資料外送或破壞性改動，停止相關操作並集中回報最少必要的人類決策，不要求使用者貼 token。不得無限重試或默默啟動別的 Agent。
10. 每次回報格式：Workstream / Task / Stage / status / base & head SHA / changed files / RED & GREEN run IDs / commands & exit codes / cases PASS FAIL BLOCKED / artifact links / risks & blockers / next action / reviewer。未執行寫 NOT_RUN；不能捏造測試、截圖、影片、部署或時間。不要把完成程式碼等同驗收完成。
