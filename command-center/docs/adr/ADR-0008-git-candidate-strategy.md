# ADR-0008 Git candidate 與合併策略（提案，待 GitLab 事實）

狀態：Draft — 依 D-02 結果定案｜日期：2026-12-11｜Workstream：W6

- 每個 attempt：runner 在自己的 clone 建 `agent/<task-id>/<attempt-id>` worktree，產生 git bundle + head SHA；Git broker（唯一持有寫入 token 的身份）在隔離 clone 驗證 base 祖先、允許路徑、大小，關閉 hooks/filters/submodule 後 push。
- Candidate：若 GitLab tier 支援 merged results pipeline 則使用；否則 broker 建 `cc/candidate/<task-id>/<n>` = merge(target_sha, head_sha)，驗證在 candidate 上跑，合併前確認 target SHA 未變、合入 tree == 已驗證 tree，不一致就重驗。
- 禁止 force-push、直接 push main、任意 tag；MR 用 operation key marker 去重；回查 SHA/tree 才算合併。
- 預設跨 provider 審查（Claude dev → Codex review，反之亦然）。
