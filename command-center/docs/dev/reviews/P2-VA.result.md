# P2-VA｜E5、E4 審查修正的複查

審查者 claude-alarmchang（第二位獨立審查者），2026-12-26。分支 `cc/p2-p2-va`，HEAD `78322ee0`。

結論先講：**changes_requested**。E5 兩個 blocker 與 E4 的 blocker 都已解決；但 RE4 第 10 項（`snapshot_version` 洩漏全域事件數）完全沒修，另外修正帶進一個會讓匯入精靈第 7 步永久卡住的新問題，以及一個要在 owner 決定 Planka service user 權限之前先看的身分對應風險。

## 我做了什麼、沒做什麼

- 讀了兩包的第一輪結果、修正單、修正回報，四個修正 commit（`256475f0`、`c4a19a8f`、`7fef9970`、`961c2925`）與整合者 2026-12-26 的相關 commit（`44850623`、`1f527e9e`、`1edce2bb`、`11944fa9`、`73724560`、`c8bbdc2b`），並逐行讀了目前版本的 `domain/imports.py`、`api/p2_imports.py`、`0026_p2_imports.py`、`scripts/import-repo.sh`、`scripts/lib.sh`、`scripts/ldap-up.sh`、`deploy/s1/compose.yml`、`deploy/s1/ldap/compose.yml`、`domain/ad.py`、`domain/ad_login.py`、`auth.py`，以及 `api/app.py` 的登入、`_user`、`GET /projects`。
- 執行：`pytest tests/unit` → **1736 通過**；`pytest tests/contract` → **102 通過**。
- **沒有執行**：`tests/integration_p2`、Docker build、資料庫升降版、LDAP。這些以整合者提供的事實（69 個中 68 個通過）為準，我沒有重跑。
- **「還原修正後測試會不會失敗」是讀斷言判斷的，不是實際還原後跑出來的**：我原本要在記憶體裡把修正換回舊行為再跑測試（不寫檔），這個指令在本環境被拒絕執行。
- `.venv` 指到工作目錄以外，沒有讀 `ldap3` 原始碼；與它內部行為有關的判斷列在「待確認」。

路徑相對 `command-center/`。`imports.py` 指 `engine/cc_engine/domain/imports.py`，`ad.py`、`ad_login.py`、`planning.py` 同在 `engine/cc_engine/domain/`，`app.py` 指 `engine/cc_engine/api/app.py`。

## 一、必須處理的問題

### 1. major｜RE4 第 10 項沒有修：沒有任何授權的帳號仍拿到全域 outbox 筆數
- `app.py:367–370`：`GET /projects` 的 `snapshot_version` 仍是 `select count(*) from engine.outbox` 的全域筆數，沒有依可見專案過濾。
- 失敗情境：第一次 AD 登入的人（零授權，`items` 是空的）反覆呼叫 `GET /api/v1/projects`，由 `snapshot_version` 的增加量就能看出別人專案的活動量與時間。AD 登入接上之後，這類零授權帳號會大量出現。
- 修正單把這項交給整合者（FIX-E4「整合者補充」），但 `app.py` 在 2026-12-26 的三個 commit 都沒有動這一段，也沒有任何測試涵蓋（`tests/` 裡只有 e2e 的假資料提到這個欄位）。
- 建議：只算呼叫者有授權的專案的事件（`outbox` join `project_grants`），或改成不透露總量的值；補「另一個專案產生事件時，零授權帳號的回應不變」的測試。

