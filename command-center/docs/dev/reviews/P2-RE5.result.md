# P2-RE5｜F5 匯入精靈後端獨立審查

審查者 codex-alarmchang，2026-12-26。依指定契約、ADR-0024 全文與 PHASE2-SUMMARY，逐一檢視 git show 4a3b9a92（測試）、b381dd90（實作）及合併後的 E3、E7、Repository、排程與部署介面。兩個提交的檔案均在 E5 擁有範圍。以下為靜態審查，bash -n scripts/import-repo.sh 通過。未執行 pytest、資料庫升降版或外部服務整合，測試欄評估斷言的辨錯能力。未讀取 .state。

行號相對 command-center/。下文 imports.py 指 engine/cc_engine/domain/imports.py，其他 api/、domain/、db/、scheduler/ 均相對 engine/cc_engine/。整、單分別指 tests/integration_p2/test_imports.py、tests/unit/engine/test_imports.py。

## 必須處理的問題

1. **blocker｜CI 指令可把憑證帶進 API 和唯讀資料庫。** imports.py:53–58、71–76、137–138、337–342、518–523 將匹配到的整段測試指令含參數放入 detail、value，持久化後原樣回傳。若 CI 在 pytest 後直接帶有未加引號的密碼或金鑰參數，清單、詳情都會顯示。deploy/s1/compose.yml:126 預設讓 cc_engine_ro 讀新表，db/migrations/versions/0026_p2_imports.py:9–22 沒有撤銷 assessment 的讀權。只回傳固定白名單的工具名稱與是否偵測到，清理歷史資料並撤銷整表 SELECT、按欄位重授。補含敏感參數的假 CI，驗證回應、持久化與唯讀角色。單:78–80 只檢查連線憑證。

2. **blocker｜sandbox URL 檢查沒有約束 Git 實際推送目的地。** scripts/import-repo.sh:19–26、60–65 在來源 repo 內執行 push，沿用本機與全域 Git 設定。來源配置的 URL 重寫可改變目的地，命令還提供未限定主機的 HTTP 認證標頭。即使原 URL 通過白名單，也可能把程式碼送往其他 remote。停用 hooks 無法排除重寫。建議在隔離設定的乾淨暫存 bare repo 中只讀取指定 main 物件，再以固定 HTTPS 目的地推送，限制協定、重新導向與認證範圍，避免向來源 repo 的子程序匯出整份環境機密。補離線重寫與拒絕測試。另第 12 行會把明示的未知 stage 改為 S1，跳過 scripts/lib.sh:9–14 的拒絕，應僅在未指定時給預設值。

3. **major｜撤權後仍能讀取專案資料，fleet_admin 也取得完整匯入內容。** api/p2_imports.py:51–54、74–78、130–137，imports.py:267–286、491–533、202–210。發起人被撤除全域資格與專案 grant 後，GET 清單和單筆仍可見現有成員、角色、agent 帳號、repo 路徑與評估。can_edit=false 只改旗標。純 fleet_admin 知道別人的 ID 時，GET 和第六步回應也能讀到上述全部資料，存在回 200、不存在回 404。重查當前角色及專案可見性，保留 repo_admin 全清單例外，給 fleet_admin 只含完成第六步所需資料的回應。補撤權後讀取及管理員跨專案欄位測試。

4. **major｜新 project_creator 無法選第一個 repo。** api/app.py:990–1000 僅讓既有 owner 或 repo_admin 列出 target，api/p2_imports.py:46–69 沒有提供選項，imports.py:308–319 需要先知道 UUID。零專案的建立者得到 403，無法區分沒有合格選項與無權查詢。提供只列檢查通過 target 的精靈選項接口。整:52–62、106–116 直接塞入已知 ID，漏掉這個入口。

