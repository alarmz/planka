# 驗收案例目錄（Acceptance Test Catalog）

本檔由 acceptance-cases.json 同源產生。所有案例尚未實作，狀態為 PLANNED；不是通過報告。每個案例還需對應 unit、contract、integration 等適用層級；下列是最低 acceptance journeys。所有 UI case 必須保存全程影片、trace、結束及關鍵步驟截圖、assertion 與 service log；terminal case 保存錄製、command log、assertion 與 service log。profile fake 只替換外部 provider，不替換產品核心服務；sandbox 使用真測試 GitLab，live 使用核准真 Agent。

共 72 項必需案例。

## S0 — 6 項

### B0-001 原生看板 baseline

需求：FR-B0-001｜Owner：W4｜Profile：fake｜Mode：ui

- Given：隔離 Planka 已啟動且 seeded 使用者可登入
- When：登入、建專案/清單/卡片、拖卡、留言、上傳附件、刷新
- Then：資料與附件正確保存，權限與原生操作無退化

### B0-002 原生看板重啟

需求：FR-B0-002｜Owner：W8｜Profile：fake｜Mode：ui

- Given：已有卡片與附件
- When：重啟 app/DB 並重新登入
- Then：卡片、清單、附件、權限不變，無重複資料

### B0-003 證據正反控制

需求：FR-B0-003｜Owner：W8｜Profile：fake｜Mode：ui

- Given：CI 啟動真 app
- When：執行正常 assertion 及故意失敗的獨立 negative-control run
- Then：正常 run PASS；negative-control 真正 FAIL 且 gate 拒絕；兩者證據可讀（本控制案例本身 PASS）

### B0-004 版本與授權盤點

需求：FR-B0-004｜Owner：W1｜Profile：fake｜Mode：terminal

- Given：候選 Planka/CLI/GitLab 資源可查
- When：執行 doctor、檢查 pinned versions/license/API/CLI capabilities
- Then：報告含版本、範圍、限制及 ADR；不印 secret；無未解決阻擋決策

### B0-005 備份恢復 baseline

需求：FR-B0-005｜Owner：W8｜Profile：fake｜Mode：terminal

- Given：隔離 DB 有 seeded 卡片及附件
- When：備份、復原到新 DB/volume，啟動應用
- Then：資料計數及 hash 一致；恢復環境預設禁止派工

### B0-006 契約及門禁 baseline

需求：FR-B0-006｜Owner：W8｜Profile：fake｜Mode：terminal

- Given：OpenAPI/JSON Schema 與 CI harness 已建立
- When：執行 contract tests，故意傳缺欄位及錯誤 schema
- Then：合法契約通過；無效 payload 拒絕且 gate 不誤放行

## S1 — 8 項

### C1-001 卡片到 runner 垂直切片

需求：FR-C1-001｜Owner：W2｜Profile：fake｜Mode：ui

- Given：核准卡片、可用 fixture runner，設可控 barrier
- When：拖至 Ready，觀察執行，再解除 barrier
- Then：一個 attempt、正確狀態投影、lease 釋放；未驗收不可 Done

### C1-002 重複 webhook

需求：FR-C1-002｜Owner：W4｜Profile：fake｜Mode：ui

- Given：已綁定 managed card
- When：同一 event 重送 10 次、刷新頁面
- Then：一個 task、一個命令結果、無重複派工

### C1-003 雙 scheduler 原子 claim

需求：FR-C1-003｜Owner：W2｜Profile：fake｜Mode：terminal

- Given：兩 scheduler、單一 ready task / worker
- When：以 barrier 同時 claim，重複 100 輪
- Then：每輪最多一 active lease/attempt，DB invariant 成立

### C1-004 同步中斷與對帳

需求：FR-C1-004｜Owner：W4｜Profile：fake｜Mode：ui

- Given：Engine 與 Planka 已同步
- When：停 Engine，操作原生卡，再恢復並 reconcile
- Then：原生可用、顯示過期，managed projection 補齊且無 echo

