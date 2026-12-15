# ADR-0006 Verifier 身份與 manifest 簽章

狀態：Proposed — **S0 有已知限制**｜日期：2026-12-11

- S0：manifest 用 HMAC-SHA256 簽章，key 存 `.state/verifier.key`（0600）。執行測試與簽章都在同一 Unix 身份（alarm）→ **不是獨立 verifier**，只能防止事後手改 PASS，不能防止同身份偽造。
- 目標（S4 前）：簽章移到受保護的 GitLab CI verifier job（專用 runner + protected variable），Agent 身份不可讀 key；或改用 Sigstore/SSH 簽章 + 公鑰驗證。
- 因此 S0 gate 的 `approval:independent_verifier` 列為 BLOCKED，直到 D-05 解決。

## 2026-12-11 補充（獨立審查 7ca18511 的結果）
已修正：review 記錄必須有 review_id/author/reviewer/candidate_sha/verdict；approval 只接受 JSON `true`；沒有 manifest 的 run 讓 gate NO-GO；run ID 不可重用；帶額外 runner 參數的 run 不進 gate bucket；gate 檢查 spec digest、stage、registry 的每個 test node、catalog 的 required_evidence；runner exit code 與結果需一致；trace/video 標為 restricted（含合成帳密與 bearer token）。

**仍未解決（因此 S0 不可能 GO）**：`reviews/<sha>.json`、`approvals.json`、`decisions.json` 是 repo 內未簽章檔案，HMAC key 與 runner 同一 Unix 身份 → runner 身份理論上可自行偽造 GO。解法需 D-05：簽章 key 與核准紀錄移到受保護 CI / owner 簽章（GPG/SSH signed commit 或 GitLab protected approval API），gate 只信任可驗簽的紀錄。合成 admin 密碼目前每個 stack 固定一組；S1 起改為每 run 輪替或以不錄製的 storage-state preflight 登入。
