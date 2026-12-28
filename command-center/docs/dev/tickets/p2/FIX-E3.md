# FIX-E3：E3（F3 規劃 agent 後端與 runner）審查後的修正單

## 使用者原話
> （2026-12-17）上面討論到的功能都要做 還要有地方可以輸入notion api key 讓某些文件可以上notion 歸檔
> （2026-12-26）全部開工 平行開幹

你是 E3 的原開發者。獨立審查的結果在 `docs/dev/reviews/P2-RE3.result.md`，請先完整讀過，再照 `docs/dev/P2-CONTRACT.md` §1 的工作方式（TDD、只改自己擁有的檔案、不 commit）處理下面每一項。五個後端包都已合併。

## 要修的
| 審查項 | 要做到 |
|---|---|
| M1 | 規劃進行中 runner 定期送不含內容的 `progress` 事件，長時間的規劃不會被 `no_progress` 停掉。 |
| M2、m9 | 拿掉 Codex 指令的白名單。唯讀以 CLI 的唯讀沙箱與事後的「workspace 沒被動過」檢查為準；這一層只擋明確的寫入與推送（檔案變更事件、`git push`／`git commit` 之類），擋下時記錄。補測試：常見的讀取指令（帶引號的 `rg`、`sed -n`、`grep`、`find`、管線、`bash -lc` 包裝）不會讓 attempt 失敗。 |
| M3 | 規劃內容（構想、規格草稿、任務提案、留言、指示）的秘密偵測只用高信心的樣式（token 格式、私鑰區塊），不用 `名稱: 值` 規則。「password: 至少 12 字元」這種規格文字要能存檔。指示被擋時回報真正的原因，而且不重試。 |
| M4 | 提案可以終止：新動作 `reject`（狀態 `rejected`），`pending`、`awaiting_owner`、`needs_input`、`failed`、卡住的 `planning` 都可以按；指定 owner、提案人、`project_creator` 可按；寫 audit。agent 的名額不算 `rejected`。migration 0025 還沒上線，直接改它的狀態集合。 |
| M5 | dev 階段的提示加一小段說明「發現值得另開專案的構想時，可以單獨輸出一則 `{"kind":"proposal","idea":"…"}`；它只是建議，要人受理才會開始規劃」。為了這一項，`runner/cc_runner/live.py` 的 `prompt` 交給你改，只加這一段，不動其他內容。 |
| m1 | 規劃 attempt 租約遺失時，用實際的停止結果回報 recovery（比照 `run_provider`）。 |
| m2 | 規劃 attempt 卡在 `recovery_pending` → 開一筆 attention；M4 的 `reject` 能結束這種提案。 |
| m3 | 新專案提案的規劃失敗：attention 只給 `fleet_admin`；提案人與指定 owner 從提案本身的狀態與原因得知。 |
| m4（含 E5 審查的第 5 項） | `board_factory.create_project` 中途失敗後重跑不會再建一套：把已建立的 Planka 專案／看板 id 連同 `key` 先記下來（獨立於會回滾的交易），重跑時接著補齊缺的欄；回應遺失的情況也要能接續。Planka 的呼叫不要在持有提案列鎖的交易裡做。 |
| m5 | migration 0025 的 downgrade 在有規劃資料時也能執行。 |
| m7 | 指示拿不到（附件權限失效等）→ Engine 直接把提案標成失敗並寫真正的原因，不白白重試三次。 |
| m8 | `decide` 對沒有權限看的人也回 404。 |
| 「五、測試」列的缺口 | 補：`plan.run` 的成功路徑與提問路徑、workspace 被動過的偵測、`requires_owner` 的提問、`owner_required`、「同 key 不重建」要有不靠 mock 回傳既有列的測試。 |

## 整合者補充（建議）
- Q1（service user 在 Planka 可能沒有建專案的權限）：整合者會在測試 stack 實測；不行的話由整合者調整 service user 的角色。你維持用 service user、Planka 呼叫可注入即可。
- Q2：建好看板後，把指定 owner 與提案人（有綁定 Planka 身分的才做）加成看板成員，並確認 service user 自己是看板的 editor。沒有綁定 Planka 身分的人略過，不算失敗。
- Q3：已在這台機器確認 `codex exec --ephemeral` 與 `claude --tools` 都存在，不用改。
- Q4（AI 草稿與四眼原則）、Q5（AI 草稿一存檔，舊版本衍生的 READY 任務暫停派工）：這次不改，會回報給 owner 決定。
- m6（入口 A 選了 repo target 時規劃 agent 看不到 repo）：維持現狀，在回報的限制裡寫明。
- 新增或改動的端點（`reject`），把片段寫到 `.cc-dev/openapi.yaml`（只寫新增或改動的 path 與 schema）。