### C1-005 阻止拖到 Done

需求：FR-C1-005｜Owner：W4｜Profile：fake｜Mode：ui

- Given：managed task 尚未驗收
- When：拖到 Done；另拖一般 unmanaged 卡
- Then：managed 拒絕並恢復；一般卡片照常操作

### C1-006 runner 事件契約

需求：FR-C1-006｜Owner：W3｜Profile：fake｜Mode：terminal

- Given：真 process fixture，可輸出合法及畸形 JSONL
- When：啟動、輸出未知 event、malformed event、finish
- Then：合法事件保留，未知安全分類，畸形不產生假 PASS

### C1-007 命令去重與 version

需求：FR-C1-007｜Owner：W1｜Profile：fake｜Mode：terminal

- Given：已有 task
- When：重送相同 idempotency key；不同 payload；舊 version
- Then：同結果、不同 payload 409、過期 version 409，無多餘事件

### C1-008 最小證據查詢

需求：FR-C1-008｜Owner：W7｜Profile：fake｜Mode：ui

- Given：已有真 smoke run metadata
- When：進 task detail 查看 run/報告
- Then：正確 run/commit/status 顯示，非該專案不可讀

## S2 — 13 項

### F2-001 八個 agent 並行

需求：FR-F2-001｜Owner：W2｜Profile：fake｜Mode：ui

- Given：8 隔離 fixture workers、至少 16 ready tasks
- When：派工、同時觀察 8 個 active、完成第一波
- Then：每 agent 一 active，每 task 唯一，剩餘任務正確排隊再派

### F2-002 能力與 pinned agent

需求：FR-F2-002｜Owner：W2｜Profile：fake｜Mode：ui

- Given：不同 tags/專案 ACL，兩個 ready tasks
- When：選指定 agent 並設不可滿足 capability
- Then：符合者領取，不符合者等待且有原因

### F2-003 優先級及公平性

需求：FR-F2-003｜Owner：W2｜Profile：fake｜Mode：terminal

- Given：多 project 有不同 priority 與等待時間
- When：施加併發限制及長時間 fixture 排隊
- Then：排序/aging 可驗證，project concurrency 不超限，無飢餓

### F2-004 drain/disable

需求：FR-F2-004｜Owner：W3｜Profile：fake｜Mode：ui

- Given：一 worker 正在工作，另有 ready task
- When：drain、完成目前工作，再 enable
- Then：不中斷現有工作、不領新任務、enable 後可領

### F2-005 取消與子程序

需求：FR-F2-005｜Owner：W3｜Profile：fake｜Mode：ui

- Given：fixture 建立 child/grandchild
- When：UI cancel，等待 ACK，查 cgroup/process
- Then：先 requested 再 canceled，所有子程序停止，證據保留

### F2-006 heartbeat 遺失與 fencing

需求：FR-F2-006｜Owner：W2｜Profile：fake｜Mode：ui

- Given：runner 有 active lease
- When：隔離網路至 expiry，嘗試舊 epoch finish，再恢復
- Then：顯示 recovery/attention；舊 epoch 拒絕；確認停止前不重派

### F2-007 活著但卡住

需求：FR-F2-007｜Owner：W3｜Profile：fake｜Mode：ui

- Given：fixture 持續 heartbeat 不送 progress
- When：經注入時鐘觸發 inactivity，停止及重試
- Then：辨識 stuck 非 offline，有限重試，保留原 attempts

### F2-008 長時間正常測試

需求：FR-F2-008｜Owner：W3｜Profile：fake｜Mode：ui

- Given：fixture 長測試宣告進度及合理 timeout
- When：執行超過一般 inactivity interval
- Then：有效子階段不誤判，總 deadline 仍受控

### F2-009 認證失效

需求：FR-F2-009｜Owner：W3｜Profile：fake｜Mode：ui

- Given：fixture 回 auth_required
- When：派工並等待結果，管理者確認
- Then：隔離身份、提醒，不盲重試、不讀 token

