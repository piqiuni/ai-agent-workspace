import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import { setTimeout as delay } from "node:timers/promises";

import { createSshRunner, posixQuote } from "./fixtures/ssh-service/remote-harness.mjs";
import { sanitizeDiagnosticText } from "./native-multimachine-acceptance-config.mjs";

const SSH_CONFIG_SOURCE = process.platform === "win32" ? "NUL" : "/dev/null";

const HTTP_FIXTURE = `#!/usr/bin/env python3
import argparse
import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

parser = argparse.ArgumentParser()
parser.add_argument("--port", type=int, required=True)
parser.add_argument("--marker", required=True)
args = parser.parse_args()

class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path.split("?", 1)[0] != "/acceptance":
            self.send_response(404)
            self.end_headers()
            return
        body = json.dumps({
            "fixture": "sovrel-acceptance-tunnel",
            "marker": args.marker,
        }).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, _format, *_args):
        return

server = ThreadingHTTPServer(("127.0.0.1", args.port), Handler)
server.serve_forever()
`;

function destination(config) {
  const host = String(config.host ?? "").includes(":") && !String(config.host).startsWith("[")
    ? `[${config.host}]`
    : String(config.host ?? "");
  return `${config.user}@${host}`;
}

function jumpDestination(config) {
  const base = destination(config);
  return config.port ? `${base}:${config.port}` : base;
}

async function freeLocalPort() {
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  await new Promise((resolve) => server.close(resolve));
  if (!Number.isInteger(port) || port < 1) throw new Error("could not allocate a local tunnel port");
  return port;
}

function waitForExit(child, timeoutMs = 5_000) {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve({ exited: true, code: child.exitCode, signal: child.signalCode });
      return;
    }
    const timer = setTimeout(
      () => resolve({ exited: false, code: null, signal: null }),
      timeoutMs,
    );
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      resolve({ exited: true, code, signal });
    });
  });
}

function classifyTunnelFailure(stderr, exited, code) {
  const text = sanitizeDiagnosticText(stderr);
  if (/host key|known_hosts|strict host/i.test(text)) return "host-key";
  if (/permission denied|publickey|authentication/i.test(text)) return "auth-required";
  if (/timed? out|timeout/i.test(text)) return "timeout";
  if (/connection refused|no route|unreachable/i.test(text)) return "unreachable";
  if (exited && code !== 0) return "ssh-exited";
  return "tunnel-failed";
}

export function buildRawTunnelArgs({
  target,
  jump = null,
  localPort,
  remoteHost = "127.0.0.1",
  remotePort,
  knownHostsPath,
  keyPaths,
  connectTimeout = 8,
  hostKeyAlias = null,
}) {
  const args = [
    "-F", SSH_CONFIG_SOURCE,
    "-N",
    "-T",
    "-o", "BatchMode=yes",
    "-o", `ConnectTimeout=${connectTimeout}`,
    "-o", "ExitOnForwardFailure=yes",
    "-o", "StrictHostKeyChecking=yes",
    "-o", `UserKnownHostsFile=${knownHostsPath}`,
    "-o", `GlobalKnownHostsFile=${SSH_CONFIG_SOURCE}`,
    "-o", "IdentitiesOnly=yes",
  ];
  for (const keyPath of [...new Set(keyPaths)]) args.push("-i", keyPath);
  if (hostKeyAlias) args.push("-o", `HostKeyAlias=${hostKeyAlias}`);
  if (target.port) args.push("-p", String(target.port));
  if (jump) args.push("-J", jumpDestination(jump));
  args.push("-L", `127.0.0.1:${localPort}:${remoteHost}:${remotePort}`);
  args.push(destination(target));
  return args;
}

function runnerFor(config, deps) {
  const key = `${config.user}@${config.host}`;
  if (deps.runnerFor) return deps.runnerFor(config);
  if (deps.runners?.[key]?.run) return deps.runners[key];
  return createSshRunner({
    host: config.host,
    user: config.user,
    port: config.port ?? undefined,
    keyPath: config.sshKeyPath,
    knownHostsPath: config.knownHostsPath,
  });
}

async function runRemote(runner, argv, timeoutMs) {
  const result = await (runner.runAsync
    ? runner.runAsync(argv, { timeoutMs })
    : Promise.resolve(runner.run(argv, { timeoutMs })));
  if (result.status !== 0 || result.error) {
    throw new Error(
      `remote tunnel command failed: ${sanitizeDiagnosticText(result.stderr || result.error?.message || "")}`,
    );
  }
  return String(result.stdout ?? "").trim();
}

