# ADR-0002 技術堆疊與版本鎖定

狀態：Proposed｜日期：2026-12-11｜Workstream：W1

| 元件 | 選擇 | 鎖定方式 |
|---|---|---|
| Engine 後端 | Python 3.12 + FastAPI + SQLAlchemy + Alembic（S1 起） | `pyproject.toml` + `uv.lock`；`requires-python ==3.12.*` |
| 工具鏈 | pytest 8.4.2、ruff 0.14.0、mypy 1.18.2 strict、jsonschema 4.25.1 | uv.lock |
| Engine DB | PostgreSQL 16（容器） | `postgres:16@sha256:1beaa308…` |
| 原生看板 | Planka 2.3.1 | `ghcr.io/plankanban/planka:2.3.1@sha256:f767ab97…` |
| 前端新模組 | React + TypeScript；DAG 用 React Flow（S3） | package-lock.json |
| E2E | @playwright/test 1.66.0、Chromium headless shell 1259 | package-lock.json |
| 佇列 | PostgreSQL transaction + `FOR UPDATE SKIP LOCKED` + outbox；不引入 Redis/K8s | — |

- 主機系統 Python 是 3.9（Rocky 9.7）；由 uv 管理 3.12，不改系統 Python。
- 2026-12-11 使用者取消了全域「禁止 Python」hook（該規則只適用 mesh-fixit2 專案）；本專案依 SPEC 使用 Python。
- 禁止 `latest` tag 與自動升級；升級需 ADR + regression。
