# ADR-0009 八個 Agent 帳號與 runner 隔離

狀態：Proposed — 多項需 Owner/Admin 決策｜日期：2026-12-11｜Workstream：W3

## Phase 0 事實（唯讀）
- 8 個 Unix 帳號都存在：claude-ai01(1002)、claude-ai02(1003)、claude-mis(1004)、claude-alarmchang(1005)、codex-ai01(1006)、codex-ai02(1007)、codex-mis(1008)、codex-alarmchang(1009)；各自私有 group；HOME 0700，operator（alarm）不可讀。
- 全域 CLI：claude 2.1.341、codex-cli 0.175.0。**各帳號的認證/席位狀態未驗證**（需 admin 以該帳號身份執行 `probe`，且不得 dump token）。
- 這些帳號目前**已有 `agentctl` / codex 程序在執行**（推測屬既有 Kandev 系統）→ 不可假設可被本系統獨佔；需 Owner 確認共用或另建帳號（D-06）。
- operator 帳號 alarm 具 **passwordless sudo** 且在 docker group（等同 root）。Engine/runner **不得**以 alarm 執行；本專案沒有使用 sudo 查看其他帳號。

## 決策（提案）
- Runner 以 admin 建立的固定 systemd template unit（`cc-runner@<user>.service`）執行：`User=<agent>`、NoNewPrivileges、ProtectSystem=strict、PrivateTmp、CPUQuota/MemoryMax/TasksMax、限定 ReadWritePaths=workspace；無 sudo、無 docker socket。
- Runner 只透過 HTTPS + per-agent runner identity 向 Engine claim；envelope 不含憑證。
- S1/S2 fake provider 用同一套 unit 跑 fixture CLI；live 需 D-03/D-04。
- 先驗證 1 Claude（claude-ai01）+ 1 Codex（codex-ai01），再擴到 8 個。