### 2. major｜新問題：第 7 步的 AI 起草被「拒絕」後，匯入永遠無法完成
- `imports.py:342–354`（`spec_state`）只認 `drafted`／`created`／`failed`／`needs_input`，其餘一律當成 `planning` 或 `requested`。但提案還有 `rejected` 狀態（`0025_p2_planning.py:24`），而且匯入發起人就是提案人，可以自己從提案頁按拒絕（`planning.py:189`、`194–199`，`planning`／`needs_input`／`failed` 都可拒絕）。
- 失敗情境：發起人在第 7 步選「請 AI 起草」，之後到提案頁把這筆提案拒絕。第 7 步顯示「已請求 AI 起草，等待規劃 agent 領取」，但沒有任何 agent 會再領（`scheduler/claim.py:114` 只領 `status='planning'`）。此時再選 AI → `imports.py:799–801` 直接返回同一筆；改選「我自己寫」→ `imports.py:802` 回 409 `spec_draft_in_progress`。兩條路都走不通，`complete` 永遠是 false，只能改資料庫。
- 這是修正第 7 項時帶進來的（修正前不讀提案狀態）。單元與整合測試都沒有 `rejected` 的案例。
- 建議：`spec_state` 把 `rejected` 當成 `failed`（可重新請求或改選自己寫），並對不認得的狀態採「可重來」而不是「進行中」；補一個 `rejected` 的測試。

### 3. major（目前不會觸發，請在決定 service user 權限之前處理）｜以 Email 自動對應 Planka 身分，等於把 Command Center 的授權交給「能改 Planka Email 的人」
- `ad_login.py:31–61`、`108`、`131`：AD 登入成功後，把「Email 相同的唯一一位 Planka 使用者」寫進 `engine.users.planka_user_id`。
- 這個欄位不只是顯示用：`adapters/planka/sync.py:255–258` 用它決定「把卡片拖到 Ready」的人是誰並套用那個人的專案角色；`sync.py:345–348` 用它決定卡片留言指令以誰的身分執行；`imports.py:482–488` 用它判斷誰可以綁既有看板。
- 失敗情境：Planka 使用者 M 把自己在 Planka 的 Email 改成同事 V 的公司信箱（V 還沒有用那個 Email 的 Planka 帳號）。V 第一次用 AD 登入 Command Center 時被綁到 M 的 Planka 身分。之後 M 在 Planka 上拖卡片、留言下指令，都以 V 的 Command Center 身分與 V 的專案角色執行。
- 現在不會發生，只是因為 service user 是 `projectOwner`、讀不到別人的 Email（整合者已說明的那個未通過測試）。**如果為了讓那個測試通過而把 service user 升成管理員，這條路就打開了。** 所以這不是重報那個測試，而是那個決定的安全前提。
- 另外 `planka_user_id` 沒有唯一約束（`0001_s1_core.py:24`），`ad_login.py:58–59` 的「沒有別的帳號綁這個身分」是查了再寫，和管理員 CLI 連結（`admin.py:120`）或另一筆同時登入之間沒有保護。
- 建議：自動對應只在 Planka 端的 Email 可信時才做（例如只對 Planka 管理員建立、使用者不能自行改 Email 的帳號，或改成「建議對應、由 user_admin 確認」）；並加 `planka_user_id` 的部分唯一索引。Planka 是否允許一般使用者不經驗證改 Email，見「待確認」。

## 二、次要問題（minor）

