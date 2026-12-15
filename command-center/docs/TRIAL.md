# 試用版（雛型）使用方式

這是雛型，不是正式版：S1、S2 gate 仍 BLOCKED，不能標 Done，也不能部署到正式環境。

## 啟動 / 更新
```bash
cd command-center
CC_STAGE=TRIAL scripts/env-up.sh      # 第一次會產生合成帳號（.state/trial.env，0600）
```
- Planka：http://127.0.0.1:47120
- Command Center：http://127.0.0.1:47220
- 帳號密碼在 `.state/trial.env`（只有這台主機的擁有者可讀，請勿外傳）。

## 停止
```bash
CC_STAGE=TRIAL scripts/env-down.sh   # 若有此腳本；資料保留在 docker volume
```

## 限制
- 只能從這台主機開（127.0.0.1）。
- agent 使用 fake provider，回應是模擬的，不會真的呼叫 Claude/Codex。
- 試用資料不是驗收證據。