5. **major｜Planka 部分成功後重跑會重建看板。** imports.py:357–368、domain/board_factory.py:21–34。建立遠端看板後若第三欄建立失敗，交易回滾，creation_key 尚未寫入，重試會再建 Planka project 和 board。交易鎖只防同時執行。按 import key 建立可持久化的進度與遠端識別，重試先核對並補齊已有資源，處理回應遺失。測試應在中途注入失敗，核對遠端總數。

6. **major｜既有看板綁定缺少呼叫者授權，且可探測看板。** api/p2_imports.py:28–40、102–110，imports.py:372–391。只驗證匯入發起人和 service user 可見性。提交空對應，服務帳號看得到時回 400，看不到時回 409。知道六欄 ID 的建立者可把未綁定、僅服務帳號有權的他人看板綁成自己的專案。應先驗證呼叫者的看板管理權或由管理員核發該板綁定授權，再查欄位，對無權與不存在統一回應。整:199–219 只切換服務帳號的權限。

7. **major｜AI 未產生草稿也會永久顯示完成。** imports.py:219–224、479–486，domain/planning.py:108–120、270–277，scheduler/claim.py:112–119、140–141。E3 回傳提案 ID 時只完成排隊。整:328–335 只安排 dev、review、validation，沒有可領取此專案的 plan agent，卻斷言全完成。即使提案終止失敗，重送也直接返回，改選自寫亦被忽略。分開表示已請求、待處理、失敗與已建稿，提示缺 plan，允許終止後安全重試，整測實際領取、完成並查草稿及作者。

8. **major｜評估可錯配到已變更的 repo 連線。** api/p2_imports.py:83–89、imports.py:328–342。第一次交易取出 target 後釋鎖，網路期間管理員改連線會清除檢查並增加版本（api/app.py:943–944），但第二次只鎖匯入列，照樣覆蓋新評估。連線改動後也能直接重評未通過檢查的 target。比照 api/app.py:983–985，讀取及保存都核對有效檢查和版本，拒絕過期結果，並以評估序號防較早請求晚到覆寫。

9. **major｜停用 agent 仍被計入能力。** imports.py:207–218、458–466、500–508 只查 ID 與 capabilities。唯一的 validation agent 停用後仍回缺項為空，雖然 domain/fleet.py:19–20、70–73 將它列為不可接工。區分已指派與可接工，按可接工狀態計算缺項，補停用後重讀案例。

10. **minor｜兩筆匯入搶同一既有板會回 500。** imports.py:376–389 各自鎖不同匯入列，兩邊都可能通過查重。db/migrations/versions/0001_s1_core.py:44 的唯一約束會擋第二筆，但 api/app.py:257–260 將未處理例外記錄並回 500。對 board_id 序列化，或使用衝突不插入並回 409、回滾新專案。補雙交易測試。

11. **minor｜兩處分頁截斷。** imports.py:144–147 對 101 筆開啟 MR 只取 100，文字有標示下限，數值仍是 100。單:138–145 固定接受此結果。應讀總數或翻頁。imports.py:526–533 對第 201 筆起的匯入沒有下一頁，管理員和發起人都無法由清單找到舊進度。提供依 created_at、id 排序的游標並保留每頁權限條件，補跨頁案例。

12. **minor｜註解會被視為測試指令。** imports.py:71–76 對每行直接搜尋，只有註解提到 pytest、實際工作僅編譯的 CI 也會通過並壓掉補測試建議（155–157）。至少排除註解，優先檢查實際執行段，補純註解及說明文字反例。

## 契約 §4 逐條與測試有效性