async function startRemoteFixture({ config, runner, marker, sshTimeoutMs }) {
  const portText = await runRemote(runner, [
    "python3",
    "-c",
    "import socket; s=socket.socket(); s.bind(('127.0.0.1',0)); print(s.getsockname()[1]); s.close()",
  ], sshTimeoutMs);
  const port = Number(portText.split(/\r?\n/).at(-1));
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error("remote tunnel fixture did not allocate a valid port");
  }
  const directory = `${config.remoteRoot}/acceptance-tunnel`;
  const encoded = Buffer.from(HTTP_FIXTURE, "utf8").toString("base64");
  const script = [
    "set -eu",
    `root=${posixQuote(config.remoteRoot)}`,
    'test -d "$root"',
    'test ! -L "$root"',
    `dir=${posixQuote(directory)}`,
    'install -d -m 0700 "$dir"',
    `printf '%s' ${posixQuote(encoded)} | base64 -d > "$dir/http_fixture.py"`,
    'chmod 0600 "$dir/http_fixture.py"',
    `nohup python3 "$dir/http_fixture.py" --port ${port} --marker ${posixQuote(marker)} ` +
      `> "$dir/http.log" 2>&1 </dev/null & echo $! > "$dir/pid"`,
    'cat "$dir/pid"',
  ].join("; ");
  const pidText = await runRemote(runner, ["sh", "-c", script], sshTimeoutMs + 10_000);
  const pid = Number(pidText.split(/\r?\n/).at(-1));
  if (!Number.isInteger(pid) || pid < 1) throw new Error("remote tunnel fixture did not report a pid");
  return { config, runner, port, pid, directory };
}

async function stopRemoteFixture(fixture) {
  if (!fixture) return { stopped: true };
  const script = [
    "set -eu",
    `dir=${posixQuote(fixture.directory)}`,
    `pid=${fixture.pid}`,
    'if test -r "/proc/$pid/cmdline"; then',
    '  args=$(tr "\\0" " " < "/proc/$pid/cmdline")',
    '  case "$args" in *"$dir/http_fixture.py"*)',
    '    kill -TERM "$pid" 2>/dev/null || true',
    '    for _ in 1 2 3 4 5 6 7 8 9 10; do kill -0 "$pid" 2>/dev/null || break; sleep 0.2; done',
    '    kill -KILL "$pid" 2>/dev/null || true',
    "  esac",
    "fi",
    'rm -rf -- "$dir"',
  ].join("\n");
  const result = fixture.runner.run(["sh", "-c", script], { timeoutMs: 15_000 });
  return { stopped: !result.error && result.status === 0 };
}

async function checkTunnel({
  name,
  target,
  jump,
  remotePort,
  knownHostsPath,
  keyPaths,
  marker,
  timeoutMs,
  spawnCommand = "ssh",
}) {
  const localPort = await freeLocalPort();
  const args = buildRawTunnelArgs({
    target,
    jump,
    localPort,
    remotePort,
    knownHostsPath,
    keyPaths,
    connectTimeout: Math.max(1, Math.min(60, Math.ceil(timeoutMs / 1_000))),
  });
  const child = spawn(spawnCommand, args, {
    stdio: ["ignore", "ignore", "pipe"],
    windowsHide: true,
  });
  let stderr = "";
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk) => {
    if (stderr.length < 8_192) stderr += chunk;
  });
  const startedAt = Date.now();
  let status = 0;
  let reason = null;
  let markerMatched = false;
  try {
    while (Date.now() - startedAt < timeoutMs) {
      if (child.exitCode !== null) {
        status = child.exitCode;
        break;
      }
      try {
        const response = await fetch(
          `http://127.0.0.1:${localPort}/acceptance?nonce=${encodeURIComponent(marker)}`,
          { signal: AbortSignal.timeout(1_000) },
        );
        if (response.ok) {
          const body = await response.json().catch(() => null);
          markerMatched = body?.marker === marker;
          status = markerMatched ? 200 : 502;
          break;
        }
      } catch {
        /* keep waiting for OpenSSH to establish the forward */
      }
      await delay(150);
    }
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await waitForExit(child, 5_000);
  }
  if (markerMatched) {
    return {
      name,
      ok: true,
      classification: "ok",
      seconds: Math.round((Date.now() - startedAt) / 10) / 100,
      markerMatched: true,
    };
  }
  if (!reason) {
    reason = status === 0
      ? classifyTunnelFailure(stderr, false, null)
      : classifyTunnelFailure(stderr, true, status);
  }
  return {
    name,
    ok: false,
    classification: reason,
    seconds: Math.round((Date.now() - startedAt) / 10) / 100,
    markerMatched: false,
  };
}

