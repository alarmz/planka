"""Minimal Planka 2.3.1 REST client (stdlib). The Engine writes as a dedicated service user (X-Api-Key);
admin credentials are used only by the host-side admin CLI for one-time setup (users, webhook, board membership)."""
from __future__ import annotations

import json
import urllib.error
import urllib.request
from typing import Any


class PlankaError(Exception):
    def __init__(self, status: int, path: str, body: Any = None) -> None:
        super().__init__(f"Planka {path} -> HTTP {status}")
        self.status, self.path, self.body = status, path, body


class Planka:
    def __init__(self, base_url: str, *, api_key: str | None = None, bearer: str | None = None, timeout: float = 10) -> None:
        if not base_url.startswith(("http://", "https://")):
            raise ValueError("Planka URL must be http(s)")
        self.base, self.api_key, self.bearer, self.timeout = base_url.rstrip("/"), api_key, bearer, timeout

    def req(self, method: str, path: str, data: Any = None) -> Any:
        headers = {"Accept": "application/json"}
        if self.api_key:
            headers["X-Api-Key"] = self.api_key
        if self.bearer:
            headers["Authorization"] = f"Bearer {self.bearer}"
        body = None
        if data is not None:
            body = json.dumps(data).encode()
            headers["Content-Type"] = "application/json"
        r = urllib.request.Request(self.base + path, data=body, method=method, headers=headers)  # noqa: S310 - http(s) checked in __init__
        try:
            with urllib.request.urlopen(r, timeout=self.timeout) as resp:  # noqa: S310
                raw = resp.read()
        except urllib.error.HTTPError as e:
            try:
                parsed = json.loads(e.read() or b"null")
            except ValueError:
                parsed = None
            raise PlankaError(e.code, path, parsed) from None
        return json.loads(raw) if raw else None

    # ---- reads
    def me(self) -> dict[str, Any]:
        return dict(self.req("GET", "/api/users/me")["item"])

    def card(self, card_id: str) -> dict[str, Any]:
        return dict(self.req("GET", f"/api/cards/{card_id}")["item"])

    def board(self, board_id: str) -> dict[str, Any]:
        return dict(self.req("GET", f"/api/boards/{board_id}"))

    # ---- writes (service user)
    def create_list(self, board_id: str, name: str, position: float) -> dict[str, Any]:
        item: dict[str, Any] = self.req("POST", f"/api/boards/{board_id}/lists", {"type": "active", "name": name, "position": position})["item"]
        return item

    def create_card(self, list_id: str, name: str, description: str) -> dict[str, Any]:
        return dict(self.req("POST", f"/api/lists/{list_id}/cards", {"type": "project", "name": name[:1024], "description": description,
                                                                      "position": 65536})["item"])

    def move_card(self, card_id: str, list_id: str) -> dict[str, Any]:
        return dict(self.req("PATCH", f"/api/cards/{card_id}", {"listId": list_id, "position": 65536})["item"])

    def comment(self, card_id: str, text: str) -> None:
        self.req("POST", f"/api/cards/{card_id}/comments", {"text": text})

    def comments(self, card_id: str) -> list[dict[str, Any]]:
        path = f"/api/cards/{card_id}/comments"
        items = list((self.req("GET", path) or {}).get("items") or [])
        if not items:
            return []
        total = self.card(card_id).get("commentsTotal")
        # Some servers may ignore beforeId. Only follow a strictly decreasing cursor.
        seen = {str(item["id"]) for item in items}
        while isinstance(total, int) and len(seen) < total:
            before = min(map(int, seen))
            page = self.req("GET", f"{path}?beforeId={before}")
            for item in (page or {}).get("items") or []:
                key = str(item["id"])
                if key not in seen:
                    items.append(item)
                    seen.add(key)
            if min(map(int, seen)) >= before:
                break
        return items

    def set_description(self, card_id: str, description: str) -> None:
        self.req("PATCH", f"/api/cards/{card_id}", {"description": description})


def admin_login(base_url: str, email: str, password: str) -> str:
    """Admin access token (accepting the terms on first login). Caller caches it: Planka allows 10 logins/identifier/60 s."""
    p = Planka(base_url)
    try:
        return str(p.req("POST", "/api/access-tokens", {"emailOrUsername": email, "password": password})["item"])
    except PlankaError as e:
        if e.status == 403 and isinstance(e.body, dict) and "pendingToken" in e.body:
            terms = (p.req("GET", "/api/terms") or {}).get("item") or {}
            return str(p.req("POST", "/api/access-tokens/accept-terms", {"pendingToken": e.body["pendingToken"], "signature": terms.get("signature")})["item"])
        raise