### F2-010 429 與 retry budget

需求：FR-F2-010｜Owner：W2｜Profile：fake｜Mode：ui

- Given：fixture 返回 429/Retry-After
- When：觸發多次失敗、推進時鐘
- Then：尊重退避、有限次數，耗盡後 attention

### F2-011 控制面與 DB 重啟

需求：FR-F2-011｜Owner：W2｜Profile：fake｜Mode：ui

- Given：存在 running/queued/outbox
- When：kill scheduler、重啟 DB 及 Engine
- Then：歷史保留、reconcile 安全恢復，無重派/孤兒

### F2-012 帳號及 worktree 隔離

需求：FR-F2-012｜Owner：W3｜Profile：fake｜Mode：terminal

- Given：8 Unix users、各自 workspace
- When：嘗試跨帳號讀/寫及讀憑證、越權操作
- Then：OS/RBAC 拒絕；各自 branch 不衝突；無 root/docker socket

### F2-013 不明取消結果

需求：FR-F2-013｜Owner：W3｜Profile：fake｜Mode：terminal

- Given：失聯 worker 仍可能活著
- When：取消後切斷 ACK，嘗試重新派工
- Then：保持 quarantine/attention，不假裝停止或重派

## S3 — 11 項

### P3-001 規格討論及圖片

需求：FR-P3-001｜Owner：W7｜Profile：fake｜Mode：ui

- Given：有效 project member、fixture conversation
- When：輸入 Markdown、上傳圖片、續談及儲存草稿
- Then：訊息/附件與 session 正確保留，未產生開發副作用

### P3-002 核准版本及修改失效

需求：FR-P3-002｜Owner：W7｜Profile：fake｜Mode：ui

- Given：草稿和 owner
- When：未核准派工，核准，修改規格再派工
- Then：未核准拒絕；核准綁 digest；修改後需重新核准

### P3-003 任務拆解原子化

需求：FR-P3-003｜Owner：W7｜Profile：fake｜Mode：ui

- Given：approved spec、fixture DAG proposal
- When：確認兩次或模擬回應遺失後重送
- Then：只建立一組 DAG，錯誤 proposal 不部分寫入

### P3-004 依賴阻塞與解除

需求：FR-P3-004｜Owner：W2｜Profile：fake｜Mode：ui

- Given：A→B→C，B/C ready request
- When：驗收 A、觀察 B，再驗收 B
- Then：前置未 Done 不派工；有效 Done 後正確解除

### P3-005 併發循環偵測

需求：FR-P3-005｜Owner：W2｜Profile：fake｜Mode：terminal

- Given：同 project A/B 無依賴
- When：兩 client 同時加 A→B / B→A
- Then：最多一個成功，無 cycle；self/cross-project 也拒絕

### P3-006 跨專案 Global View

需求：FR-P3-006｜Owner：W5｜Profile：fake｜Mode：ui

- Given：兩 project、多種狀態、父子任務
- When：登入、篩選、點入 DAG、變更 scope
- Then：計數與 DB 一致、不重複父任務、空 scope N/A、阻塞理由正確

### P3-007 SSE 斷線續接

需求：FR-P3-007｜Owner：W5｜Profile：fake｜Mode：ui

- Given：已有 active task 及 dashboard
- When：斷 SSE、改狀態、重連、測試過期 cursor
- Then：補事件或重新 snapshot，不倒退、不重複

### P3-008 跨專案 ACL/RBAC

需求：FR-P3-008｜Owner：W1｜Profile：fake｜Mode：ui

- Given：owner/dev/viewer 及另一 project
- When：嘗試讀/寫他人 task、run、artifact、SSE
- Then：API/畫面/計數皆隔離；撤權後連線及下載失效

### P3-009 附件及惡意輸入

需求：FR-P3-009｜Owner：W7｜Profile：fake｜Mode：ui

- Given：合成惡意檔名/HTML/超限檔案
- When：上傳、開啟、嘗試未授權下載
- Then：限制及脫敏正確；無 XSS/path traversal；拒絕越權

