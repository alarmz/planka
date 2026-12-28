# ADR-0023：以公司 AD（LDAPS）登入 Command Center（F4）

狀態：Accepted（owner 2026-12-17：「照建議，核准」；待決事項依本文建議定案｜原提案：owner 2026-12-17，並提供 MDX-AD 連線方式）｜日期：2026-12-17｜階段：第二階段

相關：SPEC §3（「每個使用者身份透過受支援的 SSO/登入流程或獨立認證 + 綁定 Planka user ID…若現有 Planka 不能安全 SSO，先用獨立登入」）、
§11（session、稽核）、ADR-0010（獨立登入）、ADR-0019 §2.2（secret 不經瀏覽器）、ADR-0026（帳號管理頁）。

## 1. 背景

Command Center 現在只有本機帳號（`engine.users`，scrypt）。Owner 用 AD 帳號登入失敗，並提供了公司 AD 的 LDAPS 連線方式：

| 項目 | 值 |
|---|---|
| 名稱 | MDX-AD |
| 主機／埠 | 公司網域控制站，636（LDAPS，驗證憑證） |
| Base DN、查詢帳號 DN | 見伺服器上的設定檔（不寫進版控） |
| 篩選 | 人員、且帳號未停用（`userAccountControl` 停用位元） |
| 屬性 | 登入名 `sAMAccountName`、名 `givenName`、姓 `sn`、Email `mail` |
| 逾時 | 10 秒；自動建立使用者：是 |

主機名稱、DN、密碼等實際值存在 `.state/ad.env`（0600，未進版控），本文件不記錄。

2026-12-17 從這台主機檢查：636 埠 TLS 握手成功，憑證 CN 與主機名相符，由公司 CA 簽發，到期日 2027-09-23（未做 bind）。

## 2. 決定

### 2.1 登入流程（LDAP search + bind）
1. 使用者輸入帳號（接受 `alice`、`alice@公司網域`、`網域\alice` 三種寫法，一律正規化成 `sAMAccountName`）與密碼。
2. 該帳號若是本機帳號（`auth_source = local`）→ 走現有 scrypt 驗證，不碰 AD。
3. 否則：用查詢帳號 bind → 在 Base DN 下以「篩選 AND `sAMAccountName=<跳脫後的帳號>`」搜尋 → 必須剛好一筆 →
   用該筆的 DN 與使用者密碼再 bind 一次。成功即登入。
4. 安全要點：
   - 帳號值照 RFC 4515 跳脫後才放進 filter（防 LDAP injection）。
   - **空密碼直接拒絕**，不送 AD（AD 會把空密碼 bind 當成匿名成功）。
   - 只用 LDAPS、驗證憑證與主機名；不提供「略過憑證驗證」的開關。CA 憑證掛進 engine container。
   - 密碼只在記憶體中用於 bind，不寫入資料庫、log、稽核。
   - 沿用現有登入頻率限制與稽核（成功／失敗、來源 `ad`）。錯誤訊息對外一律「帳號或密碼錯誤」；AD 連不上時顯示「AD 目前無法連線」。

### 2.2 使用者資料（新 migration，編號於實作時依序取）
- `engine.users` 加 `auth_source`（`local`｜`ad`，預設 `local`）、`display_name`、`email`、`external_id`（AD `objectGUID`）、`last_login_at`；
  `password_hash` 對 AD 使用者為 NULL。
- 第一次以 AD 登入成功 → 自動建立使用者（owner 要求「自動建立使用者：是」），**不帶任何角色與專案權限**，登入後看到空的總覽與
  「請管理員開權限」提示。權限由管理員在帳號管理頁（ADR-0026）或預設授權規則開。
- 之後每次登入更新顯示名稱與 Email。以 `objectGUID` 認人：AD 改帳號名稱不會變成另一個人。
- 名稱衝突：已存在同名本機帳號時，該名稱永遠是本機帳號，AD 不會接手（避免有人在 AD 取名 `root` 取得權限）。

### 2.3 停用與登出
- AD 停用或刪除的帳號下次登入即失敗（篩選條件已排除停用帳號）。
- 既有 session：每 15 分鐘（`CC_AD_RECHECK_S`）在下一次請求時用查詢帳號重查一次；查不到或已停用 → 撤銷該使用者全部 session。
- AD 連不上時：既有 session 在其 TTL 內續用（不因 AD 故障把所有人踢出），新的 AD 登入失敗；本機管理帳號可登入處理。

### 2.4 設定與機密
- 非機密設定用環境變數（`CC_AD_*`：主機、埠、Base DN、篩選、屬性、逾時、自動建立）。
- 查詢帳號密碼放 `$CC_SECRETS_DIR/ad/bind_password`（不可 world-readable），**不經瀏覽器、不進資料庫**，沿用 ADR-0019 §2.2。
  本測試環境的值已存在 `.state/ad.env`（0600，未進版控）。
