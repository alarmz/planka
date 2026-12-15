"""API errors (contracts/schemas/error.schema.json): {code, message, correlation_id, details}; never secrets."""
from __future__ import annotations

from typing import Any


class ApiError(Exception):
    def __init__(self, status: int, code: str, message: str, details: dict[str, Any] | None = None) -> None:
        super().__init__(message)
        self.status, self.code, self.message, self.details = status, code, message, details or {}


def not_found(what: str = "resource") -> ApiError:  # also used to hide resources the caller may not see
    return ApiError(404, "not_found", f"{what} not found")


def conflict(code: str, message: str, **details: Any) -> ApiError:
    return ApiError(409, code, message, details)


def invalid_transition(src: str, dst: str) -> ApiError:
    return ApiError(422, "invalid_transition", f"transition {src} -> {dst} is not allowed", {"from": src, "to": dst})