function tcpConnectable(port, timeoutMs = 1_000) {
  return new Promise((resolve) => {
    const socket = createConnection({ host: "127.0.0.1", port });
    const timer = setTimeout(() => {
      socket.destroy();
      resolve(false);
    }, timeoutMs);
    socket.once("connect", () => {
      clearTimeout(timer);
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => {
      clearTimeout(timer);
      socket.destroy();
      resolve(false);
    });
  });
}

async function waitForTcpPort(port, child, timeoutMs) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    if (child.exitCode !== null || child.signalCode !== null) return false;
    if (await tcpConnectable(port, 500)) return true;
    await delay(150);
  }
  return false;
}

async function checkStagedChainedTunnel({
  name,
  jump,
  target,
  remotePort,
  knownHostsPath,
  marker,
  timeoutMs,
  spawnCommand = "ssh",
}) {
  const jumpLocalPort = await freeLocalPort();
  const localPort = await freeLocalPort();
  const connectTimeout = Math.max(1, Math.min(60, Math.ceil(timeoutMs / 1_000)));
  const jumpArgs = buildRawTunnelArgs({
    target: jump,
    localPort: jumpLocalPort,
    remoteHost: target.host,
    remotePort: target.port ?? 22,
    knownHostsPath: jump.knownHostsPath,
    keyPaths: [jump.sshKeyPath],
    connectTimeout,
  });
  const jumpChild = spawn(spawnCommand, jumpArgs, {
    stdio: ["ignore", "ignore", "pipe"],
    windowsHide: true,
  });
  let jumpStderr = "";
  jumpChild.stderr?.setEncoding("utf8");
  jumpChild.stderr?.on("data", (chunk) => {
    if (jumpStderr.length < 8_192) jumpStderr += chunk;
  });
  let finalChild = null;
  let finalStderr = "";
  let markerMatched = false;
  let status = 0;
  const startedAt = Date.now();
  try {
    if (!(await waitForTcpPort(jumpLocalPort, jumpChild, timeoutMs))) {
      status = jumpChild.exitCode ?? 255;
    } else {
      const finalArgs = buildRawTunnelArgs({
        target: {
          user: target.user,
          host: "127.0.0.1",
          port: jumpLocalPort,
        },
        localPort,
        remotePort,
        knownHostsPath,
        keyPaths: [target.sshKeyPath],
        connectTimeout,
        hostKeyAlias: target.port ? `[${target.host}]:${target.port}` : target.host,
      });
      finalChild = spawn(spawnCommand, finalArgs, {
        stdio: ["ignore", "ignore", "pipe"],
        windowsHide: true,
      });
      finalChild.stderr?.setEncoding("utf8");
      finalChild.stderr?.on("data", (chunk) => {
        if (finalStderr.length < 8_192) finalStderr += chunk;
      });
      while (Date.now() - startedAt < timeoutMs) {
        if (finalChild.exitCode !== null) {
          status = finalChild.exitCode;
          break;
        }
        try {
          const response = await fetch(
            `http://127.0.0.1:${localPort}/acceptance?nonce=${encodeURIComponent(marker)}`,
            { signal: AbortSignal.timeout(1_000) },
          );
          if (response.ok) {
            const body = await response.json().catch(() => null);
            markerMatched = body?.marker === marker;
            status = markerMatched ? 200 : 502;
            break;
          }
        } catch {
          /* keep waiting for both forwarding stages */
        }
        await delay(150);
      }
    }
  } finally {
    if (finalChild && finalChild.exitCode === null && finalChild.signalCode === null) {
      finalChild.kill();
    }
    if (jumpChild.exitCode === null && jumpChild.signalCode === null) jumpChild.kill();
    await Promise.all([
      finalChild ? waitForExit(finalChild, 5_000) : Promise.resolve({ exited: true }),
      waitForExit(jumpChild, 5_000),
    ]);
  }
  if (markerMatched) {
    return {
      name,
      ok: true,
      classification: "ok",
      seconds: Math.round((Date.now() - startedAt) / 10) / 100,
      markerMatched: true,
      transport: "staged-two-hop-forward",
    };
  }
  return {
    name,
    ok: false,
    classification: classifyTunnelFailure(
      finalStderr || jumpStderr,
      status !== 0,
      status !== 0 ? status : null,
    ),
    seconds: Math.round((Date.now() - startedAt) / 10) / 100,
    markerMatched: false,
    transport: "staged-two-hop-forward",
  };
}

