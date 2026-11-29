#!/usr/bin/env python3
"""Loopback HTTP + vite-hmr WebSocket fixture for SSH Host service previews.

Standard library only. The fixture binds 127.0.0.1 on an ephemeral port, serves
an HTML page that shows "HMR marker v1", upgrades /hmr with the "vite-hmr"
WebSocket subprotocol, sends {"type":"connected"} then {"type":"update",...},
and the page flips to "HMR marker v2".

Every artifact is written under an explicit --run-root: server.json holds the
port/PID/status and fixture.log holds the event log. The run root must be an
absolute, empty directory inside --allowed-base (default: system temp dir) and
is rejected when it resolves into the Codex home, an SSH config, or the home
directory itself.

Exit codes: 0 graceful stop, 1 runtime failure, 2 invalid arguments or run root.
"""

from __future__ import annotations

import argparse
import base64
import hashlib
import json
import os
import signal
import socket
import sys
import tempfile
import threading
import time
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
WS_PATH = "/hmr"
SUBPROTOCOL = "vite-hmr"
MAX_FRAME_BYTES = 1 << 20
OP_TEXT = 0x1
OP_BINARY = 0x2
OP_CLOSE = 0x8
OP_PING = 0x9
OP_PONG = 0xA

HTML = """<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="fixture" content="ssh-service-remote-hmr" />
    <title>SSH service HMR fixture</title>
  </head>
  <body>
    <main id="status">HMR marker v1</main>
    <script>
      const status = document.getElementById("status");
      const marker = (text) => {
        if (status) status.textContent = text;
      };
      marker("HMR marker v1");
      const target = new URL("hmr", document.baseURI);
      const socket = new WebSocket(target, ["vite-hmr"]);
      socket.addEventListener("message", (event) => {
        let message;
        try {
          message = JSON.parse(String(event.data));
        } catch {
          return;
        }
        if (message.type === "connected") {
          document.documentElement.dataset.hmrConnected = "1";
        } else if (message.type === "update") {
          document.documentElement.dataset.hmrState = "v2";
          marker("HMR marker v2");
        }
      });
    </script>
  </body>
</html>
"""


class RunRootError(Exception):
    """Raised when --run-root is unsafe or ambiguous."""


def utc_now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")


def recv_exact(conn: socket.socket, size: int) -> bytes:
    chunks = bytearray()
    while len(chunks) < size:
        chunk = conn.recv(size - len(chunks))
        if not chunk:
            raise ConnectionError("peer closed the connection")
        chunks.extend(chunk)
    return bytes(chunks)


def read_frame(conn: socket.socket) -> tuple[int, bytes]:
    first, second = recv_exact(conn, 2)
    opcode = first & 0x0F
    masked = bool(second & 0x80)
    length = second & 0x7F
    if length == 126:
        length = int.from_bytes(recv_exact(conn, 2), "big")
    elif length == 127:
        length = int.from_bytes(recv_exact(conn, 8), "big")
    if length > MAX_FRAME_BYTES:
        raise ConnectionError(f"frame too large: {length} bytes")
    mask = recv_exact(conn, 4) if masked else b""
    payload = recv_exact(conn, length)
    if masked:
        payload = bytes(byte ^ mask[index % 4] for index, byte in enumerate(payload))
    return opcode, payload


def send_frame(conn: socket.socket, opcode: int, payload: bytes) -> None:
    if len(payload) > MAX_FRAME_BYTES:
        raise ConnectionError("refusing to send an oversized frame")
    header = bytearray([0x80 | opcode])
    size = len(payload)
    if size < 126:
        header.append(size)
    elif size < 65536:
        header.append(126)
        header.extend(size.to_bytes(2, "big"))
    else:
        header.append(127)
        header.extend(size.to_bytes(8, "big"))
    conn.sendall(bytes(header) + payload)


def send_text(conn: socket.socket, message: dict[str, Any]) -> None:
    payload = json.dumps(message, separators=(",", ":")).encode("utf-8")
    send_frame(conn, OP_TEXT, payload)


def resolve_run_root(raw: str, raw_base: str) -> Path:
    root = Path(raw)
    base = Path(raw_base)
    if not root.is_absolute():
        raise RunRootError("--run-root must be an absolute path")
    if not base.is_absolute():
        raise RunRootError("--allowed-base must be an absolute path")
    if root.is_symlink():
        raise RunRootError("--run-root must not be a symlink")

    resolved = Path(os.path.realpath(root))
    resolved_base = Path(os.path.realpath(base))
    if resolved == resolved_base:
        raise RunRootError("--run-root must be a per-run subdirectory of --allowed-base")
    if resolved_base not in resolved.parents:
        raise RunRootError(f"--run-root must stay inside --allowed-base ({resolved_base})")

    home = Path(os.path.realpath(Path.home()))
    forbidden = [home / ".codex", home / ".ssh"]
    codex_home = os.environ.get("CODEX_HOME")
    if codex_home:
        forbidden.append(Path(os.path.realpath(codex_home)))
    for item in forbidden:
        if resolved == item or item in resolved.parents:
            raise RunRootError(f"--run-root must not touch protected state ({item})")
    if resolved == home:
        raise RunRootError("--run-root must not be the home directory itself")
    if any(part in (".codex", ".ssh") for part in resolved.parts):
        raise RunRootError("--run-root must not contain protected path segments")

    if resolved.exists():
        if not resolved.is_dir():
            raise RunRootError("--run-root exists and is not a directory")
        if any(resolved.iterdir()):
            raise RunRootError("--run-root must be empty so runs cannot mix artifacts")
    return resolved