| I7 | 判定與實作依據 | 既有測試能抓到的錯誤及缺口 |
|---|---|---|
| R1 | 符合。api/p2_imports.py:56–69、imports.py:255–256、308–311 限兩角色開始。 | 整:106–128 驗兩種成功、viewer/operator、匿名與部分 runner 拒絕，會抓錯放行。缺新帳號找選項及撤權後讀取。 |
| R2 | 符合提交規則。imports.py:312–319、domain/repos.py:146–148 未通過回 409 附原因，未知回 404。 | 整:132–139 驗 code、訊息和非法輸入，成功路徑見整:114。欠失效競態。 |
| R3 | 部分符合。imports.py:90–157、186–193 六項、後果、補 CI 建議與不阻擋已做，見問題 1、8、11、12。 | 單:88–181 用假 HTTP 跑真解析，會抓缺項、誤寫、缺建議。整:151–177 驗正常及無法評估，未走真實缺 CI 的選取流程。 |
| R4 | 部分符合。imports.py:229–239、357–395，兩路均建立綁定與 owner，見問題 5、6、10。 | 整:181–219 查實板、mapping、DB 與重送。單:323–340 替換工廠，只證明呼叫次數與 key，不能偵測遠端孤板。 |
| R5 | 符合。imports.py:398–405 與 api/app.py:1023–1029 共用 owner 和 repos.bind，domain/repos.py:159–181 鎖專案、驗檢查與工作。 | 整:223–237 比對 Repository GET、重送及 audit 次數，能抓沒綁或重複寫。欠開始後檢查失效。 |
| R6 | 符合。imports.py:408–443 驗 owner、角色、重複與停用帳號，寫 project_grants。 | 整:241–258 重新登入查可見性、角色及 audit，能抓未落庫。欠新增另一 owner、改角色及交易中途失敗。 |
| R7 | 部分符合。imports.py:207–218、446–467 有 403、提示與能力差集，見問題 9。 | 整:262–285 從其他專案指派並查實表，驗拒絕及其他步可繼續。單:242–260 驗空集合與缺項。未驗停用。 |
| R8 | 符合契約的呼叫與自寫標記。imports.py:470–487、domain/planning.py:104–120 簽名吻合。ADR 草稿結果另見問題 7。 | 單:367–414 可抓漏呼叫、重送與錯誤參數。整:289–304 只驗 ID 與狀態，若實作改回任意固定 ID，該整測仍可過。 |
| R9 | 部分符合。api/p2_imports.py:65–71、imports.py:179–225、263–305、512–523 有重送保護、七步原因及重讀，失敗恢復見問題 5、7、8。 | 整:142–147、308–337 驗同鍵及換 session，會抓遺失狀態。第六步在整:328–330 已由 register 綁好，不能獨立證明指派，另有 R7 補足。缺故障與併發。 |
| R10 | 部分符合。imports.py:526–533 SQL 限本人、repo_admin 跨人，但清單截斷且撤權未拒，見問題 3、11。 | 整:341–355 驗他人不可見、404、管理員只讀，可抓漏 WHERE。缺超過 200 筆與撤權。 |
| R11 | 部分符合。scripts/import-repo.sh:12–26、36–45、60–65 有白名單和路徑檢查，實際 Git 目的地仍有缺口，見問題 2。 | 單:421–487 執行真 shell、假工具記錄是否提前呼叫，可抓移除 guard，無合法流程、未知 stage 或 Git 重寫案例。 |

## ADR-0024 §2 逐項

