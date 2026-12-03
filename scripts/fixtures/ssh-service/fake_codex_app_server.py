#!/usr/bin/env python3
"""Minimal fake Codex app-server for the WSL SSH service smoke.

Accepts the same managed-websocket invocation as Codex:

    fake_codex_app_server.py app-server \
        --listen ws://127.0.0.1:<port> \
        --ws-auth capability-token \
        --ws-token-sha256 <sha256> \
        --run-root <absolute per-run dir>

It serves GET /readyz and a WebSocket JSON-RPC endpoint that implements
`initialize`, a deliberately narrow `command/exec`, and an opt-in synthetic
`codex/native/*` lifecycle. The native lifecycle never runs a shell, model, or
user command; it only returns deterministic protocol fixtures. Every artifact
and child HOME/TMP lives under --run-root. Loopback binding is mandatory.

Exit codes: 0 graceful stop, 1 runtime failure, 2 invalid arguments or run root.
"""

from __future__ import annotations

import argparse
import base64
import hashlib
import json
import os
import re
import signal
import socket
import subprocess
import sys
import threading
import time
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
OP_TEXT = 0x1
OP_CLOSE = 0x8
OP_PING = 0x9
OP_PONG = 0xA
MAX_FRAME_BYTES = 1 << 20
MAX_SCRIPT_BYTES = 64 * 1024
MAX_ARG_BYTES = 256 * 1024
MAX_EXEC_MS = 60_000
TOKEN_HASH_RE = re.compile(r"^[a-f0-9]{64}$")
NATIVE_SCENARIOS = {"succeed", "cancel", "method-missing"}


class ArgumentError(Exception):
    """Invalid CLI, listen URL, or run root."""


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


def send_json(conn: socket.socket, message: dict[str, Any]) -> None:
    send_frame(conn, OP_TEXT, json.dumps(message, separators=(",", ":")).encode("utf-8"))


def validate_run_root(raw: str) -> Path:
    root = Path(raw)
    if not root.is_absolute():
        raise ArgumentError("--run-root must be an absolute path")
    if root.is_symlink():
        raise ArgumentError("--run-root must not be a symlink")
    resolved = Path(os.path.realpath(root))
    home = Path(os.path.realpath(Path.home()))
    forbidden = [home / ".codex", home / ".ssh"]
    codex_home = os.environ.get("CODEX_HOME")
    if codex_home:
        forbidden.append(Path(os.path.realpath(codex_home)))
    for item in forbidden:
        if resolved == item or item in resolved.parents:
            raise ArgumentError(f"--run-root must not touch protected state ({item})")
    if resolved == home:
        raise ArgumentError("--run-root must not be the home directory itself")
    if any(part in (".codex", ".ssh") for part in resolved.parts):
        raise ArgumentError("--run-root must not contain protected path segments")
    if resolved.exists():
        if not resolved.is_dir():
            raise ArgumentError("--run-root exists and is not a directory")
        if any(resolved.iterdir()):
            raise ArgumentError("--run-root must be empty so runs cannot mix artifacts")
    return resolved


def parse_listen(raw: str) -> tuple[str, int]:
    parsed = urlsplit(raw)
    if parsed.scheme != "ws":
        raise ArgumentError("--listen must use the ws:// scheme")
    if parsed.hostname != "127.0.0.1":
        raise ArgumentError("--listen must bind loopback 127.0.0.1")
    if parsed.username or parsed.password or parsed.query or parsed.fragment:
        raise ArgumentError("--listen must not contain credentials, query, or fragment")
    if parsed.path not in ("", "/"):
        raise ArgumentError("--listen must not contain a path")
    try:
        port = parsed.port
    except ValueError as error:
        raise ArgumentError(f"--listen port is invalid: {error}")
    if not isinstance(port, int) or port < 1 or port > 65535:
        raise ArgumentError("--listen port must be an integer in 1..65535")
    return parsed.hostname, port


def bearer_token(header: str | None) -> str | None:
    value = (header or "").strip()
    if not value.startswith("Bearer "):
        return None
    token = value[len("Bearer "):].strip()
    if not token or any(char.isspace() for char in token):
        return None
    return token