4. **migration 0026 是原地改的。** `0026_p2_imports.py:25–26` 的 revoke／欄位 grant 只對「還沒跑過 0026」的資料庫生效。已經在 0026 以上的資料庫（任何在 `b4a220aa` 合併後、`bb6652b7` 合併前啟動過的測試或 trial stack）仍保有 `cc_engine_ro` 對整張表的 SELECT，舊資料列的 `assessment` 也還留著含參數的測試指令原文。API 回傳時會清掉（`imports.py:251–276`、`854`），但唯讀角色直接讀得到。建議加一支新的 migration（revoke、欄位 grant、建索引 if not exists、把既有 `assessment` 清成 null），不要靠手動補。
5. **測試 LDAP 的套件版本還沒鎖。** `deploy/s1/ldap/Dockerfile:4–8` 仍留著「INTEGRATOR: pin」的註解，`slapd`、`ldap-utils` 是浮動版本，違反 repo 的不使用浮動版本規則。
6. **AD 設定錯誤時每個請求都寫一行 warning。** `app.py:123–124` 對每個 AD 使用者的每個請求呼叫 `ad.settings_from_env()`，設定不完整時 `ad.py:153` 每次都記 log。登入路由（`app.py:306`）也一樣。建議啟動時解析一次。
7. **到期的重查沒有協調。** `ad_login.py:141–153`：同一個人同時送出的多個請求都會讀到 `due`，各自對 AD 查一次，AD 慢或離線時每個請求各等最多 10 秒，`ad.py:230` 各開一條執行緒。第一輪 §2.3 已提過，修正單沒列，現在仍在。建議用條件式 UPDATE 先搶到「這一輪由我查」。
8. **還沒綁 Planka 身分的 AD 使用者，每次登入都會抓一次 Planka 全部使用者。** `ad_login.py:36`、`108`：在登入的交易裡、最多多等 3 秒。以目前 service user 的權限永遠對不到，所以每一次 AD 登入都白做一次。建議對不到時記一個時間、隔一段再試，或等第 3 項定案後再開。
9. **AD 離線時，登入回應可以分辨「這個名字是不是本機帳號」。** `app.py:313–318`：非本機名字回 503，本機名字回 401。影響小，列出來讓整合者知道。
10. **secrets 目錄的兩個路徑不一致。** `scripts/lib.sh:28` 讓 `CC_SECRETS_HOST_DIR` 可以被覆寫，但 `lib.sh:50`（GitLab secrets）與 `scripts/ldap-up.sh:23`（AD secrets）寫死 `$STATE_DIR/secrets`。有人覆寫時，Engine 掛到的目錄裡沒有這些檔。另外 `deploy/s1/compose.yml:106` 的掛載來源如果不存在（在這次改動之前建立、沒有重跑 `env-up.sh` 的 stack），Docker 會以 root 建一個空目錄，Engine 與之後的腳本都寫不進去。建議 `dc()` 自己 `mkdir -p` 並統一用 `CC_SECRETS_HOST_DIR`。
11. **`ldap-up.sh up` 中途失敗會留下不一致的狀態。** `scripts/ldap-up.sh:62–64`：`ldap.on` 在 Engine 重啟成功之後才寫。Engine 沒有變健康時，目錄容器在跑、Engine 可能已帶 `CC_AD_*`，但之後任何腳本的 `dc`（`lib.sh:72`、`80`）都不帶 overlay，下一次 `up -d engine` 會把 AD 設定拿掉。只影響測試 stack。
12. **只有 fleet_admin 的人找不到要他完成第 6 步的匯入。** `imports.py:882–885` 的清單只列自己發起的；`imports.py:531–532` 讓他知道 id 才看得到。後端沒有任何地方能讓他列出「等我指派 agent」的匯入，只能靠發起人傳連結。如果第二波畫面要給管理員一個入口，後端要補。
13. **`public_assessment` 不是完全「只用已知欄位重建」。** `imports.py:264`、`275`：測試指令以外各項的 `detail` 與整份的 `error` 是把存的字串截斷後原樣帶出。目前寫入這些欄位的都是程式自己的固定文字，所以沒有外洩；但註解的保證比實作強，之後有人在 `detail` 放 repo 內容就會漏。建議 `detail` 也由 `name`＋`status`＋`value` 重新產生。
14. **MR 計數最多對 GitLab 連續送 100 個請求。** `imports.py:172–183`，每個逾時 10 秒，都在同一個 HTTP 請求的執行緒裡。正常 repo 不會碰到；建議降到幾頁就標「至少」。
15. **一個無效的斷言。** `tests/unit/engine/test_imports.py:159` 檢查 detail 不含「以上」，但程式用的字是「至少」（`imports.py:189`），這個條件永遠成立；也沒有「超過上限時標示至少」的案例。

## 三、第一輪每一項的判定

### E5（P2-RE5）

