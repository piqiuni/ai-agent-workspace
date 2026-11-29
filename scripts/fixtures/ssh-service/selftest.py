#!/usr/bin/env python3
"""Protocol-level self-test for remote_hmr_fixture.py (stdlib only, loopback only).

Starts the fixture under a fresh temp run root, verifies the HTML marker, the
HTTP /healthz endpoint, the WebSocket upgrade (Accept key + vite-hmr
subprotocol), both server frames, client frame parsing, graceful shutdown, and
the run-root guard that rejects paths outside the per-run base.
"""

from __future__ import annotations

import base64
import hashlib
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import urllib.request
from pathlib import Path
from typing import Any

FIXTURE = Path(__file__).resolve().with_name("remote_hmr_fixture.py")
WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"


def masked_frame(opcode: int, payload: bytes) -> bytes:
    mask = os.urandom(4)
    header = bytearray([0x80 | opcode])
    size = len(payload)
    if size < 126:
        header.append(0x80 | size)
    elif size < 65536:
        header.append(0x80 | 126)
        header.extend(size.to_bytes(2, "big"))
    else:
        header.append(0x80 | 127)
        header.extend(size.to_bytes(8, "big"))
    masked = bytes(byte ^ mask[index % 4] for index, byte in enumerate(payload))
    return bytes(header) + mask + masked


class BufferedSocket:
    """Reads the handshake and WebSocket frames without losing coalesced bytes."""

    def __init__(self, conn: socket.socket) -> None:
        self.conn = conn
        self.buffer = bytearray()

    def read_exact(self, size: int) -> bytes:
        while len(self.buffer) < size:
            chunk = self.conn.recv(max(4096, size - len(self.buffer)))
            if not chunk:
                raise AssertionError("server closed the WebSocket unexpectedly")
            self.buffer.extend(chunk)
        payload = bytes(self.buffer[:size])
        del self.buffer[:size]
        return payload

    def read_until(self, marker: bytes, limit: int) -> bytes:
        while marker not in self.buffer:
            chunk = self.conn.recv(4096)
            if not chunk:
                raise AssertionError("server closed during the WebSocket handshake")
            self.buffer.extend(chunk)
            if len(self.buffer) > limit:
                raise AssertionError("handshake response is too large")
        index = self.buffer.index(marker) + len(marker)
        payload = bytes(self.buffer[:index])
        del self.buffer[:index]
        return payload


def read_server_frame(reader: BufferedSocket) -> tuple[int, bytes]:
    first, second = reader.read_exact(2)
    opcode = first & 0x0F
    if second & 0x80:
        raise AssertionError("server frames must not be masked")
    size = second & 0x7F
    if size == 126:
        size = int.from_bytes(reader.read_exact(2), "big")
    elif size == 127:
        size = int.from_bytes(reader.read_exact(8), "big")
    return opcode, reader.read_exact(size)


def read_headers(reader: BufferedSocket) -> tuple[bytes, dict[str, str]]:
    head = reader.read_until(b"\r\n\r\n", 16384).partition(b"\r\n\r\n")[0]
    lines = head.decode("latin-1").split("\r\n")
    status = lines[0]
    headers: dict[str, str] = {}
    for line in lines[1:]:
        name, _, value = line.partition(":")
        headers[name.strip().lower()] = value.strip()
    return status.encode("latin-1"), headers


def wait_for_state(server_json: Path, timeout: float = 10.0) -> dict[str, Any]:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if server_json.is_file():
            try:
                payload = json.loads(server_json.read_text(encoding="utf-8"))
            except json.JSONDecodeError:
                payload = {}
            if payload.get("status") == "ready":
                return payload
        time.sleep(0.05)
    raise AssertionError(f"fixture never reported ready in {server_json}")


