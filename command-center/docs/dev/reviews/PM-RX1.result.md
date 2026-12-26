# PM-RX1 獨立審查

審查 55991299（測試）、3da38d49（實作）及合併後 X1 與 X2、X4 的接口。依 PM-CONTRACT §4–4.2，PM7-R12 只評畫面。以下為靜態審查，未執行瀏覽器或資料庫測試。行號以目前工作樹為準，測試簡稱分別位於 tests/e2e/ui/ 和 tests/web-unit/。

## 已確認問題

1. **major｜未完成任務共用 200 筆，少量異常也會消失。** web/src/viewstate.ts:211–218、228–239，web/src/tasks.tsx:369–378，web/src/board.tsx:70–75、87–92。若最近 200 筆都是草稿，另有較舊的 1 筆執行中、1 筆需處理，完整分組各計 1，但開發欄和展開的警示列都只有「還有 1 個」。每 5 秒仍抓同一頁。用狀態排序也可能使原本可見的執行中任務轉成等待審查後落到第 201 筆。建議保留首批查詢，依完整計數只對未拿足 min(數量, 50) 的階段及警示列補查，保留原篩選、排序與狀態交集。board.spec.ts:75–80 只驗缺卡時的計數，137–150 固定了請求形狀。補超過 200 筆且分布不均的畫面案例，斷言實際任務 ID。

2. **major｜換列後預覽仍是上一筆，Esc 也會跳回舊列。** web/src/tasks.tsx:284–295、465–474、516–517，web/src/peek.tsx:39–54、71。A 列按 Space，再按 J，焦點移到 B，只有 focusId 更新，peek 仍是 A。面板的開啟連結會帶人去 A。Esc 在捕獲階段已被面板接收，父層又強制聚焦 A。建議清單移動成功時，若預覽開啟就直接設定新 ID，勿呼叫切換開關。關閉時保留仍有效的目前列，焦點在面板或已遺失才復原。PM8-005.spec.ts:51–68 已能抓到此錯，尤其第 54 行。該測試將「原本那一列」解讀為移動後的 B，與面板跟隨焦點一致。

3. **major｜直接開內建短連結，網址與任務結果不同步。** web/src/tasks.tsx:201–203、303，web/src/views.tsx:26–32、78–92、473–477，web/src/route.ts:27–34，web/src/App.tsx:38–46、512。新分頁開 /tasks?view=builtin-done，內建條件可同步取得。子元件 ViewSidebar 的掛載 effect 先 replace 並發出導覽事件，父層 TasksPage 的 useSearch 尚未訂閱。網址已有 state=DONE，但父層仍以初始無篩選條件查詢，pathname 也沒變。建議由整合者在 useSearch 訂閱後立即同步一次目前網址，或用 useSyncExternalStore。補直接載入短網址、同時有草稿與完成的案例，驗網址、chip、任務 ID。viewstate.spec.ts:238–245 只測純函式，PM4-007.spec.ts:39–44 點內建完整連結也不會觸發此時序。

4. **major｜撤權後仍可從篩選標籤讀到里程碑名稱。** web/src/tasks.tsx:53–58、218–231、268–274。先選里程碑，再由管理員撤銷該專案權限。即使重開篩選選單後成功取得不含該里程碑的新結果，舊名稱仍在只增不刪的 Map，chip 會一直顯示到卸載，拒絕回應清掉 choices 也無效。限曾獲授權且頁面未卸載的情況。建議按查詢範圍替換名稱快取，拒絕時清空，無法確認權限時只顯示網址已有的 ID 縮寫。補撤權後刷新選項、清單及 chip 的測試。

5. **minor｜完成欄改排序會換掉最近 20 筆。** web/src/viewstate.ts:90–105、203–217，engine/cc_engine/domain/task_query.py:61–66。21 筆完成任務用 sort=-updated_at 會取最舊 20 筆，最新一筆消失。依 PM-3「最近 20 個」先用最近更新選出集合，再依指定排序排列這 20 張，全部清單連結保留排序。PM3-001.spec.ts:148–163 只比預設排序，board.spec.ts:161–172 已直接提供卡片，無法驗證伺服器選取的集合。

6. **minor｜窄看板未預設收合側欄。** web/src/tasks.tsx:302–304，web/src/views.tsx:423–424、463–468、522–525，web/src/pm-views.css:5–6。無偏好時在 1024px 開看板仍展開 200px 側欄。建議由 X2 依 layout 與 matchMedia 在無手動選擇時套用小於 1280px 的預設，保留手動展開。PM3-001.spec.ts:130–147 只驗幾何尺寸，補 1279／1280 邊界與切換檢視。

7. **minor｜完成瞬間可能重複或漏算一輪。** web/src/tasks.tsx:369–378，engine/cc_engine/api/pm_tasks.py:29–30。兩次 GET 分屬不同快照。若未完成查詢先讀到等待合併，完成查詢稍後讀到同一筆 DONE，直接串接並相加會出現兩張同 ID 卡片、總數多一。反向時序則可能少一。建議讓階段計數來自同一份全狀態摘要，合併時按 ID 去重，遇到矛盾時立即重讀。補控制兩個回應先後順序的測試。

## 逐條驗收與測試有效性

