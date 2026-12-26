"""Disposable loopback Notion for N7. Never capture headers or request logs."""

import hashlib
import json
import os
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any
from uuid import UUID, uuid4

calls: list[dict[str, Any]] = []
failures: list[Any] = []
blocks: dict[str, list[dict[str, Any]]] = {}


DEFAULT_PROPERTIES = {
    "Name": {"type": "title"},
    **{name: {"type": "rich_text"} for name in ("類型", "專案", "版本", "狀態")},
    "Command Center": {"type": "url"},
    "歸檔時間": {"type": "date"},
}
control: dict[str, Any] = {}


def address() -> tuple[str, int]:
    return os.getenv("CC_FAKE_NOTION_HOST", "127.0.0.1"), int(os.getenv("CC_FAKE_NOTION_PORT", "9900"))


class Handler(BaseHTTPRequestHandler):
    def log_message(self, format: str, *args: Any) -> None:
        pass

    def reply(self, data: Any, status: int = 200) -> None:
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        if status == 429:
            self.send_header("Retry-After", "2")
        self.end_headers()
        self.wfile.write(json.dumps(data).encode())

    def dispatch(self) -> None:
        body = json.loads(self.rfile.read(int(self.headers.get("Content-Length", "0"))) or b"{}")
        path = self.path.split("?")[0]
        if path == "/control":
            if body.get("reset"):
                calls.clear()
                blocks.clear()
                control.clear()
            for field in ("properties", "require_sha256"):
                if field in body:
                    control[field] = body[field]
            failures[:] = body.get("failures", [])
            return self.reply({})
        if path == "/calls":
            return self.reply(calls)
        calls.append({"method": self.command, "path": path, "body": body})
        if control.get("require_sha256"):
            value = self.headers.get("Authorization", "").removeprefix("Bearer ")
            if hashlib.sha256(value.encode()).hexdigest() != control["require_sha256"]:
                return self.reply({}, 401)
        if failures:
            status = failures.pop(0)
            if status == "timeout":
                time.sleep(12)
                return
            return self.reply({}, int(status))
        if path == "/v1/users/me":
            return self.reply({"object": "user", "id": str(UUID(int=3))})
        if path == "/v1/databases/" + str(UUID(int=2)):
            return self.reply({"properties": control.get("properties", DEFAULT_PROPERTIES)})
        if path == "/v1/search":
            return self.reply(
                {"results": [{"object": k, "id": str(UUID(int=i)), "title": [{"plain_text": "Shared " + k}]} for i, k in enumerate(("page", "database"), 1)]}
            )
        if path == "/v1/pages":
            page = str(uuid4())
            blocks[page] = [{"id": str(uuid4())} for _ in body["children"]]
            return self.reply({"id": page})
        if path.endswith("/children"):
            children = blocks[path.split("/")[-2]]
            if self.command == "PATCH":
                children.extend({"id": str(uuid4())} for _ in body["children"])
            return self.reply({"results": children})
        if self.command == "DELETE":
            for children in blocks.values():
                children[:] = [b for b in children if b["id"] != path.split("/")[-1]]
        self.reply({})

    do_GET = do_POST = do_PATCH = do_DELETE = dispatch


if __name__ == "__main__":
    ThreadingHTTPServer(address(), Handler).serve_forever()