class AppServer:
    def __init__(
        self,
        run_root: Path,
        listen: str,
        port: int,
        token_hash: str,
        allow_anonymous: bool = False,
        native_scenario: str = "succeed",
    ) -> None:
        self.run_root = run_root
        self.listen = listen
        self.port = port
        self.token_hash = token_hash
        self.allow_anonymous = allow_anonymous
        self.native_scenario = native_scenario
        self.stop_event = threading.Event()
        self.stop_reason = "signal"
        self.native_runs: dict[str, dict[str, Any]] = {}
        self.native_run_counter = 0
        self.connections: set[socket.socket] = set()
        self.connection_lock = threading.Lock()
        self.approval_counter = 9000
        self.approval_ids: set[int] = set()
        self.approval_responses: dict[int, Any] = {}
        self.hold_thread_list = False
        self.state_path = run_root / "app-server.json"
        self.log_path = run_root / "app-server.log"
        self._log_lock = threading.Lock()
        self._log_file = None
        self.codex_home = run_root / "codex-home"
        self.temp_dir = run_root / "tmp"

    def prepare(self) -> None:
        self.codex_home.mkdir(mode=0o700, exist_ok=True)
        self.temp_dir.mkdir(mode=0o700, exist_ok=True)
        self._log_file = self.log_path.open("a", encoding="utf-8", buffering=1)

    def log(self, message: str) -> None:
        line = f"{utc_now()} {message}"
        with self._log_lock:
            if self._log_file is not None:
                self._log_file.write(line + "\n")
        print(line, file=sys.stderr, flush=True)

    def write_state(self, status: str, **extra: Any) -> None:
        payload = {
            "fixture": "fake-codex-app-server",
            "status": status,
            "pid": os.getpid(),
            "listen": self.listen,
            "port": self.port,
            "wsAuth": "capability-token",
            "tokenSha256": self.token_hash,
            "runRoot": str(self.run_root),
            "startedAt": self.started_at,
            **extra,
        }
        temporary = self.state_path.with_name("app-server.json.tmp")
        temporary.write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")
        os.replace(temporary, self.state_path)

    def stop(self, reason: str) -> None:
        self.stop_reason = reason
        self.stop_event.set()

    def token_allowed(self, header: str | None) -> bool:
        if self.allow_anonymous:
            return True
        token = bearer_token(header)
        if token is None:
            return False
        return hashlib.sha256(token.encode("utf-8")).hexdigest() == self.token_hash

    def create_native_run(self, task_prompt: str) -> str:
        self.native_run_counter += 1
        native_id = f"native-{self.native_run_counter}"
        self.native_runs[native_id] = {
            "state": "running",
            "summary": task_prompt,
        }
        return native_id

    def emit_approval(self, method: str = "item/commandExecution/requestApproval") -> int:
        self.approval_counter += 1
        request_id = self.approval_counter
        self.approval_ids.add(request_id)
        with self.connection_lock:
            connections = list(self.connections)
        payload = json.dumps(
            {
                "id": request_id,
                "method": method,
                "params": {
                    "threadId": "fixture-thread",
                    "turnId": "fixture-turn",
                    "itemId": "fixture-item",
                    "reason": "synthetic agent lifecycle approval",
                },
            }
        ).encode("utf-8")
        for connection in connections:
            try:
                send_frame(connection, OP_TEXT, payload)
            except OSError:
                continue
        self.log(f"fixture emitted approval id={request_id} targets={len(connections)}")
        return request_id

    def fixture_state(self) -> dict[str, Any]:
        return {
            "approvalIds": sorted(self.approval_ids),
            "approvalResponses": {str(key): value for key, value in self.approval_responses.items()},
            "holdThreadList": self.hold_thread_list,
            "connections": len(self.connections),
        }

    def child_env(self) -> dict[str, str]:
        home = str(self.run_root / "home")
        Path(home).mkdir(mode=0o700, exist_ok=True)
        return {
            "PATH": os.environ.get("PATH", "/usr/local/bin:/usr/bin:/bin"),
            "HOME": home,
            "TMPDIR": str(self.temp_dir),
            "TMP": str(self.temp_dir),
            "TEMP": str(self.temp_dir),
            "LANG": "C.UTF-8",
            "PYTHONIOENCODING": "utf-8",
        }


