"""Generate the development task DAG (workplan/tickets.json + workplan/DAG.md) from the acceptance catalog + SPEC §7/§8.
Deterministic: same catalog -> same output. Statuses here are planning states, never acceptance results."""
from __future__ import annotations

import json
from collections import defaultdict
from pathlib import Path
from typing import Any

CC = Path(__file__).resolve().parents[2]
CATALOG = json.loads((CC.parent / "docs/Planka_AI_Command_Center_Spec_v1.0/acceptance-cases.json").read_text())["cases"]
STAGES = ["S0", "S1", "S2", "S3", "S4", "S5", "S6", "S7"]
WS = {  # SPEC §7 table: agent, reviewer, ownership scope
    "W1": ("claude-ai01", "codex-ai01", ["contracts/", "engine/domain/", "engine/db/", "docs/adr/"]),
    "W2": ("codex-ai01", "claude-ai02", ["engine/scheduler/", "tests/fault/scheduler/"]),
    "W3": ("claude-ai02", "codex-ai02", ["runner/", "deploy/systemd/"]),
    "W4": ("codex-ai02", "claude-mis", ["engine/adapters/planka/"]),
    "W5": ("claude-mis", "codex-mis", ["web/dashboard/", "web/graph/", "web/tasks/"]),
    "W6": ("codex-mis", "claude-alarmchang", ["git-broker/", "engine/review/"]),
    "W7": ("claude-alarmchang", "codex-alarmchang", ["web/studio/", "web/evidence/", "engine/evidence/", "engine/specs/"]),
    "W8": ("codex-alarmchang", "claude-ai01", ["tests/e2e/", "tests/fault/", "tests/security/", "tests/perf/", "tests/live/", "deploy/", ".gitlab-ci.yml", "Makefile"]),
}
DECISIONS = {"D-01": "License legal confirmation", "D-02": "GitLab sandbox/CA/tier/protection", "D-03": "8-account CLI auth/seat probe",
             "D-04": "LLM egress + cost policy", "D-05": "Independent reviewer identity + protected CI verifier", "D-06": "Agent accounts shared with existing agentctl"}