async function combinedKnownHosts(primary, chain, runtimeRoot) {
  if (!runtimeRoot) throw new Error("runtime root is required for combined known_hosts");
  await mkdir(runtimeRoot, { recursive: true, mode: 0o700 });
  const target = `${runtimeRoot}/tunnel-known_hosts`;
  const [a, b] = await Promise.all([
    readFile(primary.knownHostsPath, "utf8"),
    readFile(chain.knownHostsPath, "utf8"),
  ]);
  const entries = new Set(
    [...a.split(/\r?\n/), ...b.split(/\r?\n/)]
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith("#")),
  );
  await writeFile(target, [...entries].join("\n") + "\n", { mode: 0o600 });
  return target;
}

/**
 * Raw-SSH topology proof. Direct forwarding is one hop; chained forwarding
 * uses OpenSSH ProxyJump and is deliberately outside the product's one-hop
 * delegation claim.
 */
export async function runRawSshTunnelChecks({
  primary,
  chain,
  runtimeRoot,
  timeoutMs = 20_000,
  sshTimeoutMs = 20_000,
  marker = `SOVREL-742-${randomBytes(8).toString("hex")}`,
  deps = {},
}) {
  const primaryRunner = runnerFor(primary, deps);
  const chainRunner = runnerFor(chain, deps);
  let directFixture = null;
  let chainFixture = null;
  let direct = { ok: false, attempted: false, classification: "not-run" };
  let chained = { ok: false, attempted: false, classification: "not-run" };
  try {
    directFixture = await startRemoteFixture({
      config: primary,
      runner: primaryRunner,
      marker,
      sshTimeoutMs,
    });
    direct = await checkTunnel({
      name: "direct",
      target: primary,
      remotePort: directFixture.port,
      knownHostsPath: primary.knownHostsPath,
      keyPaths: [primary.sshKeyPath],
      marker,
      timeoutMs,
      spawnCommand: deps.sshBinary,
    });
    direct.attempted = true;

    chainFixture = await startRemoteFixture({
      config: chain,
      runner: chainRunner,
      marker,
      sshTimeoutMs,
    });
    const knownHostsPath = await combinedKnownHosts(primary, chain, runtimeRoot);
    chained = process.platform === "win32"
      ? await checkStagedChainedTunnel({
        name: "proxyjump",
        target: chain,
        jump: primary,
        remotePort: chainFixture.port,
        knownHostsPath,
        marker,
        timeoutMs,
        spawnCommand: deps.sshBinary,
      })
      : await checkTunnel({
        name: "proxyjump",
        target: chain,
        jump: primary,
        remotePort: chainFixture.port,
        knownHostsPath,
        keyPaths: [primary.sshKeyPath, chain.sshKeyPath],
        marker,
        timeoutMs,
        spawnCommand: deps.sshBinary,
      });
    chained.attempted = true;
    chained.hops = 2;
  } catch (error) {
    const classification = classifyTunnelFailure(error.message, false, null);
    if (!direct.attempted) {
      direct = { ok: false, attempted: true, classification, markerMatched: false };
    }
    if (!chained.attempted) {
      chained = { ok: false, attempted: true, classification, markerMatched: false };
    }
  } finally {
    const [directStopped, chainStopped] = await Promise.all([
      stopRemoteFixture(directFixture).catch(() => ({ stopped: false })),
      stopRemoteFixture(chainFixture).catch(() => ({ stopped: false })),
    ]);
    direct.stop = directStopped;
    chained.stop = chainStopped;
  }
  return {
    ok: direct.ok && chained.ok,
    marker,
    direct,
    chained,
    product: {
      oneHopOnly: true,
      multiHopSupported: false,
      declaredCapability: "one-hop product routing; ADR 0047 non-goal",
    },
  };
}
