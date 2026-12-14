"""Minimal JSON HTTP client (stdlib) returning (status, body, headers); never raises on HTTP status."""
from __future__ import annotations

import json
import urllib.error
import urllib.request
from dataclasses import dataclass, field
from http.cookiejar import CookieJar
from typing import Any


@dataclass
class Resp:
    status: int
    body: Any
    headers: dict[str, str] = field(default_factory=dict)


@dataclass
class RawResp:
    status: int
    data: bytes
    headers: dict[str, str] = field(default_factory=dict)


class Client:
    def __init__(self, base: str, bearer: str | None = None) -> None:
        self.base, self.bearer = base.rstrip("/"), bearer
        self.opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(CookieJar()))

    def req(self, method: str, path: str, data: Any = None, headers: dict[str, str] | None = None, raw: bytes | None = None) -> Resp:
        h = {"Content-Type": "application/json", **({"Authorization": f"Bearer {self.bearer}"} if self.bearer else {}), **(headers or {})}
        body = raw if raw is not None else (json.dumps(data).encode() if data is not None else None)
        r = urllib.request.Request(self.base + path, method=method, data=body, headers=h)
        try:
            with self.opener.open(r, timeout=30) as res:
                return Resp(res.status, _decode(res.read()), dict(res.headers))
        except urllib.error.HTTPError as e:
            return Resp(e.code, _decode(e.read()), dict(e.headers))
        except (urllib.error.URLError, ConnectionError) as e:
            raise AssertionError(f"{method} {self.base}{path}: unreachable ({e})") from e

    def get_raw(self, path: str, headers: dict[str, str] | None = None) -> RawResp:
        """GET returning raw bytes and lower-cased headers (evidence downloads, Range)."""
        h = {**({"Authorization": f"Bearer {self.bearer}"} if self.bearer else {}), **(headers or {})}
        r = urllib.request.Request(self.base + path, method="GET", headers=h)
        try:
            with self.opener.open(r, timeout=60) as res:
                return RawResp(res.status, res.read(), {k.lower(): v for k, v in res.headers.items()})
        except urllib.error.HTTPError as e:
            return RawResp(e.code, e.read(), {k.lower(): v for k, v in e.headers.items()})
        except (urllib.error.URLError, ConnectionError) as e:
            raise AssertionError(f"GET {self.base}{path}: unreachable ({e})") from e

    def get(self, path: str, **kw: Any) -> Resp:
        return self.req("GET", path, **kw)

    def post(self, path: str, data: Any = None, **kw: Any) -> Resp:
        return self.req("POST", path, data, **kw)


def _decode(b: bytes) -> Any:
    try:
        return json.loads(b) if b else None
    except json.JSONDecodeError:
        return b.decode(errors="replace")
