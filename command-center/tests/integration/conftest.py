"""Regression tests for findings of the internal S3 review (docs/acceptance/REVIEW-S3-internal.md).

They run against the isolated ccs1 stack like the terminal suite, but they are NOT acceptance cases: no case id, no
evidence record, never counted by the gate. Run: PYTHONPATH=tools .venv/bin/pytest tests/integration -p no:cacheprovider"""