| 項 | 判定 | 依據 |
|---|---|---|
| 1 blocker｜CI 指令帶出憑證 | **已解決**（既有資料庫見上面第 4 項） | 測試指令只剩固定工具名：`imports.py:93–96`、`132–149`、`222–223`。保存前與回傳前各清一次：`imports.py:629`、`854`。唯讀角色只拿到六個識別欄位：`0026_p2_imports.py:25–26`；`deploy/s1/compose.yml:132` 的預設授權在建表時給、同一支 migration 內撤掉，沒有別處會再授權（我搜過 `scripts`、`deploy`、`engine`）。audit 只寫項目名稱：`imports.py:631–633`。第 7 步送給規劃的內容只有固定建議與使用者自己的備註：`imports.py:497–505`。 |
| 2 blocker｜推送目的地沒有釘住 | **已解決** | 不在來源 repo 裡 push：`scripts/import-repo.sh:76–78` 先把 main 取進暫存 bare repo，`82–86` 從那裡推到由檢查過的主機與埠重組的網址（`32`）。所有子程序經 `env -i`、不讀使用者與系統設定（`52–53`）；只開 https、不跟轉址、不跑 hook（`83–84`）；認證只對那個網址（`82`）；curl 同樣限制（`59`）。明確指定的 stage 不再被改成 S1（`17`、`21`）。來源 repo 仍會被 git 讀設定（`55`、`78` 的 upload-pack），我沒有找到能藉此改變目的地或執行指令的路徑。 |
| 3 major｜撤權後仍可讀、fleet_admin 看到全部 | **已解決** | 每次讀都重查：`imports.py:522–533`、`839–845`；清單在 SQL 套同一條件：`882–885`，與 `access()` 用的 `role_in`（`domain/access.py:13–15`）一致，不會出現清單列得出、單筆卻 404。fleet_admin 只拿到第 6 步：`449–453`、`823–824`。 |
| 4 major｜新的 project_creator 選不到 repo | **已解決** | `api/p2_imports.py:66–69`、`imports.py:576–581`、`319–323`；路由排在 `/{import_id}` 之前；契約已併入（contract 測試通過）。 |
| 5 major｜Planka 建到一半重跑會重建 | **不在本次範圍** | 修正單明寫移到 E3。我沒有複查 `board_factory` 的修正。 |
| 6 major｜既有看板缺呼叫者授權、可探測 | **已解決** | 形狀錯誤先回 400：`api/p2_imports.py:120`。呼叫者必須是該看板的 editor 成員：`imports.py:482–488`；沒綁身分、不是成員、看板不存在、service user 看不到都是同一個 409：`api/p2_imports.py:37–38`、`125–128`、`imports.py:476–479`。唯一能分辨的是「自己有沒有綁 Planka 身分」（不問 Planka 就回），那是呼叫者自己的資訊。 |
| 7 major｜沒有草稿也顯示完成 | **部分解決** | 只有 `drafted` 算完成、沒有 plan agent 會提示、失敗可重來：`imports.py:342–386`、`783–808`、`822`；`plan_agent_available` 的條件與實際領取條件（`scheduler/claim.py:114–118`，要有 `agent_projects`）一致。但 `rejected` 會卡死，見上面第 2 項。 |
| 8 major｜評估錯配到已變更的連線 | **已解決** | 票 `{seq, target_version}`：`imports.py:604–617`；保存時鎖匯入列、以 `for share` 鎖 target、比對序號與版本與可選狀態：`620–628`。連線變更會把 target 版本加一並清掉檢查（`app.py:966`），所以比對有效。 |
| 9 major｜停用 agent 仍算能力 | **已解決** | `imports.py:327–330`、`426–431`；`fleet.HELD` 在 `domain/fleet.py:19`。 |
| 10 minor｜搶同一看板回 500 | **已解決** | `imports.py:671`（advisory lock）、`677–687`（savepoint 內撞唯一鍵轉 409）。 |
| 11 minor｜兩處分頁截斷 | **已解決** | MR 翻頁：`imports.py:172–189`；清單游標：`858–893`，索引 `0026_p2_imports.py:24`。 |
| 12 minor｜註解被當成指令 | **已解決** | `imports.py:99–129`。 |

待確認一（第 1 步只看連線類項目）：`imports.py:48`、`296–307`，第 4 步仍走 `repos.bind(require_check=True)`（`701`）並顯示原因（`396–400`）。照整合者建議做了，沒有發現問題。待確認二（只增不減）：`imports.py:69`、`421`、`431`。

