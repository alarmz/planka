# ADR-0004 隔離測試環境、ports 與資料

狀態：Accepted for S0 harness（低風險，可逆）｜日期：2026-12-11｜Workstream：W8

- node17 是共用 HPC 節點，已有 Kandev、Paperclip、Archon、meshfix、mdx-slides-video 等服務；**一律不碰**。
- 保留 port 範圍 **47000–47999**、只綁 `127.0.0.1`；`scripts/lib.sh` 拒絕其他 port 及看似正式的 stack 名稱（prod/planka/kandev/paperclip/archon）。
- Compose stack：`ccs0`（S0 baseline，47100）、`ccs0r`（restore 驗證，47101，用完 purge）。
- 測試帳號全為合成資料（`admin@cc-test.invalid`）；密碼與 SECRET_KEY 由 `env-up.sh` 以 openssl 產生，存 `.state/s0.env`（0600，gitignored），不進 Git、不印出。
- 時區/語系：瀏覽器 zh-TW / Asia/Taipei，1440x900。
- E2E 從 S1 起每個 worker 建獨立 Planka project；S0 baseline 共用 stack 以 workers=1 執行。
