# ADR-0007 契約凍結流程

狀態：Proposed｜日期：2026-12-11｜Owner：W1（claude-ai01），審查：codex-ai01

- `contracts/openapi/engine-v1.yaml`（1.0.0-draft.1）與 `contracts/schemas/*.json` 目前是 **DRAFT**。凍結條件：Owner 核准 + 獨立 reviewer + B0-006 contract tests 綠燈。凍結後改 `info.version: 1.0.0` 並打 tag `contracts-v1.0.0`。
- 凍結後變更：只允許向後相容的新增（optional 欄位、新 endpoint）；破壞性變更需 v2 路徑或 schema_version+1、ADR、consumer 同步。
- 每個 schema 必須有 valid + invalid fixture（B0-006 測試強制）。
