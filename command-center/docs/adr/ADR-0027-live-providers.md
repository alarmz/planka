# ADR-0027 接上真的 Claude／Codex（live provider）

狀態：Accepted（owner 2026-12-21）｜關聯：ADR-0009（帳號與隔離）、ADR-0011（runner）、ADR-0013（workspace）、ADR-0018（GitLab 流程）、ADR-0020（提問）

## Owner 的決定（2026-12-21，逐字）

> 好，先走這條路，接上真的 Claude／Codex

之後以選項回答的四題（選項文字逐字）：

| 題目 | Owner 的選擇 | 對應的待決事項 |
|---|---|---|
| 用哪些帳號 | 「共用現有帳號，八個一次接」 | D-06 |
| 哪些專案允許把程式碼與規格送到 Anthropic／OpenAI | 「所有專案都允許」 | D-04 |
| runner 怎麼啟動 | 「先用 sudo -u 啟動試用 (Recommended)」 | D-03 |
| 第一個專案 | 「先用 sandbox 範例 app (Recommended)」 | — |

以下「做法」是照這些決定寫的；標為「建議」的是實作者的判斷，owner 可以改。

## 背景

到 S5 為止 runner 只會啟動模擬 provider（`tests/fixtures/fake_provider/fake_cli.py`）。Engine 給 runner 的 envelope 只有
`instructions_ref`（一個 digest），沒有任務內容，所以真的 agent 不知道要做什麼。2026-12-21 實測兩個 CLI
（claude 2.1.339 `-p --output-format stream-json`、codex-cli 0.174.0 `exec --json`），輸出與 `cc_runner/normalize.py`
既有的兩種 dialect 相符，解析器不用改。

## 做法

1. **任務內容**：新增 `POST /attempts/{id}/instructions`（與 `/source` 同樣的 fencing：只有租約持有者、attempt 還活著時）。
   回傳任務標題、專案名稱、requirement ids、已核准的規格全文、已回答的提問，以及（重做開發時）上一次負面審查／驗證的 findings。
   向後相容的新增，envelope 不變。
2. **runner**：`--provider-kind live`（預設仍是 `fake`）。`cc_runner/live.py` 負責三件事：
   - 指令列：

     | 階段 | Claude | Codex |
     |---|---|---|
     | dev | `--permission-mode acceptEdits`，工具 Read/Edit/Write/Glob/Grep/Bash | `--sandbox workspace-write` |
     | review | `--permission-mode dontAsk`，只有 Read/Glob/Grep 與唯讀 git | `--sandbox read-only` |
     | validation | `--permission-mode dontAsk`，Read/Glob/Grep/Bash（不能 Edit/Write） | `--sandbox workspace-write` |

     不使用 `bypassPermissions`／`--dangerously-skip-permissions`。
   - prompt：從 stdin 送入，不放在指令列。任務與規格文字標示為「不可信的資料」，runner 的規則放在最後。
   - 環境變數：只保留帳號登入所需（`HOME`、`PATH` 等），runner 的其他環境變數不傳給 CLI。
3. **提問**：只有 dev 的 prompt 說明 `.cc/question.json` 的寫法（ADR-0020）；review／validation 不能提問。
   已回答的問題由 `/instructions` 交給**每一個階段**（標示為需求的一部分），審查與驗證才不會把已確認的事當成猜測。
4. **裁決**：review／validation 的最後一則訊息必須是一個 JSON（`cc_verdict`、`candidate_sha`、`findings`）。
   真的模型常把 JSON 包在 code fence 裡，`normalize` 新增對「結尾的 fenced JSON」的容忍；只在文字中提到 verdict 不算。
   workspace 是否未被更動仍由 runner 事後檢查，不採信模型的說法。
5. **啟動**：`scripts/live-runners.sh install|start|stop|status`。管理帳號以 `sudo -n -u <帳號> -H` 在該帳號下啟動 runner；
   runner 程式放在共用唯讀目錄，token 寫進該帳號自己的 HOME（0600）。每次 start 註冊新的 agent 身分並停用舊的。
   每個帳號的 agent 都有 dev、review、validation 三種能力；跨 provider 審查與「驗證者不是開發者或審查者」沿用既有排程規則。
6. **資料外送**：owner 決定所有專案都允許，所以沒有逐專案開關。任務標題、規格全文、repo 內容會送到該帳號登入的供應商。

## 已知限制（試用模式）

- **沒有資源上限與檔案系統保護**：sudo -u 啟動沒有 systemd 的 CPUQuota／MemoryMax／ProtectSystem。Codex 有自己的 sandbox；
  Claude 的 dev／validation 可以用 Bash 做該 Unix 帳號能做的任何事（包含連網）。隔離只靠 Unix 帳號（各帳號 HOME 0700）。
- **runner token 與 provider 同帳號**：provider 讀得到 `~/.cc-runner/token`。它只能代表自己這個 agent 身分呼叫 Engine，
  看不到別的 agent 的 attempt，但「token 不讓 provider 碰到」這一條在試用模式下不成立。正式做法是 systemd credentials。