- §2.1 入口與接續 **部分符合**。api/p2_imports.py:46–89、db/migrations/versions/0026_p2_imports.py:11–21 有持久化與讀回，撤權及失敗重跑見問題 3、5。步驟 1 **部分符合**（R2、問題 4），步驟 2 **部分符合**（R3），步驟 3 **部分符合**（R4，domain/board_factory.py:15、25–38 六欄含等待處理並套預設授權），步驟 4 **符合**（R5），步驟 5 **符合**（R6），步驟 6 **部分符合**（R7），步驟 7 **部分符合**（R8、問題 7）。評估失敗不擋下一步與補 CI 建議 **符合**（imports.py:154–157、357–364）。分步授權 **部分符合**（imports.py:279–286、402、429、455–456、478，問題 3、6）。沒有 fleet_admin 仍可進行其他步驟。
- §2.2 精靈不建 GitLab 專案、不推送、不改分支、MR、tag 與工作分支命名 **符合**（imports.py:100–147、398–405 僅 GET 與本機綁定）。獨立腳本推 main、保護與 webhook **部分符合**（scripts/import-repo.sh:49–75，問題 2）。
- §2.3 人工卡維持未受管 **符合**（api/p2_imports.py:28–33、imports.py:372–395 只讀板及寫綁定，沒有卡片寫入）。GitLab issues 提案及 Trello/Jira CSV 延後 **符合**（docs/dev/P2-CONTRACT.md:11、api/p2_imports.py:46–146 未加相關端點）。
- §2.4 **部分符合**。imports.py:179–225、518–523 提供七步、原因、完成旗標與專案 ID。專案入口、空清單導向、檢查表與開啟專案按鈕屬第二波（docs/dev/P2-CONTRACT.md:164），本包未驗畫面，不列後端缺陷。
- §3 對應結果為 I7-001 **部分符合**（未證草稿），I7-002 **部分符合**（遠端失敗重跑），I7-003 **部分符合**（下述契約交界），I7-004 **部分符合**（寫入有檢查，撤權後讀取仍可見）。

## 其餘安全與正確性核對

- api/p2_imports.py:51–146 所有路由都有 base._user，api/app.py:114–122 拒 Bearer 與強制改密碼帳號。部分 UUID、body 和冪等鍵先驗，格式錯可先得 400/404，未見藉此讀到資料。一般他人的 ID 與不存在均回 404（imports.py:267–276）。未見跨人總數欄位。問題 3、6 為例外。
- imports.py:312、331、513 插入的 SQL 片段是 domain/repos.py:97–99 固定常數，輸入值參數化。無 LDAP filter。api/p2_imports.py:102–107 限數字板 ID，imports.py:100–105 固定檔名並編碼，scripts/import-repo.sh:36–45 限 group/name。未見直接 SQL 或路徑插值注入。
- imports.py:148–166、320、340–342、440–443、465–487 與 api/p2_imports.py:34–40 只回固定服務錯誤、狀態或摘要，未見把登入密碼、一次性密碼、broker、Planka 或 Notion 憑證直接傳入 audit。非預期例外會由 api/app.py:257–260 記 traceback，未實測日誌。不能據此排除問題 1、2。
- db/migrations/versions/0025_p2_planning.py:4–5、0026_p2_imports.py:5–27、0027_p2_notion.py:5–6 的實際 revision 鏈為 0025 → 0026 → 0027。降版 DROP TABLE 一併移除索引與權限，升版預設授權見問題 1。匯入表沒有 version，建立依使用者鎖及冪等鍵，後續鎖匯入列。imports.py:66–67、299–305 使用 UTC 與 timestamptz，沒有期限運算。空 grants、agent_ids 可記錄已做選擇，空能力仍有提示（408–410、442、448–451、466、208–214）。
- 範圍外擴張主要是純 fleet_admin 可讀整份匯入（問題 3）。未發現另做待辦匯入或修改凍結契約。

## 待確認

- domain/repo_check.py:36–38、69–89 把 main 保護和 CI 納入全項通過，imports.py:315–317 又要求 last_check.ok。因此初次就缺 CI 或未保護的 repo 會停在第一步，只有通過後發生變動等情境能進第二步看到後果。契約 R2 明訂未通過須拒絕，建議整合者釐清 I7-003 的前置情境，保留門檻並補「通過後變動」測試。
- imports.py:425–443、447–467 是累加授權，第二次省略舊人或 agent 不會撤權。整:281–284 明確依賴累加。ADR 未定義取消勾選語意，第二波應避免顯示為完整取代。
- 無實機資料確認 Planka 服務帳號是否有建立私人專案權限，亦未驗證 sandbox webhook 可達性。建議整合者在隔離環境執行升降版、唯讀欄位權限與 I7 整測，勿將以上靜態判定當成通過紀錄。

changes_requested