# Foundation (non-case) tickets: id, stage, ws, title, deps, blocked_by, status
FOUNDATION = [
    ("F-S0-W1-01", "S0", "W1", "Phase 0 inventory, Planka capability report, ADR-0001..0009", [], [], "IN_REVIEW"),
    ("F-S0-W1-02", "S0", "W1", "Freeze OpenAPI v1 + JSON Schemas (contracts-v1.0.0)", ["F-S0-W1-01"], [], "IN_REVIEW"),
    ("F-S0-W8-01", "S0", "W8", "Isolated stack, Playwright harness, evidence collector/verifier/gate, Makefile", ["F-S0-W1-01"], [], "IN_REVIEW"),
    ("F-S0-W8-02", "S0", "W8", "GitLab CI pipeline + protected verifier job + artifact retention", ["F-S0-W8-01"], ["D-02", "D-05"], "BLOCKED"),
    ("F-S1-W1-01", "S1", "W1", "Engine skeleton: FastAPI, Engine PG role/db, Alembic, domain transition service, outbox/inbox, idempotency", ["G-S0", "F-S0-W1-02"], [], "PLANNED"),
    ("F-S1-W2-01", "S1", "W2", "Scheduler: SKIP LOCKED claim, lease/epoch/fencing, partial unique indexes", ["F-S1-W1-01"], [], "PLANNED"),
    ("F-S1-W3-01", "S1", "W3", "Runner gateway client + fake provider CLI fixture (success/error/hang/auth/429/malformed/child procs)", ["F-S0-W1-02"], [], "PLANNED"),
    ("F-S1-W4-01", "S1", "W4", "Planka adapter: service API key, webhook inbox, reconcile loop, list-ID projection, echo suppression", ["F-S1-W1-01"], [], "PLANNED"),
    ("F-S1-W5-01", "S1", "W5", "Command Center web shell (React/TS, same-origin, auth) + task detail page", ["F-S0-W1-02"], [], "PLANNED"),
    ("F-S1-W7-01", "S1", "W7", "Evidence store + finalize + query API wired to collector/manifest", ["F-S1-W1-01", "F-S0-W8-01"], [], "PLANNED"),
    ("F-S2-W3-01", "S2", "W3", "systemd template units per agent account, cgroup limits, process-tree cancel", ["G-S1"], ["D-03", "D-06"], "BLOCKED"),
    ("F-S2-W5-01", "S2", "W5", "Agent Center UI (states, drain/enable/disable, requested/confirmed)", ["G-S1"], [], "PLANNED"),
    ("F-S3-W1-01", "S3", "W1", "RBAC per object, SSE with cursor/snapshot, revocation", ["G-S2"], [], "PLANNED"),
    ("F-S3-W7-01", "S3", "W7", "Specification Studio (Markdown, images, sessions, digest-bound approval, materialize)", ["G-S2"], [], "PLANNED"),
    ("F-S3-W5-01", "S3", "W5", "Global View + DAG (React Flow) + attention inbox", ["G-S2", "F-S3-W1-01"], [], "PLANNED"),
    ("F-S4-W6-01", "S4", "W6", "Git broker (bundle verify, safe config, controlled refs, MR dedup, candidate strategy)", ["G-S3"], ["D-02"], "BLOCKED"),
    ("F-S4-W6-02", "S4", "W6", "Cross-provider review pipeline + review schema", ["F-S4-W6-01"], ["D-05"], "BLOCKED"),
    ("F-S5-W7-01", "S5", "W7", "Test & Evidence Center UI (catalog, history, playback, isolated report origin)", ["G-S4"], [], "PLANNED"),
    ("F-S5-W8-01", "S5", "W8", "Retention, quota alarms, legal hold", ["G-S4"], [], "PLANNED"),
    ("F-S6-W3-01", "S6", "W3", "Live provider probes and adapters for claude/codex CLIs", ["G-S5"], ["D-03", "D-04"], "BLOCKED"),
    ("F-S6-W8-01", "S6", "W8", "Perf/soak/DR harness on representative environment", ["G-S5"], [], "PLANNED"),
    ("F-S7-W8-01", "S7", "W8", "Runbooks, rollback, UAT scripts for two sample projects", ["G-S6"], [], "PLANNED"),
]
# Which foundation tickets a case of (stage, ws) builds on
BASE = {
    ("S0", "W1"): ["F-S0-W1-01"], ("S0", "W4"): ["F-S0-W8-01"], ("S0", "W8"): ["F-S0-W8-01"],
    ("S1", "W1"): ["F-S1-W1-01"], ("S1", "W2"): ["F-S1-W2-01", "F-S1-W3-01"], ("S1", "W3"): ["F-S1-W3-01"],
    ("S1", "W4"): ["F-S1-W4-01", "F-S1-W5-01"], ("S1", "W7"): ["F-S1-W7-01", "F-S1-W5-01"],
    ("S2", "W2"): ["F-S2-W5-01"], ("S2", "W3"): ["F-S2-W3-01", "F-S2-W5-01"],
    ("S3", "W1"): ["F-S3-W1-01"], ("S3", "W2"): ["F-S3-W5-01"], ("S3", "W4"): ["F-S3-W5-01"], ("S3", "W5"): ["F-S3-W5-01"], ("S3", "W7"): ["F-S3-W7-01"],
    ("S4", "W6"): ["F-S4-W6-01", "F-S4-W6-02"],
    ("S5", "W7"): ["F-S5-W7-01"], ("S5", "W8"): ["F-S5-W7-01", "F-S5-W8-01"],
    ("S6", "W2"): ["F-S6-W3-01"], ("S6", "W3"): ["F-S6-W3-01"], ("S6", "W8"): ["F-S6-W8-01"],
    ("S7", "W8"): ["F-S7-W8-01"],
}
LIVE_BLOCK = {"live": ["D-03", "D-04"], "sandbox": ["D-02"], "fake": []}


def build() -> list[dict[str, Any]]:
    tickets: list[dict[str, Any]] = []
    for fid, st, ws, title, deps, blk, status in FOUNDATION:
        a, r, scope = WS[ws]
        tickets.append({"task_id": fid, "kind": "foundation", "stage": st, "workstream": ws, "agent": a, "reviewer": r, "title": title,
                        "requirement_ids": [], "case_ids": [], "depends_on": deps, "blocked_by_decisions": blk, "scope": scope, "status": status})
    for c in CATALOG:
        ws, st = c["owner"], c["stage"]
        a, r, scope = WS[ws]
        prev = [f"G-{STAGES[STAGES.index(st) - 1]}"] if st != "S0" else []
        deps = sorted(set(BASE.get((st, ws), [f"F-{st}-W8-01"] if any(f[0] == f"F-{st}-W8-01" for f in FOUNDATION) else []) + prev))
        blk = LIVE_BLOCK[c["profile"]] + (["D-01", "D-03", "D-06"] if c["case_id"] == "B0-004" else [])
        tickets.append({
            "task_id": f"T-{c['case_id']}", "kind": "acceptance", "stage": st, "workstream": ws, "agent": a, "reviewer": r,
            "title": c["title"], "requirement_ids": [c["requirement_id"]], "case_ids": [c["case_id"]], "profile": c["profile"], "mode": c["mode"],
            "given": c["given"], "when": c["when"], "then": c["then"], "required_evidence": c["required_evidence"],
            "depends_on": deps, "blocked_by_decisions": sorted(set(blk)), "scope": scope + [f"tests/{'e2e' if c['mode'] == 'ui' else 'terminal'}/"],
            "status": "PLANNED",
            "definition_of_done": ["RED run recorded (expected assertion failure)", "GREEN run", "build/lint/type", "unit+contract+integration",
                                   "real app E2E with video/trace/screenshots/logs", "independent review (not author, not own workstream)",
                                   "make gate STAGE=" + st + " GO on exact candidate", "merged + post-merge smoke"],
        })
    for i, st in enumerate(STAGES):
        members = [t["task_id"] for t in tickets if t["stage"] == st]
        tickets.append({"task_id": f"G-{st}", "kind": "gate", "stage": st, "workstream": "W8", "agent": "verifier (protected CI)",
                        "reviewer": "Owner", "title": f"Stage gate {st}: current + cumulative regression, GO/NO-GO/BLOCKED",
                        "requirement_ids": [], "case_ids": [], "depends_on": members + ([f"G-{STAGES[i - 1]}"] if i else []),
                        "blocked_by_decisions": ["D-05"], "scope": ["docs/acceptance/"], "status": "PLANNED"})
    return tickets