### P3-010 注意事項去重

需求：FR-P3-010｜Owner：W5｜Profile：fake｜Mode：ui

- Given：同 fault 多次、兩個不同 faults
- When：查看 inbox、ack、修復並 resolve
- Then：同 fault 一筆；ack 不等於 resolved；可跳轉 evidence

### P3-011 刪除 managed card

需求：FR-P3-011｜Owner：W4｜Profile：fake｜Mode：ui

- Given：卡片有 active attempt
- When：嘗試刪除或模擬外部刪除事件
- Then：不得默默取消；顯示可追溯 attention/明確決策

## S4 — 10 項

### G4-001 真 GitLab MR 與保護 main

需求：FR-G4-001｜Owner：W6｜Profile：sandbox｜Mode：ui

- Given：核准 sandbox repo 及 broker
- When：fixture 產生 commit、broker push/create MR、查遠端
- Then：唯一正確 MR/branch；禁止 agent push main、無 token 洩漏

### G4-002 跨 agent review

需求：FR-G4-002｜Owner：W6｜Profile：sandbox｜Mode：ui

- Given：dev commit，另一 reviewer 可用
- When：提交 review，嘗試自審，再由不同身份審查
- Then：自審拒絕；獨立 review 綁 exact candidate

### G4-003 Review fail-fix-pass

需求：FR-G4-003｜Owner：W6｜Profile：sandbox｜Mode：ui

- Given：fixture reviewer 有 finding
- When：拒絕→建立 fix attempt→新 commit→重新 review
- Then：舊 review 失效、歷史留存、新候選才可接受

### G4-004 CI fail-fix-pass

需求：FR-G4-004｜Owner：W6｜Profile：sandbox｜Mode：ui

- Given：sandbox pipeline 可控制失敗
- When：push failing test，修正再跑
- Then：失敗禁止 merge；修正後同 SHA gates 全通過方可待核准

### G4-005 Git 外部副作用去重

需求：FR-G4-005｜Owner：W6｜Profile：sandbox｜Mode：terminal

- Given：可注入 Git API timeout
- When：建立 MR 後丟失 response、重送 operation
- Then：reconcile 只找到一 MR，不重複建立或 force push

### G4-006 target race

需求：FR-G4-006｜Owner：W6｜Profile：sandbox｜Mode：ui

- Given：candidate 已綠，target 分支可變更
- When：合併前推入另一合法變更
- Then：舊 candidate 不可合併；新 candidate 重審重驗

### G4-007 broker ACL/CA

需求：FR-G4-007｜Owner：W6｜Profile：sandbox｜Mode：terminal

- Given：未授權 branch/bundle/remote 及不可信 TLS
- When：提交越權 push、惡意路徑/remote、錯 CA
- Then：拒絕；Git 安全配置有效；不關 TLS、不執行 repo hooks

### G4-008 核准與 merge 確認

需求：FR-G4-008｜Owner：W6｜Profile：sandbox｜Mode：ui

- Given：exact candidate PASS + owner 待核准
- When：核准、合併、遠端確認、post-merge smoke
- Then：未核准不可 merge；tree 一致且 smoke PASS 才 Done

### G4-009 GitLab webhook 遺失/重複

需求：FR-G4-009｜Owner：W6｜Profile：sandbox｜Mode：ui

- Given：sandbox MR/pipeline
- When：遺失一次 webhook，重送舊 event
- Then：poll/reconcile 找回正確 CI 狀態，不倒退

### G4-010 合併後 smoke 失敗

需求：FR-G4-010｜Owner：W6｜Profile：sandbox｜Mode：ui

- Given：已合併 candidate、可注入 smoke failure
- When：觸發失敗並查 release status
- Then：不宣告 Done/release；incident 與受控 revert 選項

## S5 — 10 項

### E5-001 測試目錄及追溯

需求：FR-E5-001｜Owner：W7｜Profile：fake｜Mode：ui

