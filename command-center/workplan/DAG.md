# 開發任務 DAG（自動產生，勿手改；`uv run python tools/workplan/gen.py`）

狀態是**規劃狀態**，不是驗收結果。驗收只看 `make gate STAGE=...` 與 evidence manifest。

## 平行批次與依賴（foundation + 驗收群組 + stage gate）

```mermaid
flowchart LR
  F_S0_W1_01["F-S0-W1-01<br/>claude-ai01"]
  F_S0_W1_02["F-S0-W1-02<br/>claude-ai01"]
  F_S0_W8_01["F-S0-W8-01<br/>codex-alarmchang"]
  F_S0_W8_02["F-S0-W8-02<br/>codex-alarmchang"]:::blocked
  F_S1_W1_01["F-S1-W1-01<br/>claude-ai01"]
  F_S1_W2_01["F-S1-W2-01<br/>codex-ai01"]
  F_S1_W3_01["F-S1-W3-01<br/>claude-ai02"]
  F_S1_W4_01["F-S1-W4-01<br/>codex-ai02"]
  F_S1_W5_01["F-S1-W5-01<br/>claude-mis"]
  F_S1_W7_01["F-S1-W7-01<br/>claude-alarmchang"]
  F_S2_W3_01["F-S2-W3-01<br/>claude-ai02"]:::blocked
  F_S2_W5_01["F-S2-W5-01<br/>claude-mis"]
  F_S3_W1_01["F-S3-W1-01<br/>claude-ai01"]
  F_S3_W7_01["F-S3-W7-01<br/>claude-alarmchang"]
  F_S3_W5_01["F-S3-W5-01<br/>claude-mis"]
  F_S4_W6_01["F-S4-W6-01<br/>codex-mis"]:::blocked
  F_S4_W6_02["F-S4-W6-02<br/>codex-mis"]:::blocked
  F_S5_W7_01["F-S5-W7-01<br/>claude-alarmchang"]
  F_S5_W8_01["F-S5-W8-01<br/>codex-alarmchang"]
  F_S6_W3_01["F-S6-W3-01<br/>claude-ai02"]:::blocked
  F_S6_W8_01["F-S6-W8-01<br/>codex-alarmchang"]
  F_S7_W8_01["F-S7-W8-01<br/>codex-alarmchang"]
  C_S0_W1["S0/W1 cases (1)<br/>claude-ai01"]
  C_S0_W4["S0/W4 cases (1)<br/>codex-ai02"]
  C_S0_W8["S0/W8 cases (4)<br/>codex-alarmchang"]
  C_S1_W1["S1/W1 cases (1)<br/>claude-ai01"]
  C_S1_W2["S1/W2 cases (2)<br/>codex-ai01"]
  C_S1_W3["S1/W3 cases (1)<br/>claude-ai02"]
  C_S1_W4["S1/W4 cases (3)<br/>codex-ai02"]
  C_S1_W7["S1/W7 cases (1)<br/>claude-alarmchang"]
  C_S2_W2["S2/W2 cases (6)<br/>codex-ai01"]
  C_S2_W3["S2/W3 cases (7)<br/>claude-ai02"]
  C_S3_W1["S3/W1 cases (1)<br/>claude-ai01"]
  C_S3_W2["S3/W2 cases (2)<br/>codex-ai01"]
  C_S3_W4["S3/W4 cases (1)<br/>codex-ai02"]
  C_S3_W5["S3/W5 cases (3)<br/>claude-mis"]
  C_S3_W7["S3/W7 cases (4)<br/>claude-alarmchang"]
  C_S4_W6["S4/W6 cases (10)<br/>codex-mis"]
  C_S5_W7["S5/W7 cases (5)<br/>claude-alarmchang"]
  C_S5_W8["S5/W8 cases (5)<br/>codex-alarmchang"]
  C_S6_W2["S6/W2 cases (1)<br/>codex-ai01"]
  C_S6_W3["S6/W3 cases (3)<br/>claude-ai02"]
  C_S6_W8["S6/W8 cases (5)<br/>codex-alarmchang"]
  C_S7_W1["S7/W1 cases (1)<br/>claude-ai01"]
  C_S7_W8["S7/W8 cases (4)<br/>codex-alarmchang"]
  G_S0{"G-S0"}
  G_S1{"G-S1"}
  G_S2{"G-S2"}
  G_S3{"G-S3"}
  G_S4{"G-S4"}
  G_S5{"G-S5"}
  G_S6{"G-S6"}
  G_S7{"G-S7"}
  C_S0_W1 --> G_S0
  C_S0_W4 --> G_S0
  C_S0_W8 --> G_S0
  C_S1_W1 --> G_S1
  C_S1_W2 --> G_S1
  C_S1_W3 --> G_S1
  C_S1_W4 --> G_S1
  C_S1_W7 --> G_S1
  C_S2_W2 --> G_S2
  C_S2_W3 --> G_S2
  C_S3_W1 --> G_S3
  C_S3_W2 --> G_S3
  C_S3_W4 --> G_S3
  C_S3_W5 --> G_S3
  C_S3_W7 --> G_S3
  C_S4_W6 --> G_S4
  C_S5_W7 --> G_S5
  C_S5_W8 --> G_S5
  C_S6_W2 --> G_S6
  C_S6_W3 --> G_S6
  C_S6_W8 --> G_S6
  C_S7_W1 --> G_S7
  C_S7_W8 --> G_S7
  F_S0_W1_01 --> C_S0_W1
  F_S0_W1_01 --> F_S0_W1_02
  F_S0_W1_01 --> F_S0_W8_01
  F_S0_W1_01 --> G_S0
  F_S0_W1_02 --> F_S1_W1_01
  F_S0_W1_02 --> F_S1_W3_01
  F_S0_W1_02 --> F_S1_W5_01
  F_S0_W1_02 --> G_S0
  F_S0_W8_01 --> C_S0_W4
  F_S0_W8_01 --> C_S0_W8
  F_S0_W8_01 --> F_S0_W8_02
  F_S0_W8_01 --> F_S1_W7_01
  F_S0_W8_01 --> G_S0
  F_S0_W8_02 --> G_S0
  F_S1_W1_01 --> C_S1_W1
  F_S1_W1_01 --> F_S1_W2_01
  F_S1_W1_01 --> F_S1_W4_01
  F_S1_W1_01 --> F_S1_W7_01
  F_S1_W1_01 --> G_S1
  F_S1_W2_01 --> C_S1_W2
  F_S1_W2_01 --> G_S1
  F_S1_W3_01 --> C_S1_W2
  F_S1_W3_01 --> C_S1_W3
  F_S1_W3_01 --> G_S1
  F_S1_W4_01 --> C_S1_W4
  F_S1_W4_01 --> G_S1
  F_S1_W5_01 --> C_S1_W4
  F_S1_W5_01 --> C_S1_W7
  F_S1_W5_01 --> G_S1
  F_S1_W7_01 --> C_S1_W7
  F_S1_W7_01 --> G_S1
  F_S2_W3_01 --> C_S2_W3
  F_S2_W3_01 --> G_S2
  F_S2_W5_01 --> C_S2_W2
  F_S2_W5_01 --> C_S2_W3
  F_S2_W5_01 --> G_S2
  F_S3_W1_01 --> C_S3_W1
  F_S3_W1_01 --> F_S3_W5_01
  F_S3_W1_01 --> G_S3
  F_S3_W5_01 --> C_S3_W2
  F_S3_W5_01 --> C_S3_W4
  F_S3_W5_01 --> C_S3_W5
  F_S3_W5_01 --> G_S3
  F_S3_W7_01 --> C_S3_W7
  F_S3_W7_01 --> G_S3
  F_S4_W6_01 --> C_S4_W6
  F_S4_W6_01 --> F_S4_W6_02
  F_S4_W6_01 --> G_S4
  F_S4_W6_02 --> C_S4_W6
  F_S4_W6_02 --> G_S4
  F_S5_W7_01 --> C_S5_W7
  F_S5_W7_01 --> C_S5_W8
  F_S5_W7_01 --> G_S5
  F_S5_W8_01 --> C_S5_W8
  F_S5_W8_01 --> G_S5
  F_S6_W3_01 --> C_S6_W2
  F_S6_W3_01 --> C_S6_W3
  F_S6_W3_01 --> G_S6
  F_S6_W8_01 --> C_S6_W8
  F_S6_W8_01 --> G_S6
  F_S7_W8_01 --> C_S7_W1
  F_S7_W8_01 --> C_S7_W8
  F_S7_W8_01 --> G_S7
  G_S0 --> C_S1_W1
  G_S0 --> C_S1_W2
  G_S0 --> C_S1_W3
  G_S0 --> C_S1_W4
  G_S0 --> C_S1_W7
  G_S0 --> F_S1_W1_01
  G_S0 --> G_S1
  G_S1 --> C_S2_W2
  G_S1 --> C_S2_W3
  G_S1 --> F_S2_W3_01
  G_S1 --> F_S2_W5_01
  G_S1 --> G_S2
  G_S2 --> C_S3_W1
  G_S2 --> C_S3_W2
  G_S2 --> C_S3_W4
  G_S2 --> C_S3_W5
  G_S2 --> C_S3_W7
  G_S2 --> F_S3_W1_01
  G_S2 --> F_S3_W5_01
  G_S2 --> F_S3_W7_01
  G_S2 --> G_S3
  G_S3 --> C_S4_W6
  G_S3 --> F_S4_W6_01
  G_S3 --> G_S4
  G_S4 --> C_S5_W7
  G_S4 --> C_S5_W8
  G_S4 --> F_S5_W7_01
  G_S4 --> F_S5_W8_01
  G_S4 --> G_S5
  G_S5 --> C_S6_W2
  G_S5 --> C_S6_W3
  G_S5 --> C_S6_W8
  G_S5 --> F_S6_W3_01
  G_S5 --> F_S6_W8_01
  G_S5 --> G_S6
  G_S6 --> C_S7_W1
  G_S6 --> C_S7_W8
  G_S6 --> F_S7_W8_01
  G_S6 --> G_S7
  classDef blocked fill:#fde2e1,stroke:#c0392b
```