| 條件 | 判定 | 實作與測試能抓到的錯誤 |
|---|---|---|
| PM3-R1 | 部分符合 | web/src/board.tsx:80–93、web/src/viewstate.ts:228–240。PM3-001.spec.ts:75–101 比對六欄、API 計數及各狀態任務，缺大資料與跨快照案例，見 1、7。 |
| PM3-R2 | 部分符合 | web/src/tasks.tsx:370–382。PM3-002.spec.ts:133–143 真的改資料列並在 10 秒內驗新舊欄、計數與焦點，未覆蓋問題 1。 |
| PM3-R3 | 部分符合 | web/src/board.tsx:63–78。PM3-001.spec.ts:103–124、166–173 驗展開、數量、位置與消失，未覆蓋問題 1。 |
| PM3-R4 | 符合 | web/src/viewstate.ts:207–218、238–240。board.spec.ts:124–135 驗排除請求及模型，PM3-001.spec.ts:125–129、PM3-003.spec.ts:63–69 驗實際 DOM 與只選取消狀態。 |
| PM3-R5 | 符合 | web/src/tasks.tsx:205–208、323–325，web/src/viewstate.ts:212–218。PM3-002.spec.ts:59–108 比對雙向網址、任務 ID、搜尋及分組。短連結另見 3。 |
| PM3-R6 | 符合 | web/src/tasks.tsx:311–317、web/src/controls.tsx:28–41。PM3-002.spec.ts:88–96 驗停用與提示，移除任一會失敗。 |
| PM3-R7 | 符合 | web/src/board.tsx:29–31。PM3-002.spec.ts:114–131 雖忽略 dragTo 例外，另有滑鼠拖動、位置和後端狀態斷言。 |
| PM3-R8 | 部分符合 | web/src/board.tsx:90–92、web/src/viewstate.ts:217、234–238。20 張、連結及篩選符合，PM3-001.spec.ts:148–165 會抓錯張數或錯連結，非預設排序見 5。 |
| PM3-R9 | 符合 | web/src/board.tsx:23–31、web/src/pm-board.css:22–23。PM3-002.spec.ts:146–164 實按 Tab、反向 Tab、Enter 並驗任務頁。 |
| PM3-R10 | 符合 | web/src/pm-board.css:7–15、web/src/pm-tasks.css:52。PM3-001.spec.ts:130–147 量測六欄邊界、等寬及頁面溢位。側欄預設另見 6。 |
| PM3-R11 | 符合 | web/src/viewstate.ts:196–201、web/src/stages.ts:1–30。board.spec.ts:34–58 比對 18 個位置的完整集合、Engine 順序和畫面標籤，新增或重複歸類會失敗。 |
| PM7-R12 畫面 | 符合 | web/src/tasks.tsx:101–105、218–219、265、315–321、433–436，web/src/viewstate.ts:138–155。PM7-101.spec.ts:51–116 驗分組、無里程碑、複選聯集、重載、可選欄及看板結果。撤權快取另見 4。 |

## 接口、共用 UX 與安全

- §4.1 掛載符合，互動部分符合。web/src/tasks.tsx:302–339 的左右位置、工具列與 props 正確。列尾及卡片按鈕、Space 均能開啟，Enter 前往任務。web/src/hotkeys.ts:45–52、web/src/peek.tsx:39–54 攔截關閉事件，沒有同次 Space 再開的路徑。§4.2 的 isTyping 已接在 web/src/tasks.tsx:455 與 web/src/board.tsx:24。專案選項仍用首頁加全部任務分組（tasks.tsx:211–213），可涵蓋有任務的舊專案，未涵蓋後頁無任務專案。
- UX 1、3、4、8 符合。web/src/tasks.tsx:345–361、386–407、110–111，web/src/board.tsx:29–43 有載入、空白下一步、重試、既有色票與文字狀態、相對時間和測試掛點。PM3-003.spec.ts:29–61 驗注入 503、重試、保留舊資料與清除篩選，未直接斷言初載提示。UX 2、5 部分符合，見 2、3。UX 6 符合。UX 7 的五秒輪詢、保留資料與警告見 web/src/common.tsx:36–65，移欄復焦用 preventScroll（tasks.tsx:74–94），選單在輪詢區外。PM3-001.spec.ts:118–123 驗展開狀態，沒有直接驗各欄捲動位置。
- X1 未新增 SQL、寫入、核准或派工路徑，未見四眼原則繞過。engine/cc_engine/domain/task_query.py:18–34、49–66 的明細與計數共用使用者 grant 和同專案里程碑連接，值參數化，排序及分組由 engine/cc_engine/api/pm_tasks.py:29–50 驗證，單次請求為唯讀可重複讀。合法但不存在與無權限的 ID 都不匹配，未見由新查詢、錯誤或狀態碼辨識他人專案的途徑。已授權資料留存與跨請求一致性分見 4、7。無新增健康度門檻或日期計算。
- 兩筆提交先測試後實作，未見弱化既有斷言、新依賴或超出範圍的設計。PM3 各條與 PM7-R12 畫面皆有對應測試，缺口集中於上述邊界與元件整合。

## 待確認

未在本次執行確認瀏覽器實際捲動、網路延遲下的 10 秒時限及整合測試結果。共同完成條件的使用說明與截圖未見於這兩筆提交，docs/USER-GUIDE.md 不在 X1 核定檔案內，請整合者於交付時核對。

## 結論

changes_requested