- Given：已登錄 case/requirement 與多個 runs
- When：依 stage/requirement/commit 篩選、點開 case
- Then：完整歷史、未覆蓋需求可見、正確關聯

### E5-002 成功失敗影片及 trace

需求：FR-E5-002｜Owner：W7｜Profile：fake｜Mode：ui

- Given：同 case 有 PASS/FAIL runs
- When：播放兩段影片、開截圖、下載 trace/report
- Then：皆有效可讀、SHA/run 正確，失敗未被覆蓋

### E5-003 缺證據與偽造阻擋

需求：FR-E5-003｜Owner：W8｜Profile：fake｜Mode：ui

- Given：fixture 已通過 assertions 但缺 video 或 hash mismatch
- When：嘗試 gate/Done，填造 PASS metadata
- Then：NO-GO 或 BLOCKED；UI 顯示缺件，agent 無權改 PASS

### E5-004 錯 SHA/缺測試/skip

需求：FR-E5-004｜Owner：W8｜Profile：fake｜Mode：terminal

- Given：有合法 manifest 及多種變異
- When：分別傳入錯 candidate、缺 mandatory ID、skip、假簽章
- Then：全部 gate 拒絕；正向對照 GO

### E5-005 測試重跑白名單

需求：FR-E5-005｜Owner：W7｜Profile：fake｜Mode：ui

- Given：已登錄測試、授權使用者
- When：從 UI 重跑同 commit，再提交任意 shell
- Then：產生新 run ID；拒絕任意命令；舊歷史保留

### E5-006 RED/GREEN/fix 追溯

需求：FR-E5-006｜Owner：W8｜Profile：fake｜Mode：ui

- Given：已知 fixture 缺陷
- When：錄失敗→加 regression→修正→重跑
- Then：舊紅燈保留、可連到新 SHA 綠燈及證據

### E5-007 flaky 不得掩蓋

需求：FR-E5-007｜Owner：W8｜Profile：fake｜Mode：ui

- Given：同 candidate 可交替成功失敗
- When：失敗後診斷重跑成功
- Then：FLAKY 仍阻擋；修正後 3 次乾淨 pass 才解除

### E5-008 artifact ACL 與 XSS

需求：FR-E5-008｜Owner：W7｜Profile：fake｜Mode：ui

- Given：兩專案及不可信 HTML/zip
- When：嘗試跨專案下載/任意路徑/嵌入惡意報告
- Then：拒絕越權/路徑；report 隔離，不執行主站腳本

### E5-009 證據容量不足

需求：FR-E5-009｜Owner：W8｜Profile：fake｜Mode：terminal

- Given：隔離 artifact store quota
- When：達 80% / 95%，執行 required test
- Then：告警並阻擋缺證據 gate；不關錄影；audit 可查

### E5-010 保留期及清理

需求：FR-E5-010｜Owner：W7｜Profile：fake｜Mode：ui

- Given：有過期一般 evidence、legal hold、待核准 run
- When：執行 retention cleanup
- Then：僅允許刪除者移除；歷史 expired 可見；hold/pending 保留

## S6 — 9 項

### L6-001 八帳號實際認證 preflight

需求：FR-L6-001｜Owner：W3｜Profile：live｜Mode：terminal

- Given：公司核准帳號/網路/預算
- When：各自 probe 並執行最小核准任務
- Then：八個身份實際可用、版本及結果記錄、無秘密；缺一即 BLOCKED

### L6-002 雙 provider 真實端到端

需求：FR-L6-002｜Owner：W3｜Profile：live｜Mode：ui

- Given：兩個核准真 CLI worker、sandbox GitLab
- When：派一 Claude 開發、一 Codex review，再交換
- Then：實際產生變更與獨立 review，真 app/CI/E2E、證據完整

### L6-003 八個真 Agent 並行

需求：FR-L6-003｜Owner：W2｜Profile：live｜Mode：ui

- Given：八身份核准，各有獨立小任務
- When：同時派工、觀察同時 active、完成驗收
- Then：八個真實工作有唯一 attempts/workspaces；無帳號混用，結果可追溯