## 需人類決策（阻擋項）

| ID | 決策 | 阻擋的 tickets |
|---|---|---|
| D-01 | License legal confirmation | T-B0-004 |
| D-02 | GitLab sandbox/CA/tier/protection | F-S0-W8-02, F-S4-W6-01, T-G4-001, T-G4-002, T-G4-003, T-G4-004, T-G4-005, T-G4-006, T-G4-007, T-G4-008, T-G4-009, T-G4-010, T-R7-005 |
| D-03 | 8-account CLI auth/seat probe | F-S2-W3-01, F-S6-W3-01, T-B0-004, T-L6-001, T-L6-002, T-L6-003, T-L6-008, T-R7-001, T-R7-002 |
| D-04 | LLM egress + cost policy | F-S6-W3-01, T-L6-001, T-L6-002, T-L6-003, T-L6-008, T-R7-001, T-R7-002 |
| D-05 | Independent reviewer identity + protected CI verifier | F-S0-W8-02, F-S4-W6-02 |
| D-06 | Agent accounts shared with existing agentctl | F-S2-W3-01, T-B0-004 |

## Workstream 分派（SPEC §7）

| WS | Agent | 獨立 reviewer | Ownership | tickets |
|---|---|---|---|---|
| W1 | claude-ai01 | codex-ai01 | contracts/, engine/domain/, engine/db/, docs/adr/ | 8 |
| W2 | codex-ai01 | claude-ai02 | engine/scheduler/, tests/fault/scheduler/ | 12 |
| W3 | claude-ai02 | codex-ai02 | runner/, deploy/systemd/ | 14 |
| W4 | codex-ai02 | claude-mis | engine/adapters/planka/ | 6 |
| W5 | claude-mis | codex-mis | web/dashboard/, web/graph/, web/tasks/ | 6 |
| W6 | codex-mis | claude-alarmchang | git-broker/, engine/review/ | 12 |
| W7 | claude-alarmchang | codex-alarmchang | web/studio/, web/evidence/, engine/evidence/, engine/specs/ | 13 |
| W8 | codex-alarmchang | claude-ai01 | tests/e2e/, tests/fault/, tests/security/, tests/perf/, tests/live/, deploy/, .gitlab-ci.yml, Makefile | 23 |

