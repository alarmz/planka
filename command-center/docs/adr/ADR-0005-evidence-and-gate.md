# ADR-0005 證據目錄、manifest 與 machine gate

狀態：Proposed｜日期：2026-12-11｜Workstream：W8（gate 本身需他人審查）

- 目錄：`artifacts/<project>/<stage>/<candidate-sha>/<run-id>/`，對應 SPEC §10；run ID 是 UUIDv4，永不覆寫。`env-down` 不刪 artifacts。
- 每個 run 產生 `manifest.json`（符合 `contracts/schemas/evidence-manifest.schema.json`），每個 artifact 有 bytes + sha256；UI case 必須 video、trace、final/checkpoint screenshot、assertion_result、service_log；terminal case 必須 command_log、assertion_result、service_log，另附 `script(1)` terminal recording（asciinema 未安裝）。
- Verifier 檢查：schema、簽章、路徑（拒 `..`、symlink、跳出 run 目錄）、大小/hash、magic bytes、ffprobe 可解碼影片、result 參照存在的 evidence、PASS 至少 1 個 assertion。
- Gate：只算同一 candidate SHA 的 run；當期 + 所有前期 stage 的 required cases；FAIL/flaky/evidence error/自審 → NO-GO；缺 case、未登錄、SKIPPED/BLOCKED/INFRA_ERROR、缺 review、缺 approval → BLOCKED；全部 pass 才 GO。
- 同一 candidate 先 FAIL 後 PASS = FLAKY → NO-GO。
- Terminal test 以 `BLOCKED:` 前綴表示需人類決策；collector 對應為 BLOCKED（永遠不是 PASS）。
- Console error：預設全部 fail；測試只能以 `consoleGuard.allow(regex, why)` 宣告預期錯誤，原因寫入 `console-errors.json` 證據。
