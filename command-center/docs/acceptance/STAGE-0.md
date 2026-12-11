# STAGE-0 驗收報告（S0 Baseline）

**判定：BLOCKED**（machine gate，`make gate STAGE=S0`，exit 2）。沒有失敗的 case，也沒有 evidence error。BLOCKED 的唯一原因是缺少人類決策、獨立 review 與 owner 核准（見下）。S0 **未 Done**。

| 項目 | 值 |
|---|---|
| Candidate SHA | `919bce16ed4a2942d5b46ce5a92a1f082bed0d8e`（branch `cc/phase0-s0`，未合併、未 push） |
| Base | upstream/fork `master` `2cf42382` |
| Spec digest | sha256(SPEC.md+AGENTS.md+ACCEPTANCE.md+acceptance-cases.json) = `fc4015173ea8…`（cli `spec_digest()`） |
| Gate 輸出 | `artifacts/command-center/S0/919bce16…/gate-20261211T092919Z.json` |
| Profile | fake（隔離 Planka 2.3.1 + PostgreSQL 16，127.0.0.1:47100；合成帳號） |
| Reviewer | 尚無符合規格的獨立 reviewer（D-05）。已做一次 **advisory** 審查（同 provider 的 fresh-context Claude agent，非獨立身份），其 10 項發現已修正，見 commit `919bce16` |

## Case 結果（candidate 919bce16）

| Case | 結果 | Run ID | 證據 |
|---|---|---|---|
| B0-001 原生看板 baseline | PASS | `53362cb9-95c7-4816-a5b4-b928c39ee8b4` | video、trace、final + 9 張 checkpoint、assertion JSON、console log、planka/postgres log；API 獨立驗證 list/卡片唯一/附件 bytes/留言/401 |
| B0-002 原生看板重啟 | PASS | `53362cb9-…` | 同上；容器 StartedAt 確實改變、DB 計數+卡片 digest+附件檔 digest 重啟前後一致 |
| B0-003 證據正反控制 | PASS | 正：`53362cb9-…`；反：`e56bb5b1-497d-423e-86ee-e8ebf68ceab7`（S0-negative-control bucket）；編排：`c93e1d17-…` | negative run 真的 FAIL（只有刻意的斷言失敗）、證據完整可讀、gate 對它判 NO-GO |
| B0-004 版本與授權盤點 | **BLOCKED** | `c93e1d17-3623-4c87-88ec-cf51bb28dc7c` | 報告內容與脫敏檢查 PASS；「無未解決阻擋決策」因 D-01..D-06 open → BLOCKED |
| B0-005 備份恢復 baseline | PASS | `c93e1d17-…` | 備份→新 stack `ccs0r`（47101）還原；計數、卡片 digest、13 個附件檔 digest 一致；`CC_DISPATCH_ENABLED=false`；無 engine/runner；還原 stack 已拆除 |
| B0-006 契約及門禁 baseline | PASS | `15718673-ae8d-4d4f-bbc2-3b375892bcea` | 37 個 contract tests（JSON Schema 2020-12、OpenAPI 3.1 驗證、valid/invalid fixtures、§4.1 路徑全覆蓋、gate 不放行無效 manifest），script(1) 錄製 |

## Gate 非 pass 的檢查

`blocked:case:B0-004`、`blocked:review`、`blocked:approval:license`、`blocked:approval:security_plan`、`blocked:approval:contracts_freeze`、`blocked:approval:independent_verifier`、`blocked:coverage`。

## TDD 與失敗→修正紀錄（所有 run 都保留，不覆寫）

| 類型 | Run / 證據 | 內容 |
|---|---|---|
| RED | `artifacts/.../S0/tooling/red-20261211T085023Z` | verifier/gate 對 stub 23 個斷言失敗 |
| GREEN | `green-20261211T085116Z` | 25 passed |
| RED（真缺陷） | `red-contract-20261211T085259Z` | OpenAPI YAML flow-map 未加引號的逗號 → null key；加 regression test 後修正 |
| RED | `red-collect-20261211T090037Z` → `green-collect-…090115Z` | collector |
| 真缺陷 | 無 manifest：`01391fcf…`（INFRA_ERROR.txt） | collector 不在 PYTHONPATH |
| 真缺陷 | `f0125376…` | verifier 擋下空的 service log → 加狀態快照 |
| 真缺陷 | `d29bcf76…` | `Failed: BLOCKED:` 被記成 FAIL → regression + 修正 |
| 真缺陷 | `0deaa403…` | PASS+BLOCKED 被誤標 FLAKY → regression + 修正 |
| RED | `red-approvals-20261211T091535Z` | 沒有 approvals 檔時 gate 不檢查 required approvals |
| RED | `red-review-20261211T092501Z` | advisory review 的 10 項發現（部分執行、未簽 review、消失的 run、exit code…） |

靜態檢查：ruff（pass）、mypy --strict（pass）、tsc（pass）。Unit + contract：119 passed；`cc_evidence` line 98% / branch ≈95%。

## 已知限制 / 風險

1. Verifier HMAC key、review/approval/decision 檔與 runner 同一 Unix 身份 → 不是獨立 verifier（ADR-0006，需 D-05）。
2. 沒有 GitLab repo/CI：protected main、CI artifact、clean-checkout 重跑都未驗證（D-02）。
3. trace/video 含合成 admin 密碼與 bearer token（已標 restricted；S1 起每 run 輪替）。
4. 只測 Chromium；Firefox 與 1280x720/小螢幕 smoke 留給 S1 起的 nightly。
5. 8 個 agent 帳號的 CLI 認證未驗證，且已被既有 agentctl 使用（D-03、D-06）。

## 要轉成 GO 所需

Owner 處理 D-01..D-06（至少 D-01、D-05 與 S0 四項 approval），由獨立身份（codex-*）審查 `919bce16..` 並寫入可驗簽的 review，在受保護 CI 重跑 `make regression` + `make gate STAGE=S0`。
