# Standard entry points (SPEC §9.4). All targets exit non-zero on failure; env-down keeps evidence.
SHELL := /bin/bash
.SHELLFLAGS := -euo pipefail -c
STAGE ?= S0
PY := PYTHONPATH=tools:engine:runner .venv/bin/python
export PYTHONPATH := tools:engine:runner

.PHONY: doctor bootstrap build lint test-unit test-contract test-integration env-up seed test-e2e test-fault test-security test-perf test-live evidence-verify env-down gate regression

doctor:            ; bash scripts/doctor.sh
bootstrap:         ; uv sync --frozen && npm ci && npx playwright install chromium
build:             ; npx tsc -p . && $(PY) -m compileall -q tools
lint:              ; .venv/bin/ruff check tools tests && .venv/bin/mypy && npx tsc -p .
test-unit:         ; .venv/bin/pytest tests/unit -q -p no:cacheprovider --cov=cc_evidence --cov-branch --cov-fail-under=90
test-contract:     ; CASES=B0-006 bash scripts/run-suite.sh contract
test-integration:  ; @echo "NOT_RUN: no integration suite exists before S1 (Engine not built)"; exit 2
env-up:            ; bash scripts/env-up.sh
seed:              ; @echo "seed happens in Playwright globalSetup (terms acceptance) and per-test API Given-steps"
test-e2e:          ; CASES=$(or $(CASE),B0-001,B0-002,B0-003) bash scripts/run-suite.sh e2e
test-terminal:     ; CASES=$(or $(CASE),B0-003,B0-004,B0-005) bash scripts/run-suite.sh terminal
test-fault test-security test-perf: ; @echo "NOT_RUN: $@ suites start in S2/S6"; exit 2
test-live:         ; @echo "BLOCKED: live profile requires owner-approved credentials (D-03/D-04)"; exit 2
evidence-verify:   ; for d in artifacts/command-center/$(STAGE)/*/*/; do $(PY) -m cc_evidence.cli verify --run-dir $$d; done
env-down:          ; bash scripts/env-down.sh
gate:              ; $(PY) -m cc_evidence.cli gate --stage $(STAGE) --authors "$${CC_AUTHORS:-claude-ai01}"
regression:        ; $(MAKE) lint test-unit test-contract test-e2e test-terminal
