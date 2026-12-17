# 第二階段 ADR 總表（ADR-0020 – ADR-0026）

狀態：全部 Accepted（owner 2026-12-17：「照建議，核准」）。待決事項全部依「建議」欄定案；第 8 題（第一個要搬的專案）與第 9 題的 Notion 目的地頁面仍待 owner 提供。日期：2026-12-17。
來源：owner 2026-12-17「上面討論到的功能都要做 還要有地方可以輸入notion api key 讓某些文件可以上notion 歸檔」。

| 項目 | ADR | 一句話 | 動到凍結驗收？ |
|---|---|---|---|
| F1 等待處理欄＋卡片問答 | [0020](ADR-0020-waiting-column-and-card-qa.md) | 看板加「等待處理」欄；agent 可出單選／多選／文字題；人在任務頁或卡片留言 `/cc answer` 回答 | 否 |
| F2 人工指定 agent | [0021](ADR-0021-manual-agent-assignment.md) | 任務頁與 `/cc assign` 指定開發 agent；審查、驗證維持自動且不同身分 | 否 |
| F3 AI 開專案、起草規格 | [0022](ADR-0022-agent-authored-projects-and-specs.md) | 規劃型 agent 產出專案提案與規格草稿；建立專案與核准規格都要人按 | 否（SPEC §3.4 已允許 agent 提出拆解） |
| F4 AD 登入 | [0023](ADR-0023-ad-login-ldaps.md) | LDAPS search + bind；第一次登入自動建立、無權限；本機帳號保留作備用 | 否 |
| F5 匯入既有專案 | [0024](ADR-0024-import-existing-projects.md) | 七步精靈：選 repo、評估、建看板、綁 repo、權限、agent、第一份規格 | 否 |
| F6 Notion 歸檔 | [0025](ADR-0025-notion-archive.md) | 設定頁輸入 key（只寫不讀、加密保存）；規格、任務摘要、測試報告、ADR 可歸檔 | 否（但屬 SPEC「外部 SaaS」非目標的範圍擴充） |
| F7 帳號與權限管理頁 | [0026](ADR-0026-user-and-permission-admin.md) | `user_admin` 在網頁管理帳號、角色、專案成員、預設授權 | 否 |

## 建議開發順序
1. F1 ＋ F2（卡片互動是核心；兩者共用 `/cc` 指令）
2. F7（F4、F6 的設定頁與權限都靠它）
3. F6
4. F3
5. F5（第 7 步需要 F3）
6. F4（需要測試用 LDAP 與一次 owner 在場的實機 smoke）

每一項：先寫會失敗的測試 → 實作 → 回歸 → PR。新案例（Q7／A7／G7／D7／I7／N7／U7）都是開發回歸，不進凍結 catalog。

## 需要 owner 決定的事（彙總）
| # | 項目 | 問題 | 建議 |
|---|---|---|---|
| 1 | F1 | 誰能回答 agent 的問題 | operator 與 owner；標為重大的題目限 owner |
| 2 | F1 | 沒人回答多久提醒、每任務最多幾題 | 24 小時、5 題；永不自動回答 |
| 3 | F1 | 既有看板是否全部補「等待處理」欄 | 是 |
| 4 | F2 | 是否可指定審查者 | 否 |
| 5 | F3 | 誰可以要求 AI 開新專案；agent 可否主動提案 | 新角色 `project_creator`＋專案 owner；可主動提案但要人受理 |
| 6 | F4 | AD 使用者第一次登入的預設權限；是否限定某 AD 群組才能登入 | 預設無權限，由管理員開 |
| 7 | F4 | 是否做 AD 群組對應角色；Planka 是否也要 AD 登入 | 之後再做；Planka 先維持現狀 |
| 8 | F5 | 第一個要搬的專案；是否需要匯入既有待辦 | 先挑小專案；待辦匯入之後再說 |
| 9 | F6 | 歸檔哪些類型、哪些自動；Notion 目的地頁面 | 四種都可手動，自動預設全關 |
| 10 | F6／F7 | 管理角色要分開還是合併 | 分開：`repo_admin`（系統整合）與 `user_admin`（帳號） |

## 安全事項
- AD 查詢帳號密碼與 Notion key 已存放於伺服器端 `.state/*.env`（0600，未進版控）。兩者都曾以明文出現在對話中，建議設定完成後更換。
- 本 repo 在 GitHub 上是公開的：ADR 不記錄公司 AD 的主機名稱、DN、帳號。
