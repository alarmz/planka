"""Capture REAL Planka 2.3.1 webhook deliveries from the isolated test stack (never production).

Starts a throw-away receiver container on the stack's network (reusing the pinned Planka image, so no new image),
registers a webhook with a random bearer token, performs a scripted card lifecycle through the Planka REST API,
then writes each delivery (headers + body, sanitised) to captured/<seq>-<event>.json.

Usage: PYTHONPATH=tools .venv/bin/python tests/fixtures/planka_webhooks/capture.py   (stack from .state/s0.env)
"""
from __future__ import annotations

import json
import re
import secrets
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
OUT = Path(__file__).parent / "captured"
ENV = dict(line.split("=", 1) for line in (ROOT / ".state/s0.env").read_text().splitlines() if "=" in line)
STACK = ENV["CC_STACK_NAME"]
if not re.fullmatch(r"ccs[0-9][a-z0-9]*", STACK):
    sys.exit(f"refusing non-test stack {STACK}")
BASE = f"http://127.0.0.1:{ENV['CC_PLANKA_PORT']}"
IMAGE = subprocess.run(["docker", "inspect", "-f", "{{.Config.Image}}", f"{STACK}-planka-1"], capture_output=True, text=True, check=True).stdout.strip()
RECV = f"{STACK}-whcap"
RECEIVER_JS = r"""
require('http').createServer((q, s) => { let b = ''; q.on('data', c => b += c); q.on('end', () => {
  console.log(JSON.stringify({ method: q.method, url: q.url, headers: q.headers, body: b })); s.writeHead(200); s.end('ok'); }); }).listen(8080);
"""


def api(method: str, path: str, token: str | None, data: dict | None = None) -> dict:
    req = urllib.request.Request(BASE + path, method=method,  # noqa: S310 - loopback test stack only data=json.dumps(data).encode() if data is not None else None,
                                 headers={"Content-Type": "application/json", **({"Authorization": f"Bearer {token}"} if token else {})})
    with urllib.request.urlopen(req, timeout=30) as r:  # noqa: S310 - loopback test stack only
        return json.loads(r.read() or b"{}")


def login() -> str:
    try:
        return api("POST", "/api/access-tokens", None, {"emailOrUsername": ENV["CC_ADMIN_EMAIL"], "password": ENV["CC_ADMIN_PASSWORD"]})["item"]
    except urllib.error.HTTPError as e:
        body = json.loads(e.read())
        terms = api("GET", "/api/terms", None).get("item", {})
        return api("POST", "/api/access-tokens/accept-terms", None, {"pendingToken": body["pendingToken"], "signature": terms.get("signature")})["item"]


SECRET_KEYS = {"email", "password", "accessToken", "apiKeyPrefix", "apiKeyHash", "token"}


def scrub(o: object) -> object:
    if isinstance(o, dict):
        return {k: ("<redacted>" if k in SECRET_KEYS and v is not None else scrub(v)) for k, v in o.items()}
    if isinstance(o, list):
        return [scrub(v) for v in o]
    return o


def main() -> None:
    subprocess.run(["docker", "rm", "-f", RECV], capture_output=True, check=False)
    subprocess.run(["docker", "run", "-d", "--name", RECV, "--network", f"{STACK}_default", "--entrypoint", "node", IMAGE, "-e", RECEIVER_JS],
                   check=True, capture_output=True)
    tok = login()
    hook_token = secrets.token_urlsafe(24)
    hook = api("POST", "/api/webhooks", tok, {"name": "cc-capture", "url": f"http://{RECV}:8080/hook", "accessToken": hook_token})["item"]
    try:
        label = f"WHCAP-{int(time.time())}"
        project = api("POST", "/api/projects", tok, {"type": "private", "name": f"{label} 專案"})["item"]
        board = api("POST", f"/api/projects/{project['id']}/boards", tok, {"name": f"{label} 看板", "position": 65536})["item"]
        lists = {n: api("POST", f"/api/boards/{board['id']}/lists", tok, {"type": "active", "name": n, "position": 65536 * (i + 1)})["item"]
                 for i, n in enumerate(["Backlog", "Ready", "Done"])}
        card = api("POST", f"/api/lists/{lists['Backlog']['id']}/cards", tok, {"type": "project", "name": f"{label} 卡片", "position": 65536})["item"]
        api("PATCH", f"/api/cards/{card['id']}", tok, {"listId": lists["Ready"]["id"], "position": 65536})
        api("PATCH", f"/api/cards/{card['id']}", tok, {"name": f"{label} 卡片（改名）"})
        api("POST", f"/api/cards/{card['id']}/comments", tok, {"text": "capture comment"})
        api("PATCH", f"/api/cards/{card['id']}", tok, {"listId": lists["Done"]["id"], "position": 65536})
        api("DELETE", f"/api/cards/{card['id']}", tok)
        time.sleep(3)
    finally:
        api("DELETE", f"/api/webhooks/{hook['id']}", tok)
    logs = subprocess.run(["docker", "logs", RECV], capture_output=True, text=True, check=True).stdout
    subprocess.run(["docker", "rm", "-f", RECV], capture_output=True, check=False)
    OUT.mkdir(exist_ok=True)
    for f in OUT.glob("*.json"):
        f.unlink()
    n = 0
    for line in logs.splitlines():
        rec = json.loads(line)
        auth = rec["headers"].get("authorization", "")
        assert auth == f"Bearer {hook_token}", "unexpected webhook auth header"
        body = json.loads(rec["body"])
        n += 1
        out = {"_captured_from": f"planka {IMAGE.split('@')[0]} (isolated stack {STACK}), {time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime())}",
               "headers": {k: ("Bearer <redacted>" if k == "authorization" else v) for k, v in rec["headers"].items() if k != "host"},
               "body": scrub(body)}
        (OUT / f"{n:02d}-{body['event']}.json").write_text(json.dumps(out, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps({"captured": n, "events": sorted({p.name.split('-', 1)[1][:-5] for p in OUT.glob('*.json')})}))


if __name__ == "__main__":
    main()
