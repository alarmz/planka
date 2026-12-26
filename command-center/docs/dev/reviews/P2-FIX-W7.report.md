# FIX-W7 修正回報

W7 前端與回歸案例已完成，未 commit。major-1 仍待整合者調整後端並跑測試 stack。根目錄缺少 AGENTS.md，依 FIX-W7、P2-RW7、W7、兩份 P2 契約與 ADR-0026 執行。未改後端、共用元件、凍結契約或 catalog。原有未追蹤的 .venv 未動。

## 驗收與證據

| 項目 | 修正與測試 | 結果 |
|---|---|---|
| major-1 / W7-7 | 保留 canManage 與唯讀畫面。U7-002 viewer 唯讀成員清單，驗證 viewer、owner 帳號與角色，清單區無輸入、選單或按鈕 | 權限 web-unit 通過，e2e 未執行 |
| minor-1 / W7-2、8 | 表單重掛時從頁面狀態還原帳號、姓名、email，建立成功才清除。密碼仍在送出時清空，未放入 React state。U7-001 故意重複建帳，宣告 409，等清單重現再驗四欄 | e2e 未執行 |
| minor-2 / W7-5 | FIX-W7 minor-2 驗證授予及移除 user_admin 的對象與後果，其他三種角色增減都直接勾選。U7-001 另驗取消授予仍未勾選 | web-unit 通過，e2e 未執行 |
| minor-3 / W7-1、6、7 | FIX-W7 minor-3 驗證管理頁 403 與寫入 404。U7-002 驗證管理頁明示 user_admin。專案讀取 403／404 仍用 Denied。寫入 404 提示已要求重新整理，避免宣稱重讀已成功 | web-unit 通過，e2e 未執行 |
| minor-4 / W7-5 | FIX-W7 minor-4 驗證 project_creator 可建立與匯入專案，並可核准或拒絕所有人的提案 | web-unit 通過 |
| minor-5 / W7-6 | FIX-W7 minor-5 驗證跨快照重用姓名、當頁新名稱優先、缺漏才補查及末頁停止。快取只保留目前規則對象，離頁釋放 | web-unit 通過 |

- .cc-dev/RED.txt 記錄修正前 minor-2 至 minor-5 四項失敗及既有四項通過。major-1 和 minor-1 屬真實權限及 DOM 流程，依分工沒有執行 e2e RED 或 GREEN。
- .cc-dev/GREEN.txt 記錄 npx --offline tsc -p web 通過、完整 web-unit 228 項通過及 git diff --check 通過。另加強自我操作、最後管理員／owner、離線、冪等衝突及未知 409 訊息的斷言。
- 變更 web/src/p2-users.tsx、tests/web-unit/p2-users.spec.ts、tests/e2e/ui/U7-001.spec.ts。保留整合者的前置條件、consoleGuard、狀態相依斷言和錄製限制。

## API 與整合

沿用 /api/v1，沒有新增端點或欄位。請整合者在 engine/cc_engine/api/p2_users.py 放行本專案 viewer 以上讀取無 username、user_id 的 GET /projects/{id}/members，回 {items:[{user_id,username,display_name,version,role}]}。目前 read_members 仍要求 owner 或 user_admin，新的 viewer 案例在此版本預期會被拒。精確查詢與寫入維持 owner 或 user_admin，請合併後跑 U7-001.spec.ts 全檔。

- POST /users 帶 Idempotency-Key 和 {username,display_name,email?,password}，201 回 {id,version}，409 username_taken 後仍重讀。
- PUT／DELETE /users/{id}/roles/{role} 帶 {expected_version}，回 {version}。DELETE /default-grants 帶 Idempotency-Key 和 {user_id}，回 {id,user_id,role}，404 表示對象已不存在。
- GET /default-grants 回 {items:[{id,user_id,role,created_by,created_at}]}。GET /users?q=…&page=… 回 {items:[{id,username,…}],next_page}。首次補查仍可能讀至末頁。離頁前若帳號改名且未回到該帳號所在頁，快取可能暫時顯示舊名。長期可由後端直接回傳規則帳號。

無新增 ADR 疑問。依整合者補充，只有 user_admin 增減需確認。審查「待確認」四點未列為修正項，保留原有對話框、套用確認、初始密碼及停用帳號查詢行為。
