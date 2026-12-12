"""The partition fixture (ADR-0011 §8). If it silently kept forwarding while 'partitioned', F2-006/F2-013 would be vacuous."""
from __future__ import annotations

import socket
import subprocess
import sys
import threading
import time
from pathlib import Path

import pytest

PROXY = Path(__file__).resolve().parents[2] / "tests/fixtures/netproxy/netproxy.py"


@pytest.fixture()
def echo_server():
    srv = socket.socket()
    srv.bind(("127.0.0.1", 0))
    srv.listen()
    stop = threading.Event()

    def serve():
        srv.settimeout(0.2)
        while not stop.is_set():
            try:
                conn, _ = srv.accept()
            except OSError:
                continue
            threading.Thread(target=_echo, args=(conn,), daemon=True).start()

    threading.Thread(target=serve, daemon=True).start()
    yield srv.getsockname()[1]
    stop.set()
    srv.close()


def _echo(conn: socket.socket) -> None:
    with conn:
        try:
            while data := conn.recv(4096):
                conn.sendall(data)
        except OSError:  # the proxy resets the upstream side on partition: expected
            pass


@pytest.fixture()
def proxy(tmp_path, echo_server):
    port_file, block = tmp_path / "port", tmp_path / "blocked"
    p = subprocess.Popen([sys.executable, str(PROXY), "--target", f"127.0.0.1:{echo_server}", "--port-file", str(port_file),
                          "--block-file", str(block)])
    for _ in range(50):
        if port_file.exists() and port_file.read_text().strip():
            break
        time.sleep(0.1)
    yield int(port_file.read_text()), block
    p.terminate()
    p.wait(5)


def roundtrip(port: int, payload: bytes = b"ping") -> bytes:
    with socket.create_connection(("127.0.0.1", port), timeout=2) as s:
        s.sendall(payload)
        return s.recv(4096)


def test_forwards_when_healthy(proxy):
    port, _ = proxy
    assert roundtrip(port) == b"ping"


def test_partition_breaks_open_connections_and_refuses_new_ones_then_heals(proxy):
    port, block = proxy
    s = socket.create_connection(("127.0.0.1", port), timeout=2)
    s.sendall(b"a")
    assert s.recv(10) == b"a"
    block.write_text("x")
    time.sleep(0.6)
    with pytest.raises(OSError):  # reset/closed: either the send or the recv fails, or EOF is returned
        s.sendall(b"b")
        if not s.recv(10):
            raise ConnectionResetError("EOF")
    s.close()
    with pytest.raises(OSError):
        got = roundtrip(port)
        if not got:
            raise ConnectionResetError("EOF")
    block.unlink()
    time.sleep(0.6)
    assert roundtrip(port, b"healed") == b"healed"
