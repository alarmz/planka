# ADR-0017：試用 stack（ccs2）

- 狀態：Proposed（待 owner 核准）
- 日期：2026-12-14

## 背景
使用者要先有一個可以實際操作的雛型，再依雛型修改。驗收用的 ccs1 每次正式驗收都會重建、清空，不適合試用。

## 決定
- 新增 `CC_STAGE=TRIAL`：stack 名稱 `ccs2`，Planka `127.0.0.1:47120`，Engine `127.0.0.1:47220`，Engine DB `127.0.0.1:47221`。
- 用 S1 的 compose，但 env 檔（`.state/trial.env`）、DB volume、證據目錄（`.state/evidence-trial`）、Engine image（`cc-engine:trial-local`）都獨立。
- 只綁 loopback（127.0.0.1）。開放給其他電腦需要 TLS 與網路設定，屬 owner 決定。
- `run-suite.sh` 拒絕 TRIAL：試用 stack 永遠不產生驗收證據，也不進 gate。
- 帳號仍是合成帳號、fake provider；接真的 Claude/Codex 帳號是 owner 決定（D-01..D-06）。

## 後果
- 跑驗收不會清掉試用資料；重建試用 stack 也不會換掉驗收用的 image。
- 管理腳本（engine-admin、engine-ctl、runner-ctl、git-inspect）帶 `CC_STAGE=TRIAL` 時操作試用 stack，否則照舊是 S1。