def check_acyclic(tickets: list[dict[str, Any]]) -> None:
    ids = {t["task_id"] for t in tickets}
    graph = {t["task_id"]: t["depends_on"] for t in tickets}
    for t in tickets:
        for d in t["depends_on"]:
            if d not in ids:
                raise ValueError(f"{t['task_id']} depends on unknown {d}")
    state: dict[str, int] = {}

    def visit(n: str) -> None:
        if state.get(n) == 1:
            raise ValueError(f"cycle at {n}")
        if state.get(n) == 2:
            return
        state[n] = 1
        for d in graph[n]:
            visit(d)
        state[n] = 2
    for n in graph:
        visit(n)


def render(tickets: list[dict[str, Any]]) -> str:
    by_stage_ws: dict[tuple[str, str], list[str]] = defaultdict(list)
    for t in tickets:
        if t["kind"] == "acceptance":
            by_stage_ws[(t["stage"], t["workstream"])].append(t["case_ids"][0])
    lines = ["# 開發任務 DAG（自動產生，勿手改；`uv run python tools/workplan/gen.py`）", "",
             "狀態是**規劃狀態**，不是驗收結果。驗收只看 `make gate STAGE=...` 與 evidence manifest。", "",
             "## 平行批次與依賴（foundation + 驗收群組 + stage gate）", "", "```mermaid", "flowchart LR"]
    for t in tickets:
        if t["kind"] == "foundation":
            mark = ":::blocked" if t["status"] == "BLOCKED" else ""
            lines.append(f'  {t["task_id"].replace("-", "_")}["{t["task_id"]}<br/>{t["agent"]}"]{mark}')
    for (st, ws), cases in sorted(by_stage_ws.items()):
        lines.append(f'  C_{st}_{ws}["{st}/{ws} cases ({len(cases)})<br/>{WS[ws][0]}"]')
    for st in STAGES:
        lines.append(f'  G_{st}{{"G-{st}"}}')
    edges = set()
    for t in tickets:
        src = t["task_id"].replace("-", "_") if t["kind"] != "acceptance" else f'C_{t["stage"]}_{t["workstream"]}'
        for d in t["depends_on"]:
            dt = next(x for x in tickets if x["task_id"] == d)
            dst = d.replace("-", "_") if dt["kind"] != "acceptance" else f'C_{dt["stage"]}_{dt["workstream"]}'
            if dst != src:
                edges.add(f"  {dst} --> {src}")
    lines += sorted(edges)
    lines += ["  classDef blocked fill:#fde2e1,stroke:#c0392b", "```", "", "## 需人類決策（阻擋項）", "", "| ID | 決策 | 阻擋的 tickets |", "|---|---|---|"]
    for did, txt in DECISIONS.items():
        hit = [t["task_id"] for t in tickets if did in t["blocked_by_decisions"] and t["kind"] != "gate"]
        lines.append(f"| {did} | {txt} | {', '.join(hit) if hit else '—'} |")
    lines += ["", "## Workstream 分派（SPEC §7）", "", "| WS | Agent | 獨立 reviewer | Ownership | tickets |", "|---|---|---|---|---|"]
    for ws, (a, r, scope) in WS.items():
        n = sum(1 for t in tickets if t["workstream"] == ws and t["kind"] != "gate")
        lines.append(f"| {ws} | {a} | {r} | {', '.join(scope)} | {n} |")
    lines += ["", "## 全部 tickets", "", "| Task | Stage | WS | Agent → Reviewer | Case / Req | Depends on | Blocked by | Status |", "|---|---|---|---|---|---|---|---|"]
    for t in tickets:
        lines.append(f"| {t['task_id']} | {t['stage']} | {t['workstream']} | {t['agent']} → {t['reviewer']} | "
                     f"{' '.join(t['case_ids'] + t['requirement_ids']) or t['title']} | {', '.join(t['depends_on'][:6])}{' …' if len(t['depends_on']) > 6 else ''} | "
                     f"{', '.join(t['blocked_by_decisions']) or '—'} | {t['status']} |")
    return "\n".join(lines) + "\n"