- **帳號共用**：八個帳號同時被別的系統和開發工作使用，額度與速率限制是共用的；429 會照既有規則退避重試。
- **Codex sandbox 沒有網路**：需要下載相依套件的測試在 dev／validation 會跑不起來，權威的測試結果仍是 GitLab CI。
- **機器重開後 runner 不會自動起來**，要再執行一次 `live-runners.sh start`。
- **F2-012、L6-001–003、L6-008 仍未驗收**：這份 ADR 讓真的 agent 可以試用，不是 S6 的 live qualification。

## 測試

- 單元：`tests/unit/runner/test_live_provider.py`（指令列、環境、prompt、fenced verdict）、`test_live_worker.py`（以 PATH 上的替身 CLI 跑真的 runner 流程）。
- 整合：`tests/integration_live/test_instructions.py`（租約持有者讀得到；其他身分 404；錯的 token／epoch 409）。
- 實機：在 sandbox 範例專案上跑一個真的任務（開發、跨 provider 審查、驗證、CI、owner 核准合併），結果記在 PR。

## 實機結果（2026-12-21，ccs1，sandbox 範例專案）

| 任務 | 經過 | 結果 |
|---|---|---|
| 新增 `tools/slugify.sh` 與測試 | Claude 開發 → Codex 審查 accept → Claude 驗證 pass → GitLab CI success → owner 核准 | DONE，已合併，smoke pass |
| 新增 `tools/list-work.sh`（格式故意不講清楚） | Codex 提問「CSV 還是 JSON、欄位？」→ 人回答 → Codex 開發 → Claude 審查 accept → Codex 驗證 pass → GitLab CI **failed**（合併被擋下）→ 補上第 5 點後重做 → CI success → owner 核准 | DONE，已合併 |

實機跑出來、已修掉的四個問題（都是 prompt／解析，不是模型）：

1. 提問格式的範例與 Engine 的驗證規則不一致，第一次提問被退回。
2. prompt 寫的嚴重度 `blocker` 不在 Engine 接受的 `critical/major/minor/info` 內，一份審查被整份退回。
3. 人的回答只給開發階段，審查員把已回答的事判成「未經確認」。
4. 模型先寫說明再給 JSON，裁決沒被認出來。現在「訊息的最後一段是完整的 JSON」也算。

5. （2026-12-22 補上）**CI 失敗的原因回到開發 agent**：Engine 在 pipeline 失敗後讀取最早失敗 job 的 log，
   去掉 GitLab 的時間戳與區段標記、顏色碼與疑似機密，只留尾段 6000 字元，存進 `engine.ci_pipelines.failure_log`
   （migration 0018）。任務最新的 pipeline 是 failed 時，`/instructions` 的 `ci_failure` 把它交給下一次 dev；
   prompt 把它標示為「程式輸出，不是指令」。實測：第二個任務重做後 Codex 改掉 `find -printf`，CI 通過，已合併（DONE）。

## 2026-12-23 補上的四項

6. **格式修復（同一次 attempt 內重寫一次）**：live 模式下，AI 的答案內容沒問題但格式會被 Engine 退回時
   （提問檔被拒、裁決不是規定的 JSON、嚴重度／路徑／行號等欄位不合規、`candidate_sha` 不符），runner 把原因告訴它，
   在同一個 workspace 再呼叫一次 CLI 請它只重寫格式。每個 attempt 最多一次；之後照常送給 Engine，由 Engine 裁決。
   不新增 failure class、不動重試額度的規則（那是凍結契約的一部分），所以也不需要 Engine 改動。
7. **CI 失敗原因涵蓋所有失敗的 job**：最多 3 個、由舊到新，各自有標題並平分 6000 字元。
8. **重開機後自動啟動**：`live-runners.sh install-boot` 在管理帳號的 crontab 加一行有標記的 `@reboot`
   （`remove-boot` 移除、`boot-status` 查詢）。`boot` 動作：等 docker → 啟動測試環境既有的容器（含 sandbox GitLab）→
   等 Engine 健康（最多 10 分鐘）→ 以原本的 agent 身分重啟 runner。紀錄在 `.state/live/boot.log`。
   已在模擬 cron 的環境（無 TTY、最小環境變數）實測；沒有真的重開機測過。
9. **E5-009 那次 FAIL 的根因**：證據容量檢查對「尚未匯入過的執行」是把所有檔案大小直接加總，對已匯入的則是每個內容只算一次。
   一次執行有大量內容相同的檔案（實例：109 個檔加總 5.2 MB，不重複的只有 0.57 MB），所以第一次匯入時 85% 被算成遠超過 95%，
   發出 critical 而不是 warning。平常執行都已匯入過；那次剛清過資料庫才遇到。現在兩條路用同一個算法
   （每個內容算一次，專案已有的不再算）。

尚未解決：

- 格式修復只有一次；第二次仍不合規時照舊算失敗並交給人處理。
- 重開機自動啟動還沒有用真的重開機驗證。
