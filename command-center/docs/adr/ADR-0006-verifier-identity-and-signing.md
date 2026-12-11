# ADR-0006 Verifier 身份與 manifest 簽章

狀態：Proposed — **S0 有已知限制**｜日期：2026-12-11

- S0：manifest 用 HMAC-SHA256 簽章，key 存 `.state/verifier.key`（0600）。執行測試與簽章都在同一 Unix 身份（alarm）→ **不是獨立 verifier**，只能防止事後手改 PASS，不能防止同身份偽造。
- 目標（S4 前）：簽章移到受保護的 GitLab CI verifier job（專用 runner + protected variable），Agent 身份不可讀 key；或改用 Sigstore/SSH 簽章 + 公鑰驗證。
- 因此 S0 gate 的 `approval:independent_verifier` 列為 BLOCKED，直到 D-05 解決。