### E4（P2-RE4）

| 項 | 判定 | 依據 |
|---|---|---|
| 1 blocker｜登入與重查沒接（整合者） | **已解決** | 本機優先、其餘問 AD：`auth.py:46–52`；離線回 503 並另開交易寫 audit：`app.py:309–318`；重查在自己的交易裡、撤銷先提交再回 401：`app.py:119–128`、`ad_login.py:149–151`。 |
| 2 blocker｜測試 LDAP 無法 build | **已解決**（我沒有實際 build） | `deploy/s1/ldap/compose.yml:6–8` 的 context 改成 `./ldap`，以第一個 compose 檔的目錄為基準正確；`scripts/lib.sh:74`、`79` 先傳 S1 compose 再傳 overlay。整合者說 `integration_p2` 已在 stack 上跑過，AD 的案例要靠這個映像檔。 |
| 3 major｜NUL（整合者） | **已解決** | `auth.py:46–47`、`app.py:308`、`ad_login.py:95`。 |
| 4 major｜限流鍵（整合者） | **已解決** | `app.py:304–306`。AD 開啟時本機帳號也用正規化後的名字分桶；沒有讓攻擊變容易（原本就能直接打同一個名字）。 |
| 5 major｜截斷的搜尋 | **已解決** | `ad.py:43`、`319–322`；登入拒絕且不送密碼：`431–432`；重查當成無法確認：`ad_login.py:147–148`；探測回 `incomplete`：`ad.py:487`。 |
| 6 major｜十秒沒有涵蓋整次登入 | **已解決**（對呼叫端而言） | `ad.py:216–238`：整個操作在背景執行緒，呼叫端最多等到共同截止時間；各階段只拿剩餘時間：`206–213`、`274`、`279–289`。被放棄的執行緒要等自己的 socket 逾時才結束，DNS 不回時會累積，修正者已說明。 |
| 7 major｜併發建立與改名 | **已解決** | 插入落空後依 objectGUID 重新鎖定再照已知帳號檢查：`ad_login.py:116–129`（`external_id` 有唯一約束，`0024_p2_users.py:14`）；改名在 savepoint 裡、撞名保留舊名：`72–84`。 |
| 8、9、11、12（整合測試） | **已解決**（讀程式判斷） | 只清自己建立的列並比對前後：`tests/integration_p2/test_ad_login.py:88–135`；密碼不進程序參數：`70–87`；布林格式：`55–59`。 |
| 10 major｜`snapshot_version` 洩漏 | **未解決** | 見上面第 1 項。 |
| 13 minor｜密碼檔 | **已解決** | `ad.py:166–202`。 |
| ADR §2.6｜同 Email 自動對應 | **部分解決** | 程式照修正單做了（`ad_login.py:41–61`），Planka 出錯不影響登入。功能目前無效是已知事項；安全前提見上面第 3 項。 |

## 四、整合者自己改的幾處

- **登入接 AD（`auth.py`、`app.py` 登入與 `_user`）**：邏輯正確。名字完全符合本機帳號才走本機；大小寫不同的寫法會進 AD 分支，但 `ad_login.py:97–98` 以不分大小寫比對擋下，AD 不會接手本機名字。問題是上面的第 6、7、9 項（都是 minor）。SSE 串流（`app.py:876`）只查 session 是否還在，不重查 AD；其他請求觸發撤銷後它會跟著結束，可接受。
- **Planka service user 改 `projectOwner`（`admin.py:127–140`）**：只把既有的 `boardUser` 升級，不會動已經是其他角色的帳號。對匯入的影響：service user 看不到它不是成員的看板，`BOARD_UNAVAILABLE` 的訊息已經說明要先把它加為成員。
- **`scripts/lib.sh` 的 compose 組合（`lib.sh:68–83`）**：overlay 的順序與條件正確，trial stack 不會帶到測試用 overlay。問題是第 10、11 項。
- **`deploy/s1/compose.yml` 掛 secrets（`92`、`105–108`）**：唯讀掛載、以主機群組讀取，`env-up.sh` 會建立目錄與 master key（不覆寫、不印出）。問題是第 10 項的「目錄不存在時由 Docker 以 root 建立」。`deploy/s1/ldap/compose.yml:48–52` 重複宣告了同一個掛載與 `group_add`，無害但可以拿掉。
- **`c8bbdc2b`（第 5 步先確認是誰的匯入再讀內容）**：`imports.py:724–725`，正確。

