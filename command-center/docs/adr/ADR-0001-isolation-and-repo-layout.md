# ADR-0001 隔離開發與 repo 佈局

狀態：Proposed（待 Owner 核准）｜日期：2026-12-11｜Workstream：W1/W8

## 背景
SPEC §7 建議獨立 repo，內含 `planka/` 子目錄。實際可用的是 Planka fork `alarmz/planka`（GitHub，package 2.3.1，HEAD 2cf42382），沒有指定的公司 GitLab 開發 repo。AGENTS.md 禁止直接 push main、修改正式系統。

## 決策
- 在 fork 的 feature branch `cc/phase0-s0` 上開發；不 push、不 merge `master`，直到 Owner 指定正式開發 repo（GitLab sandbox，見 D-02）。
- Planka upstream 程式碼保留在 repo 根目錄（等同 SPEC 的 `planka/`），**不修改**；新產品程式碼全部放在 `command-center/`，結構對應 SPEC §7（contracts/、engine/、runner/、web/、git-broker/、deploy/、tests/、scripts/、docs/adr/）。
- 規格包原樣保存在 `docs/Planka_AI_Command_Center_Spec_v1.0/`，spec digest 由它計算。
- 遷移到 GitLab repo 時以 `git subtree split -P command-center` 或整 repo 遷移，由 Owner 決定。

## 後果
- Planka upstream 不改 → 原生功能無退化風險；需要 patch 時另開 ADR（最小 patch + notices）。
- 在取得 GitLab repo 前，protected main / CI ownership 無法驗證 → S0 gate BLOCKED。