class Fixture:
    def __init__(self, run_root: Path, update_delay: float) -> None:
        self.run_root = run_root
        self.update_delay = update_delay
        self.stop_event = threading.Event()
        self.stop_reason = "signal"
        self.server_json = run_root / "server.json"
        self.log_path = run_root / "fixture.log"
        self._log_lock = threading.Lock()
        self._log_file = None
        self.state: dict[str, Any] = {}

    def open_log(self) -> None:
        self._log_file = self.log_path.open("a", encoding="utf-8", buffering=1)

    def log(self, message: str) -> None:
        line = f"{utc_now()} {message}"
        with self._log_lock:
            if self._log_file is not None:
                self._log_file.write(line + "\n")
        print(line, file=sys.stderr, flush=True)

    def write_state(self, status: str, **extra: Any) -> None:
        payload = {
            "fixture": "ssh-service-remote-hmr",
            "status": status,
            "pid": os.getpid(),
            "host": "127.0.0.1",
            **self.state,
            **extra,
        }
        temporary = self.server_json.with_name("server.json.tmp")
        temporary.write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")
        os.replace(temporary, self.server_json)

    def stop(self, reason: str) -> None:
        self.stop_reason = reason
        self.stop_event.set()


class FixtureServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = False

    def __init__(self, fixture: Fixture) -> None:
        super().__init__(("127.0.0.1", 0), FixtureHandler)
        self.fixture = fixture


class FixtureHandler(BaseHTTPRequestHandler):
    server_version = "AiawSshServiceFixture/1.0"
    sys_version = ""
    protocol_version = "HTTP/1.1"

    def log_message(self, format: str, *args: Any) -> None:
        self.server.fixture.log("http " + format % args)

    def do_GET(self) -> None:
        if (self.headers.get("Upgrade") or "").lower() == "websocket":
            if self._is_websocket_path(self.path):
                self._serve_websocket()
            else:
                self.send_error(404, "unknown WebSocket path")
            return

        path = urlsplit(self.path).path
        if path == "/healthz":
            body = json.dumps(
                {
                    "ok": True,
                    "pid": os.getpid(),
                    "port": self.server.server_address[1],
                    "subprotocol": SUBPROTOCOL,
                    "wsPath": WS_PATH,
                }
            ).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body)
            return

        if path in ("/", "/index.html") or path.endswith("/"):
            body = HTML.encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body)
            return

        self.send_error(404, "fixture serves only / and /hmr")

    @staticmethod
    def _is_websocket_path(raw_path: str) -> bool:
        path = urlsplit(raw_path).path
        return path == WS_PATH or path.endswith(WS_PATH)

    def _serve_websocket(self) -> None:
        fixture = self.server.fixture
        key = self.headers.get("Sec-WebSocket-Key")
        version = self.headers.get("Sec-WebSocket-Version")
        offered = [
            item.strip()
            for item in (self.headers.get("Sec-WebSocket-Protocol") or "").split(",")
            if item.strip()
        ]
        if not key or version != "13":
            self.send_error(400, "invalid WebSocket handshake")
            return
        if SUBPROTOCOL not in offered:
            self.send_error(400, "missing vite-hmr subprotocol")
            return

        accept = base64.b64encode(
            hashlib.sha1((key + WS_GUID).encode("ascii")).digest()
        ).decode("ascii")
        fixture.log(f"ws open {self.path}")
        self.wfile.write(
            (
                "HTTP/1.1 101 Switching Protocols\r\n"
                "Upgrade: websocket\r\n"
                "Connection: Upgrade\r\n"
                f"Sec-WebSocket-Accept: {accept}\r\n"
                f"Sec-WebSocket-Protocol: {SUBPROTOCOL}\r\n"
                "\r\n"
            ).encode("ascii")
        )
        self.wfile.flush()
        self.close_connection = True

        connection = self.connection
        try:
            connection.settimeout(0.5)
            send_text(connection, {"type": "connected"})
            if fixture.stop_event.wait(fixture.update_delay):
                return
            send_text(
                connection,
                {
                    "type": "update",
                    "updates": [
                        {
                            "type": "full-reload",
                            "path": "*",
                            "timestamp": int(time.time() * 1000),
                        }
                    ],
                },
            )
            while not fixture.stop_event.is_set():
                try:
                    opcode, payload = read_frame(connection)
                except socket.timeout:
                    continue
                except (ConnectionError, OSError):
                    break
                if opcode == OP_CLOSE:
                    send_frame(connection, OP_CLOSE, payload[:125])
                    break
                if opcode == OP_PING:
                    send_frame(connection, OP_PONG, payload)
                # Client text/binary frames are valid for vite-hmr; ignore them.
        except (ConnectionError, OSError) as error:
            fixture.log(f"ws end {self.path}: {error}")
        finally:
            fixture.log(f"ws close {self.path}")
            self.close_connection = True


