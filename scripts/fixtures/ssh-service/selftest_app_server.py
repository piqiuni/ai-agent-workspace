#!/usr/bin/env python3
"""Protocol self-test for fake_codex_app_server.py (stdlib only, loopback only)."""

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

SERVER = Path(__file__).resolve().with_name("fake_codex_app_server.py")
WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"


class BufferedSocket:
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
                raise AssertionError("server closed during the handshake")
            self.buffer.extend(chunk)
            if len(self.buffer) > limit:
                raise AssertionError("handshake response is too large")
        index = self.buffer.index(marker) + len(marker)
        payload = bytes(self.buffer[:index])
        del self.buffer[:index]
        return payload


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


def read_headers(reader: BufferedSocket) -> tuple[bytes, dict[str, str]]:
    head = reader.read_until(b"\r\n\r\n", 16384).partition(b"\r\n\r\n")[0]
    lines = head.decode("latin-1").split("\r\n")
    headers: dict[str, str] = {}
    for line in lines[1:]:
        name, _, value = line.partition(":")
        headers[name.strip().lower()] = value.strip()
    return lines[0].encode("latin-1"), headers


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


def connect(port: int, token: str | None) -> tuple[BufferedSocket, bytes, dict[str, str]]:
    conn = socket.create_connection(("127.0.0.1", port), timeout=5)
    conn.settimeout(5)
    reader = BufferedSocket(conn)
    key = base64.b64encode(os.urandom(16)).decode("ascii")
    auth = f"Authorization: Bearer {token}\r\n" if token is not None else ""
    request = (
        "GET / HTTP/1.1\r\n"
        f"Host: 127.0.0.1:{port}\r\n"
        "Upgrade: websocket\r\n"
        "Connection: Upgrade\r\n"
        f"Sec-WebSocket-Key: {key}\r\n"
        "Sec-WebSocket-Version: 13\r\n"
        f"{auth}\r\n"
    ).encode("ascii")
    conn.sendall(request)
    status, headers = read_headers(reader)
    return reader, status, headers


def rpc(reader: BufferedSocket, conn: socket.socket, request_id: int, method: str, params: Any) -> dict[str, Any]:
    conn.sendall(
        masked_frame(
            0x1,
            json.dumps(
                {"id": request_id, "method": method, "params": params},
                separators=(",", ":"),
            ).encode("utf-8"),
        )
    )
    opcode, payload = read_server_frame(reader)
    assert opcode == 0x1, opcode
    message = json.loads(payload)
    assert message.get("id") == request_id, message
    return message


def wait_for_state(path: Path, timeout: float = 10.0) -> dict[str, Any]:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if path.is_file():
            try:
                state = json.loads(path.read_text(encoding="utf-8"))
            except json.JSONDecodeError:
                state = {}
            if state.get("status") == "ready":
                return state
        time.sleep(0.05)
    raise AssertionError(f"server never reported ready in {path}")


