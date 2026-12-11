# Phase 0 調查報告（脫敏）

日期：2026-12-11｜執行身份：alarm（operator）｜方式：唯讀盤點 + 隔離測試環境｜機器可讀版本：`make doctor`（`scripts/doctor.sh`，B0-004 的驗收對象）

> 本報告只記錄實際觀察到的事實。沒有讀取任何 token、auth.json、env 檔或其他帳號的 HOME；沒有停止或修改任何既有服務。

## 1. Planka 原始碼、版本、授權、API

| 項目 | 事實 | 證據 |
|---|---|---|
| Repo | fork `alarmz/planka`（GitHub），branch `master`，HEAD `2cf42382`（2026-11-06） | `git log` |
| 版本 | package.json `2.3.1`；隔離環境使用官方 image `ghcr.io/plankanban/planka:2.3.1@sha256:f767ab97…` | `deploy/s0/compose.yml` |
| fork 與 upstream 是否一致 | fork `master` == upstream `master`（`2cf42382`），比 tag `v2.3.1`（`27219fd3`）多 3 個 commit：SSO v1 升級腳本修正、CI start script、非 HTTP 通知 outgoing rules（8 files, +164/−3）。隔離 image 為 tag 2.3.1；這 3 個 commit 不影響 B0 驗收範圍，正式 pin 版本待 Owner 決定（ADR-0002） | `git ls-remote`（唯讀）、`git log 27219fd3..2cf42382` |
| 授權 | PLANKA Community License v1.1（Fair Use）。條文允許組織內部使用與修改；修改需保留 notices 並標示已修改；禁止作為商業託管服務。樹中 `.pe.` Pro/EE 檔案：0 | `LICENSE.md`、`LICENSES/` |
| REST API | 完整 REST（projects/boards/lists/cards/comments/attachments/webhooks/users…）；`server/generate-swagger.js` 可產生 OpenAPI | `server/config/routes.js` |
| 認證 | `POST /api/access-tokens` → bearer；第一次登入需接受條款（403 + pendingToken）；**per-user API key** 可用 | `access-tokens/*`、`users/create-api-key.js` |
| 附件下載 | `/attachments/:id/download/:file` 只接受 session cookie | 實測（B0-001） |
| Webhook | 原生支援，可限 project/board/user scope；外送 header 為**靜態 Bearer token，無 HMAC 簽章、無 timestamp** | `helpers/utils/send-webhooks.js` |
| 前端 | React + Redux + react-beautiful-dnd；沒有 `data-testid`，E2E 用 role/label/placeholder 與 Semantic UI class | `client/src` |

結論見 ADR-0003：Engine 只走 API + webhook（必回查權威狀態）+ 定期 reconcile；不碰 Planka DB；拖到 Done 只能事後偵測並回滾。

## 2. node17 環境

| 項目 | 事實 |
|---|---|
| OS | Rocky Linux 9.7，kernel 5.14.0-611.5.1.el9_7，SELinux **Enforcing** |
| 資源 | 32 vCPU、250 GiB RAM（約 160 GiB 可用）；/opt 剩 11 TB；/home 共用 28 TB（67%） |
| 工具 | Docker 29.9.3 + Compose v5.7.0、Podman 5.6.0、Node 22.23.2、Python 3.9（系統）/ 3.12.11（uv）、git 2.52、PostgreSQL client 13.23、ffmpeg 7.1.5、Chrome 151、glab 1.128；**asciinema 未安裝**（改用 `script(1)`） |
| 共用服務 | 節點上已有 Kandev、Paperclip、Archon、meshfix、mdx-slides-video、agentscop 等容器與服務（多個 PostgreSQL 埠 55432/55433/55440/55441/15432…） |
| 隔離埠 | 選用 47000–47999（調查時未被佔用），只綁 127.0.0.1 |
| 安全觀察 | operator 帳號 **alarm 具 passwordless sudo 且在 docker group**（等同 root）。Engine/runner 不得以此身份執行；本次未使用 sudo 存取其他帳號 |

## 3. GitLab

- `glab` 已安裝且有預設 host（公司自架 GitLab）。**沒有核准的 sandbox project、token scope、TLS CA、tier、branch protection 資訊** → S4 與 GitLab CI 相關項目 **BLOCKED（D-02）**。
- 未讀取 glab 設定中的任何 token。

## 4. 八個 Agent 執行帳號

| 帳號 | uid | HOME | operator 可讀 | CLI 認證 / 席位 |
|---|---|---|---|---|
| claude-ai01 | 1002 | 0700 | 否 | 未驗證 |
| claude-ai02 | 1003 | 0700 | 否 | 未驗證 |
| claude-mis | 1004 | 0700 | 否 | 未驗證 |
| claude-alarmchang | 1005 | 0700 | 否 | 未驗證 |
| codex-ai01 | 1006 | 0700 | 否 | 未驗證 |
| codex-ai02 | 1007 | 0700 | 否 | 未驗證 |
| codex-mis | 1008 | 0700 | 否 | 未驗證 |
| codex-alarmchang | 1009 | 0700 | 否 | 未驗證 |

- 全域 CLI：`claude` 2.1.341、`codex-cli` 0.175.0。
- **這些帳號目前已有 `agentctl`/`codex` 程序在執行**（推測為既有 Kandev），本系統不可假設可獨佔（D-06）。
- 各帳號認證需 admin 以該帳號身份執行狀態探測（不得 dump token）→ D-03。

## 5. 隔離測試環境（已建立、已驗證）

- Compose stack `ccs0`：Planka 2.3.1 + PostgreSQL 16（digest 鎖定），127.0.0.1:47100，合成帳號，secrets 只在 `.state/`（0600、gitignored）。
- Playwright 1.66.0 + Chromium headless shell 1259；zh-TW / Asia/Taipei / 1440x900；video/trace/screenshot 全開；retries 0。
- 備份/還原驗證以獨立 stack `ccs0r`（47101）進行，用完 purge。

## 6. 需人類決策（集中列出；其餘不阻擋的工作已依規格預設繼續）

| ID | 決策 | 影響 |
|---|---|---|
| D-01 | 公司法務確認 PLANKA Community License 內部修改條款 | B0-004、任何 Planka patch |
| D-02 | GitLab sandbox project、CA、token scopes、tier、branch protection、CI runner | 正式開發 repo、CI、整個 S4 |
| D-03 | 8 帳號 CLI 認證/席位狀態由 admin 探測；headless 自動化政策 | S2 systemd units、S6 live |
| D-04 | LLM 資料外送政策與成本預算 | S6/S7 live |
| D-05 | 獨立 reviewer 身份（codex-*）與受保護 CI verifier | 每個 gate 的 review / verifier 檢查 |
| D-06 | 8 帳號已被既有 agentctl 使用：共用或另建專用帳號 | W3 runner 隔離設計 |