class AppServerHandler(BaseHTTPRequestHandler):
    server_version = "FakeCodexAppServer/0.1"
    sys_version = ""
    protocol_version = "HTTP/1.1"

    def log_message(self, format: str, *args: Any) -> None:
        self.server.app.log(f"http {format % args}")

    def do_GET(self) -> None:
        path = urlsplit(self.path).path
        if path == "/readyz":
            body = json.dumps(
                {
                    "ok": True,
                    "pid": os.getpid(),
                    "port": self.server.app.port,
                    "listen": self.server.app.listen,
                }
            ).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body)
            return

        if path == "/fixture/state":
            body = json.dumps(self.server.app.fixture_state()).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body)
            return

        if (self.headers.get("Upgrade") or "").lower() == "websocket":
            if path not in ("", "/"):
                self.send_error(404, "WebSocket endpoint is /")
                return
            self._serve_websocket()
            return

        self.send_error(404, "fake app-server serves only /readyz and the WebSocket")

    def do_POST(self) -> None:
        path = urlsplit(self.path).path
        length = int(self.headers.get("Content-Length") or "0")
        raw = self.rfile.read(length) if length > 0 else b""
        if path == "/fixture/approval":
            request = json.loads(raw or b"{}")
            method = str(request.get("method") or "item/commandExecution/requestApproval")
            request_id = self.server.app.emit_approval(method)
            body = json.dumps({"id": request_id}).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        if path == "/fixture/hold-thread-list":
            request = json.loads(raw or b"{}")
            self.server.app.hold_thread_list = bool(request.get("hold"))
            body = json.dumps({"holdThreadList": self.server.app.hold_thread_list}).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        self.send_error(404, "unknown fixture control endpoint")

    def _serve_websocket(self) -> None:
        app = self.server.app
        if not app.token_allowed(self.headers.get("Authorization")):
            body = b'{"error":"unauthorized"}'
            self.send_response(401)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Connection", "close")
            self.end_headers()
            self.wfile.write(body)
            self.close_connection = True
            app.log("ws rejected: bad bearer token")
            return

        key = self.headers.get("Sec-WebSocket-Key")
        version = self.headers.get("Sec-WebSocket-Version")
        if not key or version != "13":
            self.send_error(400, "invalid WebSocket handshake")
            return
        accept = base64.b64encode(
            hashlib.sha1((key + WS_GUID).encode("ascii")).digest()
        ).decode("ascii")
        app.log(f"ws open {self.path}")
        self.wfile.write(
            (
                "HTTP/1.1 101 Switching Protocols\r\n"
                "Upgrade: websocket\r\n"
                "Connection: Upgrade\r\n"
                f"Sec-WebSocket-Accept: {accept}\r\n"
                "\r\n"
            ).encode("ascii")
        )
        self.wfile.flush()
        self.close_connection = True

        connection = self.connection
        initialized = False
        with app.connection_lock:
            app.connections.add(connection)
        try:
            connection.settimeout(0.5)
            while not app.stop_event.is_set():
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
                    continue
                if opcode != OP_TEXT:
                    continue
                initialized = self._dispatch(app, connection, payload, initialized)
        except (ConnectionError, OSError) as error:
            app.log(f"ws end {self.path}: {error}")
        finally:
            with app.connection_lock:
                app.connections.discard(connection)
            app.log(f"ws close {self.path}")
            self.close_connection = True

    def _dispatch(
        self,
        app: AppServer,
        connection: socket.socket,
        payload: bytes,
        initialized: bool,
    ) -> bool:
        try:
            message = json.loads(payload.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            app.log("ws ignored malformed JSON")
            return initialized
        if not isinstance(message, dict):
            return initialized

        method = message.get("method")
        request_id = message.get("id")
        if method == "initialize":
            app.log("rpc initialize")
            send_json(
                connection,
                {
                    "id": request_id,
                    "result": {
                        "userAgent": "fake-codex-app-server/0.1.0",
                        "codexHome": str(app.codex_home),
                    },
                },
            )
            return True
        if method == "initialized" and request_id is None:
            app.log("rpc initialized notification")
            return initialized
        if method == "thread/list":
            if not initialized:
                self._respond_error(connection, request_id, -32002, "initialize first")
                return initialized
            if app.hold_thread_list:
                app.log("rpc thread/list held by fixture")
                return initialized
            send_json(
                connection,
                {
                    "id": request_id,
                    "result": {
                        "data": [
                            {
                                "id": "fixture-thread",
                                "name": "Agent lifecycle fixture",
                                "cwd": "/tmp/agent-lifecycle-fixture",
                                "status": "idle",
                                "updatedAt": int(time.time()),
                                "preview": "synthetic agent lifecycle fixture",
                            }
                        ]
                    },
                },
            )
            return initialized
        if method == "command/exec":
            if not initialized:
                self._respond_error(connection, request_id, -32002, "initialize first")
                return initialized
            try:
                command, cwd, timeout_ms = self._command_params(app, message.get("params"))
                result = self._execute(app, command, cwd, timeout_ms)
                app.log(f"rpc command/exec exit={result['exitCode']}")
                send_json(connection, {"id": request_id, "result": result})
            except ValueError as error:
                app.log(f"rpc command/exec rejected: {error}")
                self._respond_error(connection, request_id, -32602, str(error))
            return initialized
        if method == "codex/test/emit-event-stream":
            if not initialized:
                self._respond_error(connection, request_id, -32002, "initialize first")
                return initialized
            values = self._native_params(message.get("params"))
            thread_id = values.get("threadId", "fixture-thread")
            turn_id = values.get("turnId", "fixture-turn")
            item_id = values.get("itemId", "fixture-item")
            if not all(isinstance(value, str) and value for value in (thread_id, turn_id, item_id)):
                self._respond_error(connection, request_id, -32602, "event ids must be non-empty strings")
                return initialized
            notifications = [
                {"method": "turn/started", "params": {"threadId": thread_id, "turn": {"id": turn_id}}},
                {"method": "item/started", "params": {"threadId": thread_id, "turnId": turn_id, "item": {"id": item_id, "type": "commandExecution"}}},
                {"method": "item/completed", "params": {"threadId": thread_id, "turnId": turn_id, "item": {"id": item_id, "type": "commandExecution", "result": {"path": "C:\\Users\\fixture\\secret.txt"}}}},
                {"method": "turn/completed", "params": {"threadId": thread_id, "turn": {"id": turn_id, "status": "failed", "error": {"message": "failed at C:\\Users\\fixture\\secret.txt"}}}},
            ]
            for notification in notifications:
                send_json(connection, notification)
            send_json(connection, {"id": request_id, "result": {"emitted": len(notifications)}})
            return initialized
        if request_id is not None and method is None:
            app.approval_responses[int(request_id)] = message.get("result")
            if int(request_id) in app.approval_ids:
                app.log(f"fixture approval response id={request_id}")
            return initialized
        if method.startswith("codex/native/"):
            if not initialized:
                self._respond_error(connection, request_id, -32002, "initialize first")
                return initialized
            self._dispatch_native(app, connection, request_id, method, message.get("params"))
            return initialized
        if request_id is not None:
            self._respond_error(connection, request_id, -32601, f"method not found: {method}")
        return initialized

    @staticmethod
    def _native_params(params: Any) -> dict[str, Any]:
        if params is None:
            return {}
        if not isinstance(params, dict):
            raise ValueError("native params must be an object")
        return params

    def _dispatch_native(
        self,
        app: AppServer,
        connection: socket.socket,
        request_id: Any,
        method: str,
        params: Any,
    ) -> None:
        if app.native_scenario == "method-missing":
            self._respond_error(connection, request_id, -32601, f"method not found: {method}")
            return
        try:
            values = self._native_params(params)
            if method == "codex/native/start":
                task_prompt = values.get("taskPrompt", "synthetic native task")
                if not isinstance(task_prompt, str) or not task_prompt.strip():
                    raise ValueError("taskPrompt must be a non-empty string")
                native_id = app.create_native_run(task_prompt)
                send_json(
                    connection,
                    {"id": request_id, "result": {"accepted": True, "nativeRunId": native_id}},
                )
                return

            native_id = values.get("nativeRunId")
            if not isinstance(native_id, str) or native_id not in app.native_runs:
                self._respond_error(connection, request_id, -32602, "unknown nativeRunId")
                return
            run = app.native_runs[native_id]

            if method == "codex/native/events":
                if run["state"] == "running" and app.native_scenario == "succeed":
                    run["state"] = "succeeded"
                    events = [{
                        "kind": "terminal",
                        "nativeRunId": native_id,
                        "status": "succeeded",
                    }]
                elif run["state"] == "canceled":
                    events = [{
                        "kind": "terminal",
                        "nativeRunId": native_id,
                        "status": "canceled",
                    }]
                else:
                    events = []
                send_json(connection, {"id": request_id, "result": {"cursor": "1", "events": events}})
                return

            if method == "codex/native/cancel":
                if run["state"] == "running":
                    run["state"] = "canceled"
                    outcome = "acknowledged"
                else:
                    outcome = "unknown"
                send_json(connection, {"id": request_id, "result": {"outcome": outcome}})
                return

            if method == "codex/native/collect":
                send_json(
                    connection,
                    {
                        "id": request_id,
                        "result": {
                            "summary": run["summary"],
                            "error": None if run["state"] == "succeeded" else run["state"],
                        },
                    },
                )
                return

            self._respond_error(connection, request_id, -32601, f"method not found: {method}")
        except ValueError as error:
            self._respond_error(connection, request_id, -32602, str(error))

    @staticmethod
    def _respond_error(
        connection: socket.socket, request_id: Any, code: int, message: str
    ) -> None:
        send_json(connection, {"id": request_id, "error": {"code": code, "message": message}})

    def _command_params(
        self, app: AppServer, params: Any
    ) -> tuple[list[str], str, int]:
        if not isinstance(params, dict):
            raise ValueError("command/exec params must be an object")
        command = params.get("command")
        if (
            not isinstance(command, list)
            or not 3 <= len(command) <= 4
            or not all(isinstance(part, str) for part in command)
        ):
            raise ValueError("command must be python3 -c <script> [arg]")
        interpreter = Path(command[0]).name.lower()
        if interpreter not in ("python3", "python3.exe", "python.exe", "python"):
            raise ValueError("only python3 -c proxy commands are allowed")
        if command[1] != "-c":
            raise ValueError("only python3 -c proxy commands are allowed")
        if len(command[2]) > MAX_SCRIPT_BYTES or (
            len(command) == 4 and len(command[3]) > MAX_ARG_BYTES
        ):
            raise ValueError("proxy command is too large")
        if any("\x00" in part for part in command):
            raise ValueError("proxy command contains NUL")

        cwd_value = params.get("cwd")
        cwd = str(app.run_root)
        if cwd_value is not None:
            if not isinstance(cwd_value, str) or not os.path.isabs(cwd_value):
                raise ValueError("cwd must be an absolute path inside the run root")
            requested = Path(os.path.realpath(cwd_value))
            if requested != app.run_root and app.run_root not in requested.parents:
                raise ValueError("cwd must stay inside the run root")
            if not requested.is_dir():
                raise ValueError("cwd must be an existing directory")
            cwd = str(requested)

        timeout_value = params.get("timeoutMs", 30_000)
        if (
            not isinstance(timeout_value, int)
            or timeout_value < 1
            or timeout_value > MAX_EXEC_MS
        ):
            raise ValueError("timeoutMs must be an integer in 1..60000")
        return command, cwd, timeout_value

    @staticmethod
    def _execute(app: AppServer, command: list[str], cwd: str, timeout_ms: int) -> dict[str, Any]:
        try:
            completed = subprocess.run(
                command,
                cwd=cwd,
                env=app.child_env(),
                stdin=subprocess.DEVNULL,
                capture_output=True,
                timeout=timeout_ms / 1000,
                check=False,
            )
            return {
                "exitCode": completed.returncode,
                "stdout": completed.stdout.decode("utf-8", "replace"),
                "stderr": completed.stderr.decode("utf-8", "replace"),
            }
        except subprocess.TimeoutExpired as error:
            return {
                "exitCode": 124,
                "stdout": (error.stdout or b"").decode("utf-8", "replace"),
                "stderr": f"command timed out after {timeout_ms}ms",
            }
        except OSError as error:
            return {"exitCode": 127, "stdout": "", "stderr": str(error)}


class AppServerHttp(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = False

    def __init__(self, app: AppServer) -> None:
        super().__init__(("127.0.0.1", app.port), AppServerHandler)
        self.app = app

    def handle_error(self, request: Any, client_address: Any) -> None:
        if isinstance(sys.exc_info()[1], (ConnectionResetError, BrokenPipeError)):
            return
        super().handle_error(request, client_address)


def parse_args(argv: list[str]) -> argparse.Namespace:
    if argv and argv[0] == "app-server":
        argv = argv[1:]
    parser = argparse.ArgumentParser(description="Fake Codex app-server (stdlib only).")
    parser.add_argument("--listen", required=True, help="ws://127.0.0.1:<port>")
    parser.add_argument("--ws-auth", required=True, help="must be capability-token")
    parser.add_argument("--ws-token-sha256", required=True, help="sha256 of the bearer token")
    parser.add_argument("--run-root", required=True, help="absolute per-run artifact directory")
    parser.add_argument(
        "--exit-after", type=float, default=0.0, help="optional bounded lifetime in seconds"
    )
    parser.add_argument(
        "--shutdown-on-stdin",
        action="store_true",
        help="graceful stop on a 'shutdown' line or stdin EOF",
    )
    parser.add_argument(
        "--allow-anonymous",
        action="store_true",
        help="test-only mode that accepts WebSocket connections without a bearer token",
    )
    parser.add_argument(
        "--native-scenario",
        choices=sorted(NATIVE_SCENARIOS),
        default="succeed",
        help="deterministic codex/native fixture behavior",
    )
    return parser.parse_args(argv)


def watch_stdin(app: AppServer) -> None:
    for line in sys.stdin:
        if line.strip().lower() in ("shutdown", "quit", "exit"):
            app.stop("stdin")
            return
    app.stop("stdin-eof")


def run(args: argparse.Namespace) -> int:
    if args.ws_auth != "capability-token":
        raise ArgumentError("--ws-auth must be capability-token")
    token_hash = str(args.ws_token_sha256).strip().lower()
    if not TOKEN_HASH_RE.match(token_hash):
        raise ArgumentError("--ws-token-sha256 must be 64 lowercase hex characters")
    if args.exit_after < 0.0:
        raise ArgumentError("--exit-after must be zero or positive")
    host, port = parse_listen(args.listen)
    run_root = validate_run_root(args.run_root)
    run_root.mkdir(parents=True, exist_ok=True)

    app = AppServer(
        run_root,
        args.listen,
        port,
        token_hash,
        allow_anonymous=args.allow_anonymous,
        native_scenario=args.native_scenario,
    )
    app.prepare()
    app.started_at = utc_now()
    app.log(f"starting fake app-server on {host}:{port} in {run_root}")

    server: AppServerHttp | None = None
    try:
        server = AppServerHttp(app)
        app.write_state("ready")
    except OSError as error:
        app.write_state("failed", error=str(error))
        app.log(f"startup failed: {error}")
        return 1

    print(
        json.dumps(
            {
                "status": "ready",
                "pid": os.getpid(),
                "listen": app.listen,
                "port": port,
                "runRoot": str(run_root),
            }
        ),
        flush=True,
    )

    def on_signal(signum: int, _frame: Any) -> None:
        app.stop(f"signal:{signum}")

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
        name="fake-app-server-http",
        daemon=True,
    )
    server_thread.start()

    timer = None
    if args.exit_after > 0.0:
        timer = threading.Timer(args.exit_after, lambda: app.stop("exit-after"))
        timer.daemon = True
        timer.start()
    if args.shutdown_on_stdin:
        threading.Thread(target=watch_stdin, args=(app,), daemon=True).start()

    app.stop_event.wait()
    app.log(f"stopping fake app-server ({app.stop_reason})")
    if timer is not None:
        timer.cancel()
    server.shutdown()
    server_thread.join(timeout=5)
    server.server_close()
    app.write_state("stopped", stoppedAt=utc_now(), stopReason=app.stop_reason)
    app.log("stopped cleanly")
    return 0


def main(argv: list[str]) -> int:
    try:
        args = parse_args(argv)
        return run(args)
    except ArgumentError as error:
        print(json.dumps({"status": "invalid", "error": str(error)}), file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