def main() -> int:
    temp_base = Path(os.path.realpath(tempfile.gettempdir()))
    temp = Path(tempfile.mkdtemp(prefix="aiaw-fake-app-server-", dir=temp_base))
    run_root = temp / "run"
    token = "selftest-token-0123456789abcdef"
    token_hash = hashlib.sha256(token.encode("utf-8")).hexdigest()
    port = 0
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        port = probe.getsockname()[1]

    process = subprocess.Popen(
        [
            sys.executable,
            str(SERVER),
            "app-server",
            "--listen",
            f"ws://127.0.0.1:{port}",
            "--ws-auth",
            "capability-token",
            "--ws-token-sha256",
            token_hash,
            "--run-root",
            str(run_root),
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
        assert ready_line, "server produced no ready line"
        ready = json.loads(ready_line)
        assert ready["status"] == "ready", ready
        state = wait_for_state(run_root / "app-server.json")
        assert state["listen"] == f"ws://127.0.0.1:{port}", state

        with urllib.request.urlopen(f"http://127.0.0.1:{port}/readyz", timeout=5) as response:
            health = json.loads(response.read())
        assert health["ok"] is True and health["port"] == port, health

        with socket.create_connection(("127.0.0.1", port), timeout=5) as bad:
            bad.settimeout(5)
            bad_reader = BufferedSocket(bad)
            key = base64.b64encode(os.urandom(16)).decode("ascii")
            bad.sendall(
                (
                    "GET / HTTP/1.1\r\n"
                    f"Host: 127.0.0.1:{port}\r\n"
                    "Upgrade: websocket\r\n"
                    "Connection: Upgrade\r\n"
                    f"Sec-WebSocket-Key: {key}\r\n"
                    "Sec-WebSocket-Version: 13\r\n"
                    "Authorization: Bearer wrong-token\r\n"
                    "\r\n"
                ).encode("ascii")
            )
            status, headers = read_headers(bad_reader)
            assert status == b"HTTP/1.1 401 Unauthorized", status
            assert "sec-websocket-accept" not in headers, headers

        conn = socket.create_connection(("127.0.0.1", port), timeout=5)
        try:
            conn.settimeout(5)
            reader = BufferedSocket(conn)
            key = base64.b64encode(os.urandom(16)).decode("ascii")
            conn.sendall(
                (
                    "GET / HTTP/1.1\r\n"
                    f"Host: 127.0.0.1:{port}\r\n"
                    "Upgrade: websocket\r\n"
                    "Connection: Upgrade\r\n"
                    f"Sec-WebSocket-Key: {key}\r\n"
                    "Sec-WebSocket-Version: 13\r\n"
                    f"Authorization: Bearer {token}\r\n"
                    "\r\n"
                ).encode("ascii")
            )
            status, headers = read_headers(reader)
            assert status == b"HTTP/1.1 101 Switching Protocols", status
            expected = base64.b64encode(
                hashlib.sha1((key + WS_GUID).encode("ascii")).digest()
            ).decode("ascii")
            assert headers.get("sec-websocket-accept") == expected, headers

            init = rpc(
                reader,
                conn,
                1,
                "initialize",
                {
                    "clientInfo": {"name": "selftest", "version": "0.1.0"},
                    "capabilities": {"experimentalApi": True},
                },
            )
            assert init["result"]["userAgent"].startswith("fake-codex-app-server"), init
            conn.sendall(
                masked_frame(0x1, b'{"method":"initialized","params":{}}')
            )

            python = sys.executable if os.name == "nt" else "python3"
            executed = rpc(
                reader,
                conn,
                2,
                "command/exec",
                {"command": [python, "-c", "print('app-server-proxy-ok')"]},
            )
            assert executed["result"]["exitCode"] == 0, executed
            assert "app-server-proxy-ok" in executed["result"]["stdout"], executed

            rejected = rpc(
                reader,
                conn,
                3,
                "command/exec",
                {"command": ["/bin/sh", "-c", "echo nope"]},
            )
            assert rejected["error"]["code"] == -32602, rejected

            conn.sendall(masked_frame(0x8, (1000).to_bytes(2, "big")))
            opcode, payload = read_server_frame(reader)
            assert opcode == 0x8 and int.from_bytes(payload[:2], "big") == 1000
        finally:
            conn.close()

        assert process.stdin is not None
        process.stdin.write("shutdown\n")
        process.stdin.flush()
        process.stdin.close()
        assert process.wait(timeout=15) == 0, "server did not exit cleanly"
        stopped = json.loads((run_root / "app-server.json").read_text(encoding="utf-8"))
        assert stopped["status"] == "stopped", stopped
        assert stopped["stopReason"] == "stdin", stopped
        assert (run_root / "app-server.log").stat().st_size > 0

        forbidden_root = Path(__file__).resolve().parent / "forbidden-app-server-run"
        guard = subprocess.run(
            [
                sys.executable,
                str(SERVER),
                "app-server",
                "--listen",
                "ws://0.0.0.0:43210",
                "--ws-auth",
                "capability-token",
                "--ws-token-sha256",
                token_hash,
                "--run-root",
                str(forbidden_root),
            ],
            capture_output=True,
            text=True,
            encoding="utf-8",
            timeout=15,
        )
        assert guard.returncode == 2, guard
        assert "loopback" in guard.stderr, guard.stderr
        assert not forbidden_root.exists(), forbidden_root

        print(json.dumps({"status": "passed", "port": port}))
        return 0
    finally:
        if process.poll() is None:
            process.kill()
            process.wait(timeout=15)
        target = Path(os.path.realpath(temp))
        assert target.parent == temp_base, target
        assert target.name.startswith("aiaw-fake-app-server-"), target
        shutil.rmtree(target, ignore_errors=True)


if __name__ == "__main__":
    raise SystemExit(main())