def render_packet(ws: str, tickets: list[dict[str, Any]]) -> str:
    agent, reviewer, scope = WS[ws]
    mine = [t for t in tickets if t["workstream"] == ws and t["kind"] != "gate"]
    ready = [t for t in mine if t["status"] == "PLANNED" and not t["blocked_by_decisions"] and t["stage"] in ("S0", "S1")]
    lines = [f"# Workstream 任務包 {ws} — {agent}", "",
             "> Bootstrap 派工包（KICKOFF §5）：尚未有 Engine 可自動派工；本檔是可交給該帳號 CLI 執行的任務說明。**未啟動任何 Agent。**", "",
             f"- 執行帳號：`{agent}`（認證/席位未驗證，見 D-03；不得共用他人憑證）",
             f"- 獨立 reviewer：`{reviewer}`（跨 provider；不得自審）",
             f"- 可寫範圍（ownership）：{', '.join('`' + s + '`' for s in scope)}；contracts/migrations/CI/lockfile 只由指定 owner 修改",
             f"- Branch：`ws/{ws.lower()}/<task-id>`，從最新整合 candidate 切出；不得 push main / force push", "",
             "## 必須遵守（摘自 AGENTS.md / SPEC §9）", "",
             "1. 先寫測試並在 baseline 執行出**斷言失敗**的 RED（保存 run ID、exit code、失敗訊息），再最小實作到 GREEN。",
             "2. `make lint`、`make test-unit`（line≥90%/branch≥80%）、contract、integration 全綠；重構後重跑。",
             "3. 啟動隔離真 app（`make env-up`），跑 `make test-e2e CASE=...`；UI case 必有影片/trace/截圖/assertion/log，terminal case 必有錄製/command log/assertion/log。",
             "4. 失敗：先保存失敗 run、加 regression test、修正、同配置重跑；舊證據不刪。",
             "5. 交 reviewer 審查；`make gate STAGE=...` GO 且 owner 核准才可合併；合併後 smoke 通過才 Done。",
             "6. 回報格式：Workstream / Task / Stage / status / base&head SHA / changed files / RED&GREEN run IDs / commands&exit codes / cases PASS FAIL BLOCKED / artifact paths / risks / next / reviewer。未執行寫 NOT_RUN。", "",
             "## 可先平行撰寫測試與 fixture（SPEC §7：依 draft 契約先做 RED 測試；依賴未 Done 前不可合併、不可宣告完成）", ""]
    lines += [f"- **{t['task_id']}** ({t['stage']}) {t['title']} — depends on: {', '.join(t['depends_on']) or '—'}" for t in ready] or ["- （無；等待上游 gate）"]
    lines += ["", "## 全部 tickets", ""]
    for t in mine:
        lines.append(f"### {t['task_id']} — {t['title']}")
        lines.append(f"- Stage {t['stage']}｜Status {t['status']}｜Depends on: {', '.join(t['depends_on']) or '—'}｜Blocked by: {', '.join(t['blocked_by_decisions']) or '—'}")
        if t["kind"] == "acceptance":
            lines += [f"- Requirement {t['requirement_ids'][0]}｜Case {t['case_ids'][0]}｜Profile {t['profile']}｜Mode {t['mode']}",
                      f"- Given：{t['given']}", f"- When：{t['when']}", f"- Then：{t['then']}",
                      f"- 必要證據：{', '.join(t['required_evidence'])}"]
        lines.append("")
    return "\n".join(lines)


def main() -> None:
    tickets = build()
    check_acyclic(tickets)
    out = CC / "workplan"
    out.mkdir(exist_ok=True)
    (out / "tickets.json").write_text(json.dumps({"schema_version": 1, "generated_from_catalog_revision": 1, "tickets": tickets}, ensure_ascii=False, indent=1))
    (out / "DAG.md").write_text(render(tickets))
    (out / "packets").mkdir(exist_ok=True)
    for ws in WS:
        (out / "packets" / f"{ws}.md").write_text(render_packet(ws, tickets))
    print(f"{len(tickets)} tickets; acyclic; {sum(t['kind'] == 'acceptance' for t in tickets)} acceptance")


if __name__ == "__main__":
    main()