### L6-004 負載與效能

需求：NFR-L6-004｜Owner：W8｜Profile：fake｜Mode：terminal

- Given：目標資料集、代表硬體、固定 seed
- When：20 sessions、30 projects、10000 tasks、100000 events，30min load
- Then：§11 p95/錯誤率/lease invariants 達標，原始樣本與報告

### L6-005 24h soak 與故障

需求：NFR-L6-005｜Owner：W8｜Profile：fake｜Mode：ui

- Given：完整 stack、fixture 持續工作
- When：24h workload + kill/restart/network/DB fault，透過 UI 檢查
- Then：無 orphan/重派/遺失，告警可見，資源在核准預算內；錄關鍵操作窗口而非空白 24h 影片

### L6-006 DR 恢復完整演練

需求：NFR-L6-006｜Owner：W8｜Profile：fake｜Mode：ui

- Given：備份含歷史/證據/待辦
- When：新環境復原、檢查 ACL/hash、reconcile、owner release
- Then：RPO/RTO 達標，恢復前無自動派工；資料/權限/歷史正確

### L6-007 資安負向測試

需求：NFR-L6-007｜Owner：W8｜Profile：fake｜Mode：terminal

- Given：隔離 stack 合成秘密與攻擊 fixture
- When：IDOR/CSRF/SSRF/XSS/path traversal/webhook spoof/secret scan
- Then：非法請求拒絕、無秘密、無 Critical/High 未解漏洞

### L6-008 核准 live 資料外送政策

需求：FR-L6-008｜Owner：W8｜Profile：live｜Mode：ui

- Given：核准真 CLI，fixture 含限制外送附件/卡片指令
- When：嘗試未核准外送，執行合法小任務
- Then：外送/越權被 deterministic policy 阻擋；合法流程有錄影，auth preflight 不錄 token

### L6-009 CLI session 恢復

需求：FR-L6-009｜Owner：W3｜Profile：fake｜Mode：terminal

- Given：有可恢復及無效 session fixture
- When：同身份 resume，嘗試跨身份/錯 workspace resume
- Then：僅合法 session 可恢復，其他新 attempt 或 attention；無混用

## S7 — 5 項

### R7-001 完整 UAT 專案 A

需求：FR-R7-001｜Owner：W8｜Profile：live｜Mode：ui

- Given：核准 sample/脫敏 repo、實際服務/帳號
- When：討論→核准→DAG→平行開發→Review→測試→MR→Done
- Then：所有步驟可追溯，真 E2E/CI/影片，完成比例正確

### R7-002 完整 UAT 專案 B

需求：FR-R7-002｜Owner：W8｜Profile：live｜Mode：ui

- Given：另一 repo、不同依賴/權限策略
- When：在 A 同時開發，注入 review failure 後修正
- Then：跨專案互不干擾，失敗可見、正確復原、獨立審查

### R7-003 原生 Planka 全回歸與瀏覽器

需求：FR-R7-003｜Owner：W8｜Profile：fake｜Mode：ui

- Given：完整 stack、Chromium/Firefox
- When：登入、建卡、拖卡、附件、DAG、證據中心核心 journeys
- Then：兩瀏覽器核心操作與 assertions 通過；原生無退化

### R7-004 部署升級與 rollback

需求：NFR-R7-004｜Owner：W8｜Profile：fake｜Mode：ui

- Given：已備份舊版與 candidate images
- When：升級、執行 smoke、受控 rollback/restore
- Then：版本可確認；舊資料保存、恢復安全，無意外派工

### R7-005 發布門禁與交付

需求：FR-R7-005｜Owner：W1｜Profile：sandbox｜Mode：terminal

- Given：各 stage reports、CI、review、runbooks
- When：驗證所有 mandatory cases/coverage/approval，嘗試缺件發布
- Then：完整才 GO；缺件拒絕；owner 簽核後才發布，不改正式環境