## 全部 tickets

| Task | Stage | WS | Agent → Reviewer | Case / Req | Depends on | Blocked by | Status |
|---|---|---|---|---|---|---|---|
| F-S0-W1-01 | S0 | W1 | claude-ai01 → codex-ai01 | Phase 0 inventory, Planka capability report, ADR-0001..0009 |  | — | IN_REVIEW |
| F-S0-W1-02 | S0 | W1 | claude-ai01 → codex-ai01 | Freeze OpenAPI v1 + JSON Schemas (contracts-v1.0.0) | F-S0-W1-01 | — | IN_REVIEW |
| F-S0-W8-01 | S0 | W8 | codex-alarmchang → claude-ai01 | Isolated stack, Playwright harness, evidence collector/verifier/gate, Makefile | F-S0-W1-01 | — | IN_REVIEW |
| F-S0-W8-02 | S0 | W8 | codex-alarmchang → claude-ai01 | GitLab CI pipeline + protected verifier job + artifact retention | F-S0-W8-01 | D-02, D-05 | BLOCKED |
| F-S1-W1-01 | S1 | W1 | claude-ai01 → codex-ai01 | Engine skeleton: FastAPI, Engine PG role/db, Alembic, domain transition service, outbox/inbox, idempotency | G-S0, F-S0-W1-02 | — | PLANNED |
| F-S1-W2-01 | S1 | W2 | codex-ai01 → claude-ai02 | Scheduler: SKIP LOCKED claim, lease/epoch/fencing, partial unique indexes | F-S1-W1-01 | — | PLANNED |
| F-S1-W3-01 | S1 | W3 | claude-ai02 → codex-ai02 | Runner gateway client + fake provider CLI fixture (success/error/hang/auth/429/malformed/child procs) | F-S0-W1-02 | — | PLANNED |
| F-S1-W4-01 | S1 | W4 | codex-ai02 → claude-mis | Planka adapter: service API key, webhook inbox, reconcile loop, list-ID projection, echo suppression | F-S1-W1-01 | — | PLANNED |
| F-S1-W5-01 | S1 | W5 | claude-mis → codex-mis | Command Center web shell (React/TS, same-origin, auth) + task detail page | F-S0-W1-02 | — | PLANNED |
| F-S1-W7-01 | S1 | W7 | claude-alarmchang → codex-alarmchang | Evidence store + finalize + query API wired to collector/manifest | F-S1-W1-01, F-S0-W8-01 | — | PLANNED |
| F-S2-W3-01 | S2 | W3 | claude-ai02 → codex-ai02 | systemd template units per agent account, cgroup limits, process-tree cancel | G-S1 | D-03, D-06 | BLOCKED |
| F-S2-W5-01 | S2 | W5 | claude-mis → codex-mis | Agent Center UI (states, drain/enable/disable, requested/confirmed) | G-S1 | — | PLANNED |
| F-S3-W1-01 | S3 | W1 | claude-ai01 → codex-ai01 | RBAC per object, SSE with cursor/snapshot, revocation | G-S2 | — | PLANNED |
| F-S3-W7-01 | S3 | W7 | claude-alarmchang → codex-alarmchang | Specification Studio (Markdown, images, sessions, digest-bound approval, materialize) | G-S2 | — | PLANNED |
| F-S3-W5-01 | S3 | W5 | claude-mis → codex-mis | Global View + DAG (React Flow) + attention inbox | G-S2, F-S3-W1-01 | — | PLANNED |
| F-S4-W6-01 | S4 | W6 | codex-mis → claude-alarmchang | Git broker (bundle verify, safe config, controlled refs, MR dedup, candidate strategy) | G-S3 | D-02 | BLOCKED |
| F-S4-W6-02 | S4 | W6 | codex-mis → claude-alarmchang | Cross-provider review pipeline + review schema | F-S4-W6-01 | D-05 | BLOCKED |
| F-S5-W7-01 | S5 | W7 | claude-alarmchang → codex-alarmchang | Test & Evidence Center UI (catalog, history, playback, isolated report origin) | G-S4 | — | PLANNED |
| F-S5-W8-01 | S5 | W8 | codex-alarmchang → claude-ai01 | Retention, quota alarms, legal hold | G-S4 | — | PLANNED |
| F-S6-W3-01 | S6 | W3 | claude-ai02 → codex-ai02 | Live provider probes and adapters for claude/codex CLIs | G-S5 | D-03, D-04 | BLOCKED |
| F-S6-W8-01 | S6 | W8 | codex-alarmchang → claude-ai01 | Perf/soak/DR harness on representative environment | G-S5 | — | PLANNED |
| F-S7-W8-01 | S7 | W8 | codex-alarmchang → claude-ai01 | Runbooks, rollback, UAT scripts for two sample projects | G-S6 | — | PLANNED |
| T-B0-001 | S0 | W4 | codex-ai02 → claude-mis | B0-001 FR-B0-001 | F-S0-W8-01 | — | PLANNED |
| T-B0-002 | S0 | W8 | codex-alarmchang → claude-ai01 | B0-002 FR-B0-002 | F-S0-W8-01 | — | PLANNED |
| T-B0-003 | S0 | W8 | codex-alarmchang → claude-ai01 | B0-003 FR-B0-003 | F-S0-W8-01 | — | PLANNED |
| T-B0-004 | S0 | W1 | claude-ai01 → codex-ai01 | B0-004 FR-B0-004 | F-S0-W1-01 | D-01, D-03, D-06 | PLANNED |
| T-B0-005 | S0 | W8 | codex-alarmchang → claude-ai01 | B0-005 FR-B0-005 | F-S0-W8-01 | — | PLANNED |
| T-B0-006 | S0 | W8 | codex-alarmchang → claude-ai01 | B0-006 FR-B0-006 | F-S0-W8-01 | — | PLANNED |
| T-C1-001 | S1 | W2 | codex-ai01 → claude-ai02 | C1-001 FR-C1-001 | F-S1-W2-01, F-S1-W3-01, G-S0 | — | PLANNED |
| T-C1-002 | S1 | W4 | codex-ai02 → claude-mis | C1-002 FR-C1-002 | F-S1-W4-01, F-S1-W5-01, G-S0 | — | PLANNED |
| T-C1-003 | S1 | W2 | codex-ai01 → claude-ai02 | C1-003 FR-C1-003 | F-S1-W2-01, F-S1-W3-01, G-S0 | — | PLANNED |
| T-C1-004 | S1 | W4 | codex-ai02 → claude-mis | C1-004 FR-C1-004 | F-S1-W4-01, F-S1-W5-01, G-S0 | — | PLANNED |
| T-C1-005 | S1 | W4 | codex-ai02 → claude-mis | C1-005 FR-C1-005 | F-S1-W4-01, F-S1-W5-01, G-S0 | — | PLANNED |
| T-C1-006 | S1 | W3 | claude-ai02 → codex-ai02 | C1-006 FR-C1-006 | F-S1-W3-01, G-S0 | — | PLANNED |
| T-C1-007 | S1 | W1 | claude-ai01 → codex-ai01 | C1-007 FR-C1-007 | F-S1-W1-01, G-S0 | — | PLANNED |
| T-C1-008 | S1 | W7 | claude-alarmchang → codex-alarmchang | C1-008 FR-C1-008 | F-S1-W5-01, F-S1-W7-01, G-S0 | — | PLANNED |
| T-F2-001 | S2 | W2 | codex-ai01 → claude-ai02 | F2-001 FR-F2-001 | F-S2-W5-01, G-S1 | — | PLANNED |
| T-F2-002 | S2 | W2 | codex-ai01 → claude-ai02 | F2-002 FR-F2-002 | F-S2-W5-01, G-S1 | — | PLANNED |
| T-F2-003 | S2 | W2 | codex-ai01 → claude-ai02 | F2-003 FR-F2-003 | F-S2-W5-01, G-S1 | — | PLANNED |
| T-F2-004 | S2 | W3 | claude-ai02 → codex-ai02 | F2-004 FR-F2-004 | F-S2-W3-01, F-S2-W5-01, G-S1 | — | PLANNED |
| T-F2-005 | S2 | W3 | claude-ai02 → codex-ai02 | F2-005 FR-F2-005 | F-S2-W3-01, F-S2-W5-01, G-S1 | — | PLANNED |
| T-F2-006 | S2 | W2 | codex-ai01 → claude-ai02 | F2-006 FR-F2-006 | F-S2-W5-01, G-S1 | — | PLANNED |
| T-F2-007 | S2 | W3 | claude-ai02 → codex-ai02 | F2-007 FR-F2-007 | F-S2-W3-01, F-S2-W5-01, G-S1 | — | PLANNED |
| T-F2-008 | S2 | W3 | claude-ai02 → codex-ai02 | F2-008 FR-F2-008 | F-S2-W3-01, F-S2-W5-01, G-S1 | — | PLANNED |
| T-F2-009 | S2 | W3 | claude-ai02 → codex-ai02 | F2-009 FR-F2-009 | F-S2-W3-01, F-S2-W5-01, G-S1 | — | PLANNED |
| T-F2-010 | S2 | W2 | codex-ai01 → claude-ai02 | F2-010 FR-F2-010 | F-S2-W5-01, G-S1 | — | PLANNED |
| T-F2-011 | S2 | W2 | codex-ai01 → claude-ai02 | F2-011 FR-F2-011 | F-S2-W5-01, G-S1 | — | PLANNED |
| T-F2-012 | S2 | W3 | claude-ai02 → codex-ai02 | F2-012 FR-F2-012 | F-S2-W3-01, F-S2-W5-01, G-S1 | — | PLANNED |
| T-F2-013 | S2 | W3 | claude-ai02 → codex-ai02 | F2-013 FR-F2-013 | F-S2-W3-01, F-S2-W5-01, G-S1 | — | PLANNED |
| T-P3-001 | S3 | W7 | claude-alarmchang → codex-alarmchang | P3-001 FR-P3-001 | F-S3-W7-01, G-S2 | — | PLANNED |
| T-P3-002 | S3 | W7 | claude-alarmchang → codex-alarmchang | P3-002 FR-P3-002 | F-S3-W7-01, G-S2 | — | PLANNED |
| T-P3-003 | S3 | W7 | claude-alarmchang → codex-alarmchang | P3-003 FR-P3-003 | F-S3-W7-01, G-S2 | — | PLANNED |
| T-P3-004 | S3 | W2 | codex-ai01 → claude-ai02 | P3-004 FR-P3-004 | F-S3-W5-01, G-S2 | — | PLANNED |
| T-P3-005 | S3 | W2 | codex-ai01 → claude-ai02 | P3-005 FR-P3-005 | F-S3-W5-01, G-S2 | — | PLANNED |
| T-P3-006 | S3 | W5 | claude-mis → codex-mis | P3-006 FR-P3-006 | F-S3-W5-01, G-S2 | — | PLANNED |
| T-P3-007 | S3 | W5 | claude-mis → codex-mis | P3-007 FR-P3-007 | F-S3-W5-01, G-S2 | — | PLANNED |
| T-P3-008 | S3 | W1 | claude-ai01 → codex-ai01 | P3-008 FR-P3-008 | F-S3-W1-01, G-S2 | — | PLANNED |
| T-P3-009 | S3 | W7 | claude-alarmchang → codex-alarmchang | P3-009 FR-P3-009 | F-S3-W7-01, G-S2 | — | PLANNED |
| T-P3-010 | S3 | W5 | claude-mis → codex-mis | P3-010 FR-P3-010 | F-S3-W5-01, G-S2 | — | PLANNED |
| T-P3-011 | S3 | W4 | codex-ai02 → claude-mis | P3-011 FR-P3-011 | F-S3-W5-01, G-S2 | — | PLANNED |
| T-G4-001 | S4 | W6 | codex-mis → claude-alarmchang | G4-001 FR-G4-001 | F-S4-W6-01, F-S4-W6-02, G-S3 | D-02 | PLANNED |
| T-G4-002 | S4 | W6 | codex-mis → claude-alarmchang | G4-002 FR-G4-002 | F-S4-W6-01, F-S4-W6-02, G-S3 | D-02 | PLANNED |
| T-G4-003 | S4 | W6 | codex-mis → claude-alarmchang | G4-003 FR-G4-003 | F-S4-W6-01, F-S4-W6-02, G-S3 | D-02 | PLANNED |
| T-G4-004 | S4 | W6 | codex-mis → claude-alarmchang | G4-004 FR-G4-004 | F-S4-W6-01, F-S4-W6-02, G-S3 | D-02 | PLANNED |
| T-G4-005 | S4 | W6 | codex-mis → claude-alarmchang | G4-005 FR-G4-005 | F-S4-W6-01, F-S4-W6-02, G-S3 | D-02 | PLANNED |
| T-G4-006 | S4 | W6 | codex-mis → claude-alarmchang | G4-006 FR-G4-006 | F-S4-W6-01, F-S4-W6-02, G-S3 | D-02 | PLANNED |
| T-G4-007 | S4 | W6 | codex-mis → claude-alarmchang | G4-007 FR-G4-007 | F-S4-W6-01, F-S4-W6-02, G-S3 | D-02 | PLANNED |
| T-G4-008 | S4 | W6 | codex-mis → claude-alarmchang | G4-008 FR-G4-008 | F-S4-W6-01, F-S4-W6-02, G-S3 | D-02 | PLANNED |
| T-G4-009 | S4 | W6 | codex-mis → claude-alarmchang | G4-009 FR-G4-009 | F-S4-W6-01, F-S4-W6-02, G-S3 | D-02 | PLANNED |
| T-G4-010 | S4 | W6 | codex-mis → claude-alarmchang | G4-010 FR-G4-010 | F-S4-W6-01, F-S4-W6-02, G-S3 | D-02 | PLANNED |
| T-E5-001 | S5 | W7 | claude-alarmchang → codex-alarmchang | E5-001 FR-E5-001 | F-S5-W7-01, G-S4 | — | PLANNED |
| T-E5-002 | S5 | W7 | claude-alarmchang → codex-alarmchang | E5-002 FR-E5-002 | F-S5-W7-01, G-S4 | — | PLANNED |
| T-E5-003 | S5 | W8 | codex-alarmchang → claude-ai01 | E5-003 FR-E5-003 | F-S5-W7-01, F-S5-W8-01, G-S4 | — | PLANNED |
| T-E5-004 | S5 | W8 | codex-alarmchang → claude-ai01 | E5-004 FR-E5-004 | F-S5-W7-01, F-S5-W8-01, G-S4 | — | PLANNED |
| T-E5-005 | S5 | W7 | claude-alarmchang → codex-alarmchang | E5-005 FR-E5-005 | F-S5-W7-01, G-S4 | — | PLANNED |
| T-E5-006 | S5 | W8 | codex-alarmchang → claude-ai01 | E5-006 FR-E5-006 | F-S5-W7-01, F-S5-W8-01, G-S4 | — | PLANNED |
| T-E5-007 | S5 | W8 | codex-alarmchang → claude-ai01 | E5-007 FR-E5-007 | F-S5-W7-01, F-S5-W8-01, G-S4 | — | PLANNED |
| T-E5-008 | S5 | W7 | claude-alarmchang → codex-alarmchang | E5-008 FR-E5-008 | F-S5-W7-01, G-S4 | — | PLANNED |
| T-E5-009 | S5 | W8 | codex-alarmchang → claude-ai01 | E5-009 FR-E5-009 | F-S5-W7-01, F-S5-W8-01, G-S4 | — | PLANNED |
| T-E5-010 | S5 | W7 | claude-alarmchang → codex-alarmchang | E5-010 FR-E5-010 | F-S5-W7-01, G-S4 | — | PLANNED |
| T-L6-001 | S6 | W3 | claude-ai02 → codex-ai02 | L6-001 FR-L6-001 | F-S6-W3-01, G-S5 | D-03, D-04 | PLANNED |
| T-L6-002 | S6 | W3 | claude-ai02 → codex-ai02 | L6-002 FR-L6-002 | F-S6-W3-01, G-S5 | D-03, D-04 | PLANNED |
| T-L6-003 | S6 | W2 | codex-ai01 → claude-ai02 | L6-003 FR-L6-003 | F-S6-W3-01, G-S5 | D-03, D-04 | PLANNED |
| T-L6-004 | S6 | W8 | codex-alarmchang → claude-ai01 | L6-004 NFR-L6-004 | F-S6-W8-01, G-S5 | — | PLANNED |
| T-L6-005 | S6 | W8 | codex-alarmchang → claude-ai01 | L6-005 NFR-L6-005 | F-S6-W8-01, G-S5 | — | PLANNED |
| T-L6-006 | S6 | W8 | codex-alarmchang → claude-ai01 | L6-006 NFR-L6-006 | F-S6-W8-01, G-S5 | — | PLANNED |
| T-L6-007 | S6 | W8 | codex-alarmchang → claude-ai01 | L6-007 NFR-L6-007 | F-S6-W8-01, G-S5 | — | PLANNED |
| T-L6-008 | S6 | W8 | codex-alarmchang → claude-ai01 | L6-008 FR-L6-008 | F-S6-W8-01, G-S5 | D-03, D-04 | PLANNED |
| T-L6-009 | S6 | W3 | claude-ai02 → codex-ai02 | L6-009 FR-L6-009 | F-S6-W3-01, G-S5 | — | PLANNED |
| T-R7-001 | S7 | W8 | codex-alarmchang → claude-ai01 | R7-001 FR-R7-001 | F-S7-W8-01, G-S6 | D-03, D-04 | PLANNED |
| T-R7-002 | S7 | W8 | codex-alarmchang → claude-ai01 | R7-002 FR-R7-002 | F-S7-W8-01, G-S6 | D-03, D-04 | PLANNED |
| T-R7-003 | S7 | W8 | codex-alarmchang → claude-ai01 | R7-003 FR-R7-003 | F-S7-W8-01, G-S6 | — | PLANNED |
| T-R7-004 | S7 | W8 | codex-alarmchang → claude-ai01 | R7-004 NFR-R7-004 | F-S7-W8-01, G-S6 | — | PLANNED |
| T-R7-005 | S7 | W1 | claude-ai01 → codex-ai01 | R7-005 FR-R7-005 | F-S7-W8-01, G-S6 | D-02 | PLANNED |
| G-S0 | S0 | W8 | verifier (protected CI) → Owner | Stage gate S0: current + cumulative regression, GO/NO-GO/BLOCKED | F-S0-W1-01, F-S0-W1-02, F-S0-W8-01, F-S0-W8-02, T-B0-001, T-B0-002 … | D-05 | PLANNED |
| G-S1 | S1 | W8 | verifier (protected CI) → Owner | Stage gate S1: current + cumulative regression, GO/NO-GO/BLOCKED | F-S1-W1-01, F-S1-W2-01, F-S1-W3-01, F-S1-W4-01, F-S1-W5-01, F-S1-W7-01 … | D-05 | PLANNED |
| G-S2 | S2 | W8 | verifier (protected CI) → Owner | Stage gate S2: current + cumulative regression, GO/NO-GO/BLOCKED | F-S2-W3-01, F-S2-W5-01, T-F2-001, T-F2-002, T-F2-003, T-F2-004 … | D-05 | PLANNED |
| G-S3 | S3 | W8 | verifier (protected CI) → Owner | Stage gate S3: current + cumulative regression, GO/NO-GO/BLOCKED | F-S3-W1-01, F-S3-W7-01, F-S3-W5-01, T-P3-001, T-P3-002, T-P3-003 … | D-05 | PLANNED |
| G-S4 | S4 | W8 | verifier (protected CI) → Owner | Stage gate S4: current + cumulative regression, GO/NO-GO/BLOCKED | F-S4-W6-01, F-S4-W6-02, T-G4-001, T-G4-002, T-G4-003, T-G4-004 … | D-05 | PLANNED |
| G-S5 | S5 | W8 | verifier (protected CI) → Owner | Stage gate S5: current + cumulative regression, GO/NO-GO/BLOCKED | F-S5-W7-01, F-S5-W8-01, T-E5-001, T-E5-002, T-E5-003, T-E5-004 … | D-05 | PLANNED |
| G-S6 | S6 | W8 | verifier (protected CI) → Owner | Stage gate S6: current + cumulative regression, GO/NO-GO/BLOCKED | F-S6-W3-01, F-S6-W8-01, T-L6-001, T-L6-002, T-L6-003, T-L6-004 … | D-05 | PLANNED |
| G-S7 | S7 | W8 | verifier (protected CI) → Owner | Stage gate S7: current + cumulative regression, GO/NO-GO/BLOCKED | F-S7-W8-01, T-R7-001, T-R7-002, T-R7-003, T-R7-004, T-R7-005 … | D-05 | PLANNED |