def exercise_protocol(port: int) -> None:
    conn = socket.create_connection(("127.0.0.1", port), timeout=5)
    try:
        conn.settimeout(5)
        reader = BufferedSocket(conn)
        key = base64.b64encode(os.urandom(16)).decode("ascii")
        request = (
            f"GET /hmr HTTP/1.1\r\n"
            f"Host: 127.0.0.1:{port}\r\n"
            "Upgrade: websocket\r\n"
            "Connection: Upgrade\r\n"
            f"Sec-WebSocket-Key: {key}\r\n"
            "Sec-WebSocket-Version: 13\r\n"
            "Sec-WebSocket-Protocol: vite-hmr\r\n"
            "\r\n"
        ).encode("ascii")
        conn.sendall(request)

        status, headers = read_headers(reader)
        assert status == b"HTTP/1.1 101 Switching Protocols", status
        expected = base64.b64encode(
            hashlib.sha1((key + WS_GUID).encode("ascii")).digest()
        ).decode("ascii")
        assert headers.get("sec-websocket-accept") == expected, headers
        assert headers.get("sec-websocket-protocol") == "vite-hmr", headers

        opcode, payload = read_server_frame(reader)
        assert opcode == 0x1, opcode
        assert json.loads(payload) == {"type": "connected"}, payload

        opcode, payload = read_server_frame(reader)
        assert opcode == 0x1, opcode
        update = json.loads(payload)
        assert update["type"] == "update", update
        assert update["updates"][0]["type"] == "full-reload", update

        conn.sendall(masked_frame(0x1, b'{"type":"connected"}'))
        conn.sendall(masked_frame(0x8, (1000).to_bytes(2, "big")))
        opcode, payload = read_server_frame(reader)
        assert opcode == 0x8, opcode
        assert int.from_bytes(payload[:2], "big") == 1000, payload
    finally:
        conn.close()


def main() -> int:
    temp_base = Path(os.path.realpath(tempfile.gettempdir()))
    temp = Path(tempfile.mkdtemp(prefix="aiaw-ssh-service-hmr-", dir=temp_base))
    run_root = temp / "run"
    log_path = run_root / "fixture.log"
    server_json = run_root / "server.json"

    process = subprocess.Popen(
        [
            sys.executable,
            str(FIXTURE),
            "--run-root",
            str(run_root),
            "--allowed-base",
            str(temp_base),
            "--shutdown-on-stdin",
        ],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        encoding="utf-8",
    )
    try:
        ready_line = process.stdout.readline()
        assert ready_line, "fixture produced no ready line"
        ready = json.loads(ready_line)
        assert ready["status"] == "ready", ready
        assert ready["http_url"].startswith("http://127.0.0.1:"), ready

        state = wait_for_state(server_json)
        assert state["host"] == "127.0.0.1", state
        assert state["subprotocol"] == "vite-hmr", state
        assert state["ws_path"] == "/hmr", state

        with urllib.request.urlopen(ready["http_url"], timeout=5) as response:
            body = response.read().decode("utf-8")
        assert "HMR marker v1" in body, body
        assert "HMR marker v2" in body, body
        assert '["vite-hmr"]' in body, body

        with urllib.request.urlopen(
            f"{ready['http_url']}healthz", timeout=5
        ) as response:
            health = json.loads(response.read())
        assert health["ok"] is True and health["port"] == ready["port"], health

        exercise_protocol(int(ready["port"]))

        assert process.stdin is not None
        process.stdin.write("shutdown\n")
        process.stdin.flush()
        process.stdin.close()
        assert process.wait(timeout=15) == 0, "fixture did not exit cleanly"

        stopped = json.loads(server_json.read_text(encoding="utf-8"))
        assert stopped["status"] == "stopped", stopped
        assert stopped["stop_reason"] == "stdin", stopped
        assert log_path.is_file() and log_path.stat().st_size > 0, log_path

        forbidden = Path(__file__).resolve().parent / "forbidden-run-must-not-exist"
        guard = subprocess.run(
            [
                sys.executable,
                str(FIXTURE),
                "--run-root",
                str(forbidden),
            ],
            capture_output=True,
            text=True,
            encoding="utf-8",
            timeout=15,
        )
        assert guard.returncode == 2, guard
        assert "allowed-base" in guard.stderr, guard.stderr
        assert not forbidden.exists(), forbidden

        print(
            json.dumps(
                {
                    "status": "passed",
                    "artifacts": [server_json.name, log_path.name],
                    "port": ready["port"],
                }
            )
        )
        return 0
    finally:
        if process.poll() is None:
            process.kill()
            process.wait(timeout=15)
        target = Path(os.path.realpath(temp))
        assert target.parent == temp_base, target
        assert target.name.startswith("aiaw-ssh-service-hmr-"), target
        shutil.rmtree(target, ignore_errors=True)


if __name__ == "__main__":
    raise SystemExit(main())
