#!/usr/bin/env python3
"""Partition fixture (ADR-0011 §8): a real TCP proxy between ONE runner and the Engine.

While --block-file exists, every open connection is reset and new connections are closed at once, so the runner sees
real socket errors (not a mocked client). Removing the file heals the link. Touches nothing outside its own sockets:
no firewall rules, no Engine/DB/Planka changes. Stdlib only.

  netproxy.py --target 127.0.0.1:47210 --port-file F --block-file B [--listen-port 0]
"""
from __future__ import annotations

import argparse
import os
import selectors
import socket
import struct
import sys
import threading
import time

LINGER_RST = struct.pack("ii", 1, 0)  # SO_LINGER on, 0 s: close() sends RST


def reset(s: socket.socket) -> None:
    try:
        s.setsockopt(socket.SOL_SOCKET, socket.SO_LINGER, LINGER_RST)
    except OSError:
        pass
    s.close()


class Proxy:
    def __init__(self, target: tuple[str, int], block_file: str) -> None:
        self.target, self.block_file = target, block_file
        self.lock = threading.Lock()
        self.pairs: list[tuple[socket.socket, socket.socket]] = []

    def blocked(self) -> bool:
        return os.path.exists(self.block_file)

    def handle(self, client: socket.socket) -> None:
        if self.blocked():
            reset(client)
            return
        try:
            upstream = socket.create_connection(self.target, timeout=5)
        except OSError:
            reset(client)
            return
        with self.lock:
            self.pairs.append((client, upstream))
        sel = selectors.DefaultSelector()
        sel.register(client, selectors.EVENT_READ, upstream)
        sel.register(upstream, selectors.EVENT_READ, client)
        try:
            while True:
                for key, _ in sel.select(timeout=0.2):
                    data = key.fileobj.recv(65536)  # type: ignore[union-attr]
                    if not data:
                        return
                    key.data.sendall(data)
                if self.blocked():
                    return
        except OSError:
            return
        finally:
            sel.close()
            with self.lock:
                if (client, upstream) in self.pairs:
                    self.pairs.remove((client, upstream))
            reset(client)
            reset(upstream)

    def watchdog(self) -> None:
        while True:
            if self.blocked():
                with self.lock:
                    pairs, self.pairs = self.pairs, []
                for c, u in pairs:
                    reset(c)
                    reset(u)
            time.sleep(0.1)


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--target", required=True)
    ap.add_argument("--port-file", required=True)
    ap.add_argument("--block-file", required=True)
    ap.add_argument("--listen-port", type=int, default=0)
    a = ap.parse_args()
    host, port = a.target.rsplit(":", 1)
    if host not in ("127.0.0.1", "localhost", "::1"):
        print("netproxy only forwards to loopback test services", file=sys.stderr)
        return 2
    p = Proxy((host, int(port)), a.block_file)
    srv = socket.socket()
    srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    srv.bind(("127.0.0.1", a.listen_port))
    srv.listen(64)
    tmp = a.port_file + ".tmp"
    with open(tmp, "w") as f:
        f.write(str(srv.getsockname()[1]))
    os.replace(tmp, a.port_file)
    threading.Thread(target=p.watchdog, daemon=True).start()
    while True:
        c, _ = srv.accept()
        threading.Thread(target=p.handle, args=(c,), daemon=True).start()


if __name__ == "__main__":
    sys.exit(main())