def parse_args(argv: list[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Loopback HTTP + vite-hmr WebSocket fixture (stdlib only)."
    )
    parser.add_argument("--run-root", required=True, help="absolute per-run artifact directory")
    parser.add_argument(
        "--allowed-base",
        default=tempfile.gettempdir(),
        help="parent directory that --run-root must stay inside (default: system temp)",
    )
    parser.add_argument(
        "--update-delay",
        type=float,
        default=0.25,
        help="seconds between the connected and update frames (default: 0.25)",
    )
    parser.add_argument(
        "--exit-after",
        type=float,
        default=0.0,
        help="optional bounded lifetime in seconds (default: run until stopped)",
    )
    parser.add_argument(
        "--shutdown-on-stdin",
        action="store_true",
        help="graceful stop on a 'shutdown' line or stdin EOF",
    )
    return parser.parse_args(argv)


def watch_stdin(fixture: Fixture) -> None:
    for line in sys.stdin:
        if line.strip().lower() in ("shutdown", "quit", "exit"):
            fixture.stop("stdin")
            return
    fixture.stop("stdin-eof")


def run(args: argparse.Namespace) -> int:
    if not 0.0 <= args.update_delay <= 10.0:
        raise RunRootError("--update-delay must be between 0 and 10 seconds")
    if args.exit_after < 0.0:
        raise RunRootError("--exit-after must be zero or positive")

    run_root = resolve_run_root(args.run_root, args.allowed_base)
    run_root.mkdir(parents=True, exist_ok=True)

    fixture = Fixture(run_root, args.update_delay)
    fixture.open_log()
    fixture.log(f"starting fixture in {run_root}")

    server: FixtureServer | None = None
    try:
        server = FixtureServer(fixture)
        fixture.state = {
            "port": server.server_address[1],
            "http_url": f"http://127.0.0.1:{server.server_address[1]}/",
            "ws_url": f"ws://127.0.0.1:{server.server_address[1]}{WS_PATH}",
            "ws_path": WS_PATH,
            "subprotocol": SUBPROTOCOL,
            "markers": {"initial": "HMR marker v1", "update": "HMR marker v2"},
            "run_root": str(run_root),
            "started_at": utc_now(),
        }
        fixture.write_state("ready")
    except OSError as error:
        fixture.write_state("failed", error=str(error))
        fixture.log(f"startup failed: {error}")
        return 1

    ready = {
        "status": "ready",
        "pid": os.getpid(),
        "port": fixture.state["port"],
        "http_url": fixture.state["http_url"],
        "ws_url": fixture.state["ws_url"],
        "run_root": str(run_root),
    }
    print(json.dumps(ready), flush=True)

    def on_signal(signum: int, _frame: Any) -> None:
        fixture.stop(f"signal:{signum}")

    signal_names = ["SIGTERM", "SIGINT"]
    if hasattr(signal, "SIGBREAK"):
        signal_names.append("SIGBREAK")
    for name in signal_names:
        signum = getattr(signal, name, None)
        if signum is not None:
            try:
                signal.signal(signum, on_signal)
            except (ValueError, OSError):
                pass

    server_thread = threading.Thread(
        target=server.serve_forever,
        kwargs={"poll_interval": 0.2},
        name="fixture-http",
        daemon=True,
    )
    server_thread.start()

    timer = None
    if args.exit_after > 0.0:
        timer = threading.Timer(args.exit_after, lambda: fixture.stop("exit-after"))
        timer.daemon = True
        timer.start()
    if args.shutdown_on_stdin:
        threading.Thread(
            target=watch_stdin,
            args=(fixture,),
            name="fixture-stdin",
            daemon=True,
        ).start()

    fixture.stop_event.wait()
    fixture.log(f"stopping fixture ({fixture.stop_reason})")
    if timer is not None:
        timer.cancel()
    server.shutdown()
    server_thread.join(timeout=5)
    server.server_close()
    fixture.write_state("stopped", stopped_at=utc_now(), stop_reason=fixture.stop_reason)
    fixture.log("stopped cleanly")
    return 0


def main(argv: list[str]) -> int:
    try:
        args = parse_args(argv)
        return run(args)
    except RunRootError as error:
        print(json.dumps({"status": "invalid", "error": str(error)}), file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