- 設定頁（`/settings/auth`，限 `user_admin`）只顯示：是否啟用、主機、憑證到期日、密碼檔「已設定／缺少／權限錯誤」、
  「測試連線」（TLS → 查詢帳號 bind → 搜尋一筆指定帳號，逐項 pass/fail，不顯示任何密碼）。
- AD 未設定時行為與現在完全相同（只有本機帳號）。

### 2.5 群組對應角色（第二步，可選）
- `engine.ad_group_roles`：AD 群組 DN → 全域角色或「某專案的角色」。登入時以巢狀群組查詢（`LDAP_MATCHING_RULE_IN_CHAIN`）計算，
  結果與手動授權取聯集，來源分開記錄（離開群組即失去群組帶來的權限，手動開的不受影響）。
- 第一版先做 2.1–2.4（手動開權限）；群組對應等 owner 提供群組清單後再做。

### 2.6 Planka
- Planka 只支援 OIDC 單一登入，不支援直接接 LDAP。要讓 Planka 也用 AD 帳號，需要一個 OIDC 提供者：
  (a) 公司已有的 Entra ID／ADFS；或 (b) 自架輕量 OIDC 橋接（例如 Dex，後端接同一台 LDAPS）。
- 第一版：Planka 維持自己的帳號。AD 使用者登入 Command Center **不會**自動對應 Planka 使用者；由管理員執行
  `engine-admin link-planka-user --username <帳號> --planka-identifier <Planka 帳號或 Email>` 指定，之後看板拖曳與卡片
  `/cc` 指令才會算這個帳號的操作。（2026-12-27 修訂，見下。）
- **2026-12-27 修訂（owner：「維持最小權限，改由管理員執行對應」）**：原文是「以 Email 自動對應同 Email 的 Planka 使用者」。
  實作後發現兩件事：(1) Planka 不讓非管理員看到別人的 Email，Engine 的 service user（`projectOwner`）查不到，要自動對應就得
  把 service user 升成 Planka 管理員；(2) Email 在 Planka 可以被修改，照 Email 對應等於讓能改 Planka Email 的人挑選自己的卡片
  操作要算誰的權限。因此：
  - 登入流程不再詢問 Planka，也不寫 `planka_user_id`；service user 維持 `projectOwner`。
  - 對應只由 `link-planka-user` 建立、`unlink-planka-user` 解除，兩者都寫 audit（`user.link_planka`／`user.unlink_planka`）。
  - 一位 Planka 使用者最多對應一個帳號：指令會拒絕已被別的帳號使用的 Planka 使用者，資料庫另有唯一索引
    （migration 0029）擋住同時執行的情況。升級時若已有重複，migration 會停下並列出帳號，由管理員決定保留哪一個。
  - 還沒對應的帳號可以正常使用 Command Center 網頁；只有「在 Planka 拖卡片／留 `/cc`」與「匯入時綁定既有看板」需要先對應。
- (b) 橋接列為後續獨立項目，另案決定。

### 2.7 測試方式
- 自動化測試**不連公司 AD**：在測試 compose 起一個測試用 LDAP（Samba AD 或 OpenLDAP＋AD schema），放假帳號。
- 公司 AD 只做一次由 owner 在場的人工 smoke（owner 自己輸入密碼）。

## 3. 驗收（D7-*，開發回歸）

| 案例 | 內容 |
|---|---|
| D7-001 | 測試 LDAP 的使用者第一次登入 → 自動建立、無任何權限；管理員開權限後看得到專案；三種帳號寫法都對到同一人 |
| D7-002 | 密碼錯、空密碼、不存在、AD 停用帳號 → 一律登入失敗且訊息相同；filter 特殊字元（`*`、`(`、`)`、`\`、NUL）不會查到別人 |
| D7-003 | 憑證不被信任或主機名不符 → 拒絕連線，不退回明文 LDAP；逾時 10 秒內回應 |
| D7-004 | AD 停用帳號後，既有 session 在重查週期內被撤銷；AD 離線時既有 session 續用、本機帳號可登入 |
| D7-005 | 同名本機帳號優先；AD 改名後仍是同一使用者（`objectGUID`） |
| D7-006 | 設定頁與 API、log、稽核都不含查詢帳號密碼與使用者密碼 |

凍結案例影響：無（未設定 AD 時行為不變；測試帳號都是本機帳號）。

## 4. 風險與建議
- **目前提供的查詢帳號從名稱看是管理用途的帳號**。建議請 IT 另開一個只有讀取權限的專用服務帳號給 Command Center。
- **這組密碼已貼在對話紀錄裡**，建議設定完成後請 IT 更換。
- 對象是唯讀網域控制站（RODC），搜尋與 bind 驗證可用；不需要寫入 AD。
- 新增相依套件 `ldap3`（純 Python）。

## 5. 待 owner 決定（2026-12-17 已依建議定案）
1. AD 使用者第一次登入的預設權限：建議「無」，由管理員開；或指定某個 AD 群組才允許登入（請提供群組）。
2. 是否要群組對應角色（2.5）；要的話請提供群組與角色的對照。
3. Planka 是否也要 AD 登入（2.6 的 a 或 b），或先維持現狀。