## 五、修正所加的測試，還原修正時會不會失敗

以下是讀斷言的判斷（見開頭說明，沒有實際還原）。

**會失敗（單元測試就擋得住）**
- E5-1：`test_test_command_never_carries_repo_text`、`test_a_stored_assessment_is_cleaned_before_it_is_shown_or_saved`、`test_saving_cleans_the_result_again` 都拿一個假密碼字串比對整份輸出與所有寫入。
- E5-2：`test_import_repo_pushes_only_to_the_sandbox_whatever_git_config_says` 用真的 git，改寫成功時假目的地真的會收到 commit；另外檢查 push 的工作目錄、環境與參數。五種情境都針對舊腳本的行為。
- E5-3、6、7、8、9、12：`access`、`require_board_editor`、`spec_state`、票的序號與版本、`can_take_work`、註解的反例，各有直接的斷言。
- E4-5、6、13、7：截斷結果碼、分段延遲共用截止時間、密碼檔七種狀態、插入落空後的重讀，各有對應案例。
- 整合者的接線：`tests/unit/engine/test_auth_ad.py` 檢查了重查用自己的交易且有提交、503 與 audit、NUL、四種寫法共用額度。

**單元測試擋不住，只靠整合測試（我沒有跑）**
- E5-1 的唯讀角色：單元測試只比對 migration 的文字（`test_imports.py:198–205`）。
- E5-3 的清單 SQL、E5-10 的 advisory lock 與唯一鍵、E5-8 的 `for share`、E5-11 的游標查詢：單元測試用的是假連線（`test_imports.py:491–529`），它對任何 SQL 都回固定結果；`test_a_board_taken_meanwhile_is_409_not_500` 只確認有發出那句 lock。
- E4-7 的真實併發、E4-2 的實際 build、E4-6 在真 socket 上的行為。

**沒有測試**
- RE4 第 10 項（沒修，也沒測試）。
- 第 7 步遇到 `rejected` 的提案。
- MR 超過上限時標「至少」。

## 六、待確認

- **Planka 是否允許一般使用者不經驗證改自己的 Email。** 我的理解是可以（只要輸入目前密碼），第 3 項的失敗情境建立在這上面；我沒有可用的 Planka 可以驗證。即使不行，Planka 管理員仍然可以改任何人的 Email，所以結論（自動對應等於信任 Planka 端的 Email）不變，只是門檻不同。
- **`ldap3` 的逾時行為。** 沒讀原始碼。`ad.py:274`、`285–289` 自己在握手、bind、搜尋前設 socket 逾時，再加上呼叫端的 `join`（`ad.py:232`），所以呼叫端的十秒上限不依賴它；但握手逾時最後回報成 `connect` 還是 `timeout`，要看 `ldap3` 怎麼包例外，只影響設定頁顯示的字。
- **來源 repo 的 git 設定。** `scripts/import-repo.sh:55`、`78` 仍會讓 git 讀來源 repo 的設定。我檢查了已知會執行指令的設定在這兩個動作裡不會被用到，但這取決於 git 版本；來源 repo 本來就是執行者自己指定的，風險低。
- **哪些既有資料庫跑過舊版 0026**（第 4 項）：請整合者確認 ccs1 與 trial stack。

## 結論

changes_requested

必須先處理：第 1 項（RE4 #10 沒修）、第 2 項（`rejected` 卡死第 7 步）。第 3 項請在決定 Planka service user 權限的同時定案。其餘 minor 可以排進下一輪。
