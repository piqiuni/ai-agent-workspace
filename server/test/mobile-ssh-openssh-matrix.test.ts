import assert from "node:assert/strict";
import {
  spawn,
  spawnSync,
  type ChildProcess,
  type ChildProcessWithoutNullStreams,
} from "node:child_process";
import crypto from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { MAX_NOISE_OUTER_FRAME_BYTES } from "@sovrel/p2p-transport";

import { encodeMobileNoisePreamble } from "../../mobile/src/transport/mobileNoisePreamble.js";
import { deviceKeyFingerprint, type DevicePublicBundle } from "../src/deviceTranscript.js";
import { probeMobileNoiseBinary } from "../src/mobile/gateway/noiseBinary.js";
import { RustNoiseResponderEngine } from "../src/mobile/gateway/noiseTransport.js";
import { createMobileGatewayRuntime } from "../src/mobile/gateway/runtime.js";
import { mobileGrantSetDigest } from "../src/mobile/identity/capabilities.js";
import { mobilePairingBootstrapDigest } from "../src/mobile/identity/pairingProbe.js";
import { buildMobilePairingTranscript } from "../src/mobile/identity/transcript.js";
import type { MobileGrant, MobileRoute } from "../src/mobile/identity/types.js";
import { hashMobilePairingCode } from "../src/mobile/identity/validation.js";
import {
  attachSshDirectIngress,
  attachSshDirectRuntimePolicy,
  createSshDirectPolicy,
  createSshDirectProtocolIngress,
  ensureSshAuthorizedKeySchema,
  recordSshPairingBinding,
  renderRestrictedAuthorizedKey,
  renderWindowsOpenSshConfig,
  sshAuthorizedKeyRouteId,
  sshDirectRestrictionEvidenceDigest,
  SSH_DIRECT_REQUIRED_RESTRICTION_CHECKS,
  type SshDirectPolicy,
} from "../src/mobile/ssh/index.js";

const OWNER = "64b000000000000000000001";
const REQUEST_ID = "mpr:v1:77777777-7777-4777-8777-777777777777";
const MASTER = Buffer.alloc(32, 21);
const MOBILE_PROTOCOL_PORT = matrixPort(
  "SOVREL_SSH_MATRIX_MOBILE_PORT",
  19_443,
);
const HTTP_PORT = matrixPort("SOVREL_SSH_MATRIX_HTTP_PORT", 8060);
const NOW = 1_800_000_000_000;
const MATRIX_CHECKS = [
  "isolated-non-admin-account",
  "sshd-config-validation",
  "pinned-host-key",
  "real-ssh-direct-tcpip-mobile-protocol",
  "real-noise-sidecar-and-mobile-protocol-v1",
  "changed-host-key-no-tunnel-bytes",
  "wrong-user-key",
  "password-authentication-rejected",
  "forwarding-denied-8060",
  "forwarding-denied-effective-http-port",
  "forwarding-denied-other-port",
  "forwarding-denied-hostname",
  "remote-forwarding-denied",
  "shell-denied",
  "pty-denied",
  "sftp-denied",
  "authorized-key-revocation",
  "disconnect-cleanup",
] as const;
type MatrixCheck = (typeof MATRIX_CHECKS)[number];

const enabled =
  process.env.SOVREL_SSH_REAL_MATRIX === "1" && process.platform === "win32";
const sidecarPath = path.resolve(
  process.env.SOVREL_MOBILE_E2EE_BIN ??
    path.join(
      process.cwd(),
      "artifacts",
      "mobile-noise",
      `${process.platform}-${process.arch}`,
      process.platform === "win32" ? "noise_gateway.exe" : "noise_gateway",
    ),
);
const evidencePath = process.env.SOVREL_SSH_MATRIX_EVIDENCE?.trim()
  ? path.resolve(process.env.SOVREL_SSH_MATRIX_EVIDENCE.trim())
  : null;

function matrixPort(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  if (!/^[0-9]{1,5}$/.test(raw.trim())) {
    throw new Error(`${name}_invalid`);
  }
  const value = Number(raw.trim());
  if (!Number.isSafeInteger(value) || value < 1024 || value > 65_535) {
    throw new Error(`${name}_invalid`);
  }
  return value;
}

function parseOpenSshVersion(
  text: string,
): {
  readonly version: string;
  readonly major: number;
  readonly minor: number;
  readonly patch: number | null;
  readonly build: string | null;
} | null {
  const match =
    /OpenSSH_for_Windows_(\d+)\.(\d+)(?:p(\d+))?(?:,\s*([^\r\n]+))?/.exec(
      text,
    );
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor)) return null;
  return {
    version: match[0].trim(),
    major,
    minor,
    patch: match[3] === undefined ? null : Number(match[3]),
    build: match[4]?.trim() ?? null,
  };
}

function matrixPolicy(
  route: Extract<MobileRoute, { readonly kind: "ssh" }>,
  opensshVersion: string,
  gatewayHttpPort: number,
): SshDirectPolicy {
  const baseEvidence = {
    version: "windows-openssh-restrictions-v1" as const,
    status: "verified" as const,
    opensshVersion,
    accountKind: "dedicated-non-admin" as const,
    binding: {
      version: "ssh-direct-restriction-binding-v1" as const,
      sshEndpointHost: route.host,
      sshEndpointPort: route.port,
      sshUsername: route.username,
      mobileProtocolPort: route.mobileProtocolPort,
    },
    checks: Object.fromEntries(
      SSH_DIRECT_REQUIRED_RESTRICTION_CHECKS.map((name) => [name, true]),
    ),
    verifiedAt: NOW,
  };
  return createSshDirectPolicy(
    {
      route,
      hostKeyAlgorithm: "ssh-ed25519",
      evidence: {
        ...baseEvidence,
        evidenceDigest: sshDirectRestrictionEvidenceDigest(baseEvidence),
      },
      maxConnections: 4,
    },
    { gatewayHttpPort, now: NOW },
  );
}

function noisePackageVersion(): string {
  const manifest = readFileSync(
    path.join(process.cwd(), "packages", "mobile-e2ee", "Cargo.toml"),
    "utf8",
  );
  const version = /^\s*version\s*=\s*"([^"]+)"/m.exec(manifest)?.[1];
  if (!version) throw new Error("mobile_e2ee_package_version_missing");
  return version;
}

function sha256File(filePath: string): string {
  return crypto.createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

function hex(value: Uint8Array): string {
  return Buffer.from(value).toString("hex");
}

function fromHex(value: string): Uint8Array {
  return Uint8Array.from(Buffer.from(value, "hex"));
}

function forwardSlashes(value: string): string {
  return value.replace(/\\/g, "/");
}

function lengthPrefixedJson(value: unknown): Uint8Array {
  const payload = new TextEncoder().encode(JSON.stringify(value));
  const output = new Uint8Array(payload.byteLength + 4);
  output[0] = (payload.byteLength >>> 24) & 0xff;
  output[1] = (payload.byteLength >>> 16) & 0xff;
  output[2] = (payload.byteLength >>> 8) & 0xff;
  output[3] = payload.byteLength & 0xff;
  output.set(payload, 4);
  return output;
}

function parseLengthPrefixedJson(frame: Uint8Array): Record<string, unknown> {
  const length =
    frame[0]! * 0x1000000 +
    ((frame[1]! << 16) >>> 0) +
    (frame[2]! << 8) +
    frame[3]!;
  assert.equal(length, frame.byteLength - 4);
  return JSON.parse(
    new TextDecoder("utf-8", { fatal: true }).decode(frame.subarray(4)),
  ) as Record<string, unknown>;
}

class FrameReader {
  readonly #socket: net.Socket;
  readonly #frames: Uint8Array[] = [];
  readonly #waiters: Array<{
    resolve(frame: Uint8Array): void;
    reject(error: Error): void;
  }> = [];
  #buffer = Buffer.alloc(0);
  #closed = false;

  constructor(socket: net.Socket) {
    this.#socket = socket;
    socket.on("data", (chunk: Buffer) => {
      this.#buffer = Buffer.concat([this.#buffer, chunk]);
      while (this.#buffer.byteLength >= 4) {
        const length = this.#buffer.readUInt32BE(0);
        const total = 4 + length;
        if (length <= 0 || total > MAX_NOISE_OUTER_FRAME_BYTES) {
          this.fail(new Error("frame_too_large"));
          return;
        }
        if (this.#buffer.byteLength < total) break;
        const frame = Uint8Array.from(this.#buffer.subarray(0, total));
        this.#buffer = this.#buffer.subarray(total);
        const waiter = this.#waiters.shift();
        if (waiter) waiter.resolve(frame);
        else this.#frames.push(frame);
      }
    });
    socket.once("close", () => {
      this.#closed = true;
      this.fail(new Error("socket_closed"));
    });
    socket.once("error", (error) => {
      this.#closed = true;
      this.fail(error);
    });
  }

  next(timeoutMs = 5_000): Promise<Uint8Array> {
    const frame = this.#frames.shift();
    if (frame) return Promise.resolve(frame);
    if (this.#closed) return Promise.reject(new Error("socket_closed"));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const index = this.#waiters.findIndex((entry) => entry.resolve === resolve);
        if (index >= 0) this.#waiters.splice(index, 1);
        reject(new Error("frame_timeout"));
      }, timeoutMs);
      this.#waiters.push({
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
    });
  }

  private fail(error: Error): void {
    for (const waiter of this.#waiters.splice(0)) waiter.reject(error);
  }
}

class NoiseSidecar {
  readonly #child: ChildProcessWithoutNullStreams;
  readonly #pending = new Map<
    number,
    { resolve(value: Record<string, unknown>): void; reject(error: Error): void }
  >();
  #buffer = "";
  #nextId = 0;

  constructor(executable: string) {
    this.#child = spawn(executable, [], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    this.#child.stdout.setEncoding("utf8");
    this.#child.stdout.on("data", (chunk: string) => this.#consume(chunk));
    this.#child.stderr.resume();
    this.#child.once("error", () => this.#fail());
    this.#child.once("exit", () => this.#fail());
  }

  call(op: string, input: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    const id = ++this.#nextId;
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject });
      this.#child.stdin.write(`${JSON.stringify({ ...input, op, id })}\n`);
    });
  }

  close(): void {
    if (!this.#child.killed) this.#child.kill();
    this.#fail();
  }

  #consume(chunk: string): void {
    this.#buffer += chunk;
    let newline = this.#buffer.indexOf("\n");
    while (newline >= 0) {
      const line = this.#buffer.slice(0, newline).trim();
      this.#buffer = this.#buffer.slice(newline + 1);
      if (line) {
        const response = JSON.parse(line) as {
          id: number;
          ok: boolean;
          result?: Record<string, unknown>;
          error?: string;
        };
        const pending = this.#pending.get(response.id);
        if (pending) {
          this.#pending.delete(response.id);
          if (response.ok && response.result) pending.resolve(response.result);
          else pending.reject(new Error(response.error ?? "noise_sidecar_failed"));
        }
      }
      newline = this.#buffer.indexOf("\n");
    }
  }

  #fail(): void {
    for (const pending of this.#pending.values()) {
      pending.reject(new Error("noise_sidecar_closed"));
    }
    this.#pending.clear();
  }
}

class RealNoiseClient {
  readonly #socket: net.Socket;
  readonly #reader: FrameReader;
  readonly #sidecar: NoiseSidecar;
  readonly #handleId: string;

  private constructor(
    socket: net.Socket,
    reader: FrameReader,
    sidecar: NoiseSidecar,
    handleId: string,
  ) {
    this.#socket = socket;
    this.#reader = reader;
    this.#sidecar = sidecar;
    this.#handleId = handleId;
  }

  static async connect(
    port: number,
    binding: {
      readonly protocol: string;
      readonly protocolVersion: number;
      readonly gatewayId: string;
      readonly deviceId: string;
      readonly gatewayKeyEpoch: number;
      readonly deviceKeyEpoch: number;
      readonly capabilitySetDigest: Uint8Array;
      readonly route: MobileRoute;
      readonly bootstrapDigest: Uint8Array;
      readonly connectionNonce: Uint8Array;
    },
    device: {
      readonly bundle: DevicePublicBundle;
      readonly x25519PrivateKeyHex: string;
    },
    gatewayX25519PublicKeyHex: string,
    executable: string,
  ): Promise<RealNoiseClient> {
    const socket = net.connect({ host: "127.0.0.1", port });
    await new Promise<void>((resolve, reject) => {
      socket.once("connect", resolve);
      socket.once("error", reject);
    });
    const reader = new FrameReader(socket);
    const sidecar = new NoiseSidecar(executable);
    try {
      const begin = await sidecar.call("beginInitiator", {
        binding: {
          gatewayId: binding.gatewayId,
          deviceId: binding.deviceId,
          gatewayKeyEpoch: binding.gatewayKeyEpoch,
          deviceKeyEpoch: binding.deviceKeyEpoch,
          capabilitySetDigest: hex(binding.capabilitySetDigest),
          route: binding.route,
          bootstrapDigest: hex(binding.bootstrapDigest),
          connectionNonce: hex(binding.connectionNonce),
        },
        mobilePrivateKey: device.x25519PrivateKeyHex,
        gatewayPublicKey: gatewayX25519PublicKeyHex,
      });
      const handleId = String(begin.handleId);
      socket.write(encodeMobileNoisePreamble(binding as never, device.bundle));
      const m1 = await sidecar.call("writeHandshake", { handleId });
      socket.write(fromHex(String(m1.frame)));
      const m2 = await reader.next();
      const opened = await sidecar.call("readHandshake", {
        handleId,
        frame: hex(m2),
      });
      assert.equal(opened.payload, "");
      await sidecar.call("finishInitiator", { handleId });
      return new RealNoiseClient(socket, reader, sidecar, handleId);
    } catch (error) {
      sidecar.close();
      socket.destroy();
      throw error;
    }
  }

  async sendJson(message: unknown): Promise<void> {
    const sealed = await this.#sidecar.call("seal", {
      handleId: this.#handleId,
      payload: hex(lengthPrefixedJson(message)),
    });
    this.#socket.write(fromHex(String(sealed.frame)));
  }

  async receiveJson(): Promise<Record<string, unknown>> {
    const seal = await this.#reader.next();
    const opened = await this.#sidecar.call("open", {
      handleId: this.#handleId,
      frame: hex(seal),
    });
    return parseLengthPrefixedJson(fromHex(String(opened.payload)));
  }

  async hello(): Promise<void> {
    const clientRequestId = crypto.randomUUID();
    await this.sendJson({
      v: 1,
      type: "hello",
      clientRequestId,
      protocolVersions: [1],
      client: { platform: "android", appVersion: "ssh-matrix" },
    });
    const welcome = await this.receiveJson();
    assert.equal(welcome.type, "welcome");
    assert.equal(welcome.replyTo, clientRequestId);
  }

  async request(
    method: string,
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const requestId = crypto.randomUUID();
    await this.sendJson({ v: 1, type: "request", requestId, method, params });
    const response = await this.receiveJson();
    assert.equal(response.type, "response");
    assert.equal(response.replyTo, requestId);
    return response;
  }

  close(): void {
    this.#sidecar.close();
    this.#socket.destroy();
  }
}

function runSync(command: string, args: readonly string[]): ReturnType<typeof spawnSync> {
  return spawnSync(command, [...args], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 15_000,
  });
}

function requireSuccess(result: ReturnType<typeof spawnSync>, label: string): string {
  assert.equal(
    result.status,
    0,
    `${label} failed: ${String(result.stderr ?? result.stdout ?? "")}`,
  );
  return String(result.stdout ?? "");
}

async function captureProcess(
  command: string,
  args: readonly string[],
  options: {
    readonly timeoutMs?: number;
    readonly env?: NodeJS.ProcessEnv;
  } = {},
): Promise<{
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
}> {
  const child = spawn(command, [...args], {
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
    env: options.env ?? process.env,
  });
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
  child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill();
  }, options.timeoutMs ?? 8_000);
  const status = await new Promise<number | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) => resolve(code));
  }).finally(() => clearTimeout(timer));
  return {
    status,
    stdout: Buffer.concat(stdout).toString("utf8"),
    stderr: Buffer.concat(stderr).toString("utf8"),
    timedOut,
  };
}

async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const port = address.port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

async function waitTcp(port: number, open: boolean, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const connected = await new Promise<boolean>((resolve) => {
      const socket = net.connect({ host: "127.0.0.1", port });
      socket.once("connect", () => {
        socket.destroy();
        resolve(true);
      });
      socket.once("error", () => resolve(false));
    });
    if (connected === open) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`timed out waiting for port ${port} open=${String(open)}`);
}

async function waitFor(predicate: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise<void>((resolve) => setTimeout(resolve, 25));
  }
}

function readSshdPid(pidFile: string): number | null {
  try {
    const raw = readFileSync(pidFile, "utf8").trim();
    if (!/^[0-9]{1,10}$/.test(raw)) return null;
    const pid = Number(raw);
    return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

async function waitForProcessExit(pid: number, timeoutMs = 8_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!processExists(pid)) return true;
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
  }
  return !processExists(pid);
}

function deviceFixture() {
  const signing = crypto.generateKeyPairSync("ed25519");
  const encryption = crypto.generateKeyPairSync("x25519");
  const privateJwk = encryption.privateKey.export({ format: "jwk" }) as { d: string };
  const bundle: DevicePublicBundle = {
    version: "device-public-bundle-v1",
    deviceId: "dev:v1:44444444-4444-4444-8444-444444444444",
    ed25519PublicKey: (signing.publicKey.export({ format: "jwk" }) as { x: string }).x,
    x25519PublicKey: (encryption.publicKey.export({ format: "jwk" }) as { x: string }).x,
    signingAlgorithm: "Ed25519",
    encryptionAlgorithm: "X25519",
    keyEpoch: 3,
    createdAt: NOW - 500,
  };
  return {
    bundle,
    signingPrivateKey: signing.privateKey,
    x25519PrivateKeyHex: hex(Buffer.from(privateJwk.d, "base64url")),
  };
}

test(
  "isolated Windows OpenSSH fixed-forward matrix with pinned host key and secondary auth",
  { skip: !enabled },
  async () => {
    assert.equal(enabled, true, "set SOVREL_SSH_REAL_MATRIX=1 on Windows");
    assert.equal(existsSync(sidecarPath), true, `missing Noise sidecar: ${sidecarPath}`);
    const noiseBuild = await probeMobileNoiseBinary(sidecarPath);
    const noiseSha256 = sha256File(sidecarPath);
    const packageVersion = noisePackageVersion();
    assert.notEqual(
      MOBILE_PROTOCOL_PORT,
      8060,
      "mobile protocol port must not be the Gateway HTTP port",
    );
    assert.notEqual(
      MOBILE_PROTOCOL_PORT,
      HTTP_PORT,
      "mobile protocol port must differ from the configured HTTP port",
    );
    const systemRoot = process.env.SystemRoot ?? "C:\\Windows";
    const sshdExe = path.join(systemRoot, "System32", "OpenSSH", "sshd.exe");
    const sshExe = path.join(systemRoot, "System32", "OpenSSH", "ssh.exe");
    const sshKeygenExe = path.join(systemRoot, "System32", "OpenSSH", "ssh-keygen.exe");
    assert.equal(existsSync(sshdExe), true, "Windows OpenSSH sshd.exe is required");
    assert.equal(existsSync(sshExe), true, "Windows OpenSSH ssh.exe is required");
    assert.equal(existsSync(sshKeygenExe), true, "Windows OpenSSH ssh-keygen.exe is required");
    const versionResult = runSync(sshdExe, ["-V"]);
    const openssh = parseOpenSshVersion(
      `${String(versionResult.stderr ?? "")}\n${String(versionResult.stdout ?? "")}`,
    );
    assert.ok(openssh, "OpenSSH_for_Windows version must be discoverable");
    assert.ok(
      openssh.major > 9 || (openssh.major === 9 && openssh.minor >= 5),
      `OpenSSH_for_Windows 9.5 or newer is required; found ${openssh.version}`,
    );

    const account = `sovrel-mobile-${crypto.randomBytes(2).toString("hex")}`;
    const password = `${crypto.randomBytes(18).toString("base64url")}aA9!`;
    const bundle = mkdtempSync(path.join(tmpdir(), "sovrel-mobile-ssh-matrix-"));
    const hostDir = path.join(bundle, "host");
    const clientDir = path.join(bundle, "client");
    const authorizedKeys = path.join(bundle, "authorized_keys");
    const denyCommand = path.join(bundle, "deny-command.cmd");
    const sshdConfig = path.join(bundle, "sshd_config");
    const knownHosts = path.join(bundle, "known_hosts");
    const wrongKnownHosts = path.join(bundle, "wrong_known_hosts");
    const emptyConfig = path.join(bundle, "empty_ssh_config");
    const runSshd = path.join(bundle, "run-sshd.cmd");
    const sshdLog = path.join(bundle, "sshd-run.log");
    const sshdPidFile = path.join(bundle, "sshd.pid");
    const taskName = `SovrelSshMatrix-${crypto.randomBytes(4).toString("hex")}`;
    let ingress: ReturnType<typeof createSshDirectProtocolIngress> | null = null;
    let runtime: ReturnType<typeof createMobileGatewayRuntime> | null = null;
    let database: DatabaseSync | null = null;
    let forward: ChildProcess | null = null;
    let noiseClient: RealNoiseClient | null = null;
    let accountCreated = false;
    let taskCreated = false;
    let sshPort = 0;
    let sshdPid: number | null = null;
    let matrixPassed = false;
    const completedChecks = new Set<MatrixCheck>();

    try {
      const add = runSync("pwsh.exe", [
        "-NoProfile",
        "-Command",
        `New-LocalUser -Name '${account}' -Password (ConvertTo-SecureString '${password}' -AsPlainText -Force) -AccountNeverExpires -PasswordNeverExpires | Out-Null`,
      ]);
      requireSuccess(add, "create isolated local account");
      accountCreated = true;
      const memberCount = requireSuccess(
        runSync("pwsh.exe", [
          "-NoProfile",
          "-Command",
          `(Get-LocalGroupMember -SID S-1-5-32-544 | Where-Object { $_.Name -match "\\\\${account}$" } | Measure-Object).Count`,
        ]),
        "verify non-admin account",
      ).trim();
      assert.equal(memberCount, "0", "isolated account must not be an administrator");
      completedChecks.add("isolated-non-admin-account");

      requireSuccess(
        runSync("icacls.exe", [
          bundle,
          "/inheritance:r",
          "/grant:r",
          "*S-1-5-18:(OI)(CI)F",
          "*S-1-5-32-544:(OI)(CI)F",
          `${account}:(OI)(CI)RX`,
        ]),
        "bundle ACL",
      );
      mkdirSync(hostDir, { recursive: true });
      mkdirSync(clientDir, { recursive: true });
      requireSuccess(
        runSync("icacls.exe", [
          hostDir,
          "/inheritance:r",
          "/grant:r",
          "*S-1-5-18:(OI)(CI)F",
          "*S-1-5-32-544:(OI)(CI)F",
        ]),
        "host-key ACL",
      );
      requireSuccess(
        runSync("icacls.exe", [
          clientDir,
          "/inheritance:r",
          "/grant:r",
          "*S-1-5-18:(OI)(CI)F",
          "*S-1-5-32-544:(OI)(CI)F",
        ]),
        "client-key ACL",
      );

      sshPort = await freePort();
      while ([8060, HTTP_PORT, MOBILE_PROTOCOL_PORT].includes(sshPort)) {
        sshPort = await freePort();
      }
      let localForwardPort = await freePort();
      while (
        [8060, HTTP_PORT, MOBILE_PROTOCOL_PORT, sshPort].includes(localForwardPort)
      ) {
        localForwardPort = await freePort();
      }
      const otherDeniedPort = [19444, 19445, 19446].find(
        (candidate) =>
          ![8060, HTTP_PORT, MOBILE_PROTOCOL_PORT, sshPort, localForwardPort].includes(
            candidate,
          ),
      );
      assert.ok(otherDeniedPort, "a distinct denied forwarding port is required");
      const hostKey = path.join(hostDir, "ssh_host_ed25519_key");
      const wrongHostKey = path.join(hostDir, "wrong_host_ed25519_key");
      const clientKey = path.join(clientDir, "client_ed25519_key");
      const wrongClientKey = path.join(clientDir, "wrong_client_ed25519_key");
      for (const key of [hostKey, wrongHostKey, clientKey, wrongClientKey]) {
        requireSuccess(
          runSync(sshKeygenExe, ["-q", "-t", "ed25519", "-N", "", "-f", key]),
          `generate key ${path.basename(key)}`,
        );
      }
      writeFileSync(
        authorizedKeys,
        `${renderRestrictedAuthorizedKey(
          readFileSync(`${clientKey}.pub`, "utf8").trim(),
          MOBILE_PROTOCOL_PORT,
          HTTP_PORT,
        )}\n`,
        "utf8",
      );
      requireSuccess(
        runSync("icacls.exe", [
          authorizedKeys,
          "/inheritance:r",
          "/grant:r",
          "*S-1-5-18:F",
          "*S-1-5-32-544:F",
          `${account}:R`,
        ]),
        "authorized_keys ACL",
      );
      writeFileSync(denyCommand, "@echo off\r\nexit /b 1\r\n", "ascii");
      writeFileSync(
        sshdConfig,
        renderWindowsOpenSshConfig({
          accountName: account,
          sshPort,
          hostKeyPath: hostKey,
          authorizedKeysPath: authorizedKeys,
          denyCommandPath: denyCommand,
          pidFile: sshdPidFile,
          mobileProtocolPort: MOBILE_PROTOCOL_PORT,
          gatewayHttpPort: HTTP_PORT,
        }),
        "utf8",
      );
      writeFileSync(emptyConfig, "", "utf8");
      const hostPublic = readFileSync(`${hostKey}.pub`, "utf8").trim();
      const wrongHostPublic = readFileSync(`${wrongHostKey}.pub`, "utf8").trim();
      writeFileSync(knownHosts, `[127.0.0.1]:${sshPort} ${hostPublic}\n`, "utf8");
      writeFileSync(wrongKnownHosts, `[127.0.0.1]:${sshPort} ${wrongHostPublic}\n`, "utf8");
      const fingerprint = /SHA256:[A-Za-z0-9+/=]+/.exec(
        requireSuccess(runSync(sshKeygenExe, ["-lf", `${hostKey}.pub`]), "host fingerprint"),
      )?.[0];
      assert.ok(fingerprint, "host key fingerprint");

      requireSuccess(
        runSync(sshdExe, ["-t", "-f", sshdConfig]),
        "sshd configuration check",
      );
      completedChecks.add("sshd-config-validation");
      const systemAclScript = [
        "$acl = [System.Security.AccessControl.FileSecurity]::new()",
        "$acl.SetAccessRuleProtection($true, $false)",
        "$system = [System.Security.Principal.NTAccount]'NT AUTHORITY\\SYSTEM'",
        "$acl.SetOwner($system)",
        "$rule = [System.Security.AccessControl.FileSystemAccessRule]::new($system, [System.Security.AccessControl.FileSystemRights]::FullControl, [System.Security.AccessControl.AccessControlType]::Allow)",
        "$acl.AddAccessRule($rule)",
        `Set-Acl -LiteralPath '${forwardSlashes(hostKey)}' -AclObject $acl`,
      ].join("; ");
      requireSuccess(
        runSync("pwsh.exe", ["-NoProfile", "-Command", systemAclScript]),
        "host-key file ACL",
      );
      writeFileSync(
        runSshd,
        [
          "@echo off",
          `"${forwardSlashes(sshdExe)}" -D -e -f "${forwardSlashes(sshdConfig)}" >> "${forwardSlashes(sshdLog)}" 2>&1`,
          "",
        ].join("\r\n"),
        "ascii",
      );
      requireSuccess(
        runSync("pwsh.exe", [
          "-NoProfile",
          "-Command",
          [
            `$action = New-ScheduledTaskAction -Execute 'cmd.exe' -Argument '/c "${forwardSlashes(runSshd)}"'`,
            "$principal = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest",
            `Register-ScheduledTask -TaskName '${taskName}' -Action $action -Principal $principal -Force | Out-Null`,
            `Start-ScheduledTask -TaskName '${taskName}'`,
          ].join("; "),
        ]),
        "start isolated SYSTEM sshd task",
      );
      taskCreated = true;
      const readSshdLog = (): string => {
        try {
          return readFileSync(sshdLog, "utf8").slice(-2_000);
        } catch {
          return "";
        }
      };
      try {
        await waitTcp(sshPort, true);
      } catch (error) {
        throw new Error(
          `isolated sshd failed to listen: ${readSshdLog()}`,
          { cause: error },
        );
      }
      await waitFor(() => readSshdPid(sshdPidFile) !== null, "temporary sshd PID");
      sshdPid = readSshdPid(sshdPidFile);
      assert.ok(sshdPid !== null, "temporary sshd PID must be recorded");

      database = new DatabaseSync(":memory:");
      database.exec("PRAGMA foreign_keys = ON");
      const route: Extract<MobileRoute, { readonly kind: "ssh" }> = {
        kind: "ssh",
        host: "win-gw.example.test",
        port: sshPort,
        username: account,
        hostKeyFingerprint: fingerprint,
        mobileProtocolPort: MOBILE_PROTOCOL_PORT,
      };
      const policy = matrixPolicy(route, openssh.version, HTTP_PORT);
      runtime = createMobileGatewayRuntime({
        database,
        masterSecret: MASTER,
        gatewayVersion: "0.1.73-openssh-matrix",
        enabled: true,
        now: () => NOW,
        noiseEngine: new RustNoiseResponderEngine({
          executablePath: sidecarPath,
          requestTimeoutMs: 5_000,
        }),
      });
      attachSshDirectRuntimePolicy(runtime, policy, {
        gatewayHttpPort: HTTP_PORT,
        mobileProtocolPort: MOBILE_PROTOCOL_PORT,
      });
      await runtime.validateNoiseStartup();
      ingress = createSshDirectProtocolIngress(runtime, {
        database,
        gatewayHttpPort: HTTP_PORT,
        policy,
        port: MOBILE_PROTOCOL_PORT,
        handshakeTimeoutMs: 5_000,
        revalidateIntervalMs: 50,
      });
      await ingress.listen();
      attachSshDirectIngress(runtime, ingress);
      const grants: MobileGrant[] = [{
        capability: "sessions.read",
        resource: { kind: "gateway", id: runtime.gateway.gatewayId },
        constraints: {},
      }];
      const pairingCode = Buffer.alloc(32, 0x42).toString("base64url");
      const created = runtime.identityService.createPairingIntent({
        userId: OWNER,
        gatewayDisplayName: "OpenSSH Matrix Gateway",
        gatewayPublicBundle: runtime.gateway.publicBundle,
        routes: [route],
        requestedGrants: grants,
        pairingCode,
        ttlMs: 5 * 60_000,
      });
      assert.equal(created.ok, true, created.ok ? "" : created.error.code);
      if (!created.ok) throw new Error("pairing intent failed");
      const bootstrap = created.value.bootstrap;
      const bootstrapDigest = mobilePairingBootstrapDigest(bootstrap);
      const device = deviceFixture();
      const nonce = Buffer.alloc(32, 7).toString("base64url");
      const transcript = buildMobilePairingTranscript({
        gatewayId: bootstrap.gateway.id,
        gatewayFingerprint: bootstrap.gateway.keyFingerprint,
        intentId: bootstrap.intentId,
        pairingCodeHash: hashMobilePairingCode(pairingCode),
        deviceBundle: device.bundle,
        deviceFingerprint: deviceKeyFingerprint(device.bundle),
        grants,
        nonce,
        issuedAt: NOW,
      });
      const redeemed = runtime.identityService.redeemPairingRequest({
        requestId: REQUEST_ID,
        bootstrap,
        devicePublicBundle: device.bundle,
        platform: "android",
        displayLabel: "OpenSSH Matrix Phone",
        requestedGrants: grants,
        nonce,
        issuedAt: NOW,
        signature: crypto.sign(null, transcript, device.signingPrivateKey).toString("base64url"),
      });
      assert.equal(redeemed.ok, true, redeemed.ok ? "" : redeemed.error.code);
      const approved = runtime.identityService.approvePairingRequest({
        requestId: REQUEST_ID,
        actorUserId: OWNER,
        approvedGrants: grants,
      });
      assert.equal(approved.ok, true, approved.ok ? "" : approved.error.code);

      const binding = {
        protocol: "Noise_IK_25519_ChaChaPoly_BLAKE2s" as const,
        protocolVersion: 1 as const,
        gatewayId: runtime.gateway.gatewayId,
        deviceId: device.bundle.deviceId,
        gatewayKeyEpoch: runtime.gateway.keyEpoch,
        deviceKeyEpoch: device.bundle.keyEpoch,
        capabilitySetDigest: Uint8Array.from(
          Buffer.from(mobileGrantSetDigest(grants), "hex"),
        ),
        route,
        bootstrapDigest: Uint8Array.from(Buffer.from(bootstrapDigest, "hex")),
        connectionNonce: crypto.randomBytes(32),
      };
      assert.equal(
        recordSshPairingBinding(
          {
            database,
            gatewayId: runtime.gateway.gatewayId,
            gatewayKeyEpoch: runtime.gateway.keyEpoch,
            gatewayPublicBundle: runtime.gateway.publicBundle,
            gatewayHttpPort: HTTP_PORT,
            mobileProtocolPort: MOBILE_PROTOCOL_PORT,
            policy,
            identityService: runtime.identityService,
            identityRepository: runtime.identityRepository,
            now: () => NOW,
          },
          {
            bootstrap,
            binding: binding as never,
            devicePublicBundle: device.bundle,
            expectedUserId: OWNER,
          },
        ),
        true,
      );
      ensureSshAuthorizedKeySchema(database);
      database.prepare(
        `INSERT INTO mobile_ssh_authorized_keys (
          gateway_id, device_id, user_id, intent_id, bootstrap_digest,
          route_id, route_handle, key_handle, key_fingerprint, public_key,
          route_json, status, removal_reason, created_at, updated_at, removed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', NULL, ?, ?, NULL)`,
      ).run(
        runtime.gateway.gatewayId,
        device.bundle.deviceId,
        OWNER,
        bootstrap.intentId,
        bootstrapDigest,
        sshAuthorizedKeyRouteId(route, policy),
        "sshroute:v1:11111111-1111-4111-8111-111111111111",
        "sshkey:v1:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        `SHA256:${"B".repeat(43)}`,
        `ssh-ed25519 ${"A".repeat(68)}`,
        JSON.stringify(route),
        NOW,
        NOW,
      );

      const commonSshArgs = [
        "-F",
        emptyConfig,
        "-i",
        clientKey,
        "-p",
        String(sshPort),
        "-o",
        "BatchMode=yes",
        "-o",
        "StrictHostKeyChecking=yes",
        "-o",
        `UserKnownHostsFile=${knownHosts.replace(/\\/g, "/")}`,
        "-o",
        "GlobalKnownHostsFile=NUL",
        "-o",
        "IdentitiesOnly=yes",
        "-o",
        "HostKeyAlgorithms=ssh-ed25519",
        "-o",
        "UpdateHostKeys=no",
        "-o",
        "LogLevel=ERROR",
        "-o",
        "ConnectTimeout=5",
        `${account}@127.0.0.1`,
      ];
      const tunnelArgs = [
        ...commonSshArgs.slice(0, -1),
        "-N",
        "-o",
        "ExitOnForwardFailure=yes",
        "-L",
        `127.0.0.1:${localForwardPort}:127.0.0.1:${MOBILE_PROTOCOL_PORT}`,
        `${account}@127.0.0.1`,
      ];
      forward = spawn(sshExe, tunnelArgs, {
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
      const forwardOutput: Buffer[] = [];
      forward.stderr.on("data", (chunk: Buffer) => forwardOutput.push(chunk));
      forward.stdout.on("data", (chunk: Buffer) => forwardOutput.push(chunk));
      try {
        await waitTcp(localForwardPort, true);
      } catch (error) {
        throw new Error(
          `SSH tunnel did not open: ssh=${Buffer.concat(forwardOutput).toString("utf8")} sshd=${readSshdLog()}`,
          { cause: error },
        );
      }
      completedChecks.add("pinned-host-key");
      const gatewayX25519 = Buffer.from(
        runtime.gateway.publicBundle.x25519PublicKey,
        "base64url",
      );
      try {
        noiseClient = await RealNoiseClient.connect(
          localForwardPort,
          binding,
          device,
          hex(gatewayX25519),
          sidecarPath,
        );
      } catch (error) {
        throw new Error(
          `SSH Noise handshake failed: ingress=${JSON.stringify(ingress.stats())} sshd=${readSshdLog()}`,
          { cause: error },
        );
      }
      completedChecks.add("real-ssh-direct-tcpip-mobile-protocol");
      await noiseClient.hello();
      const capabilities = await noiseClient.request("capability.list", { pageSize: 32 });
      assert.equal(capabilities.ok, true, JSON.stringify(capabilities));
      completedChecks.add("real-noise-sidecar-and-mobile-protocol-v1");
      noiseClient.close();
      noiseClient = null;
      forward.kill();
      forward = null;
      await waitTcp(localForwardPort, false);
      await waitFor(() => ingress.stats().active === 0, "SSH disconnect cleanup");
      completedChecks.add("disconnect-cleanup");

      const acceptedBeforeNegative = ingress.stats().accepted;
      const wrongHostKeyAttempt = await captureProcess(sshExe, [
        "-F",
        emptyConfig,
        "-i",
        clientKey,
        "-p",
        String(sshPort),
        "-o",
        "BatchMode=yes",
        "-o",
        "StrictHostKeyChecking=yes",
        "-o",
        `UserKnownHostsFile=${wrongKnownHosts.replace(/\\/g, "/")}`,
        "-o",
        "GlobalKnownHostsFile=NUL",
        "-o",
        "IdentitiesOnly=yes",
        "-o",
        "HostKeyAlgorithms=ssh-ed25519",
        "-o",
        "UpdateHostKeys=no",
        "-o",
        "LogLevel=ERROR",
        "-N",
        "-L",
        `127.0.0.1:${localForwardPort}:127.0.0.1:${MOBILE_PROTOCOL_PORT}`,
        `${account}@127.0.0.1`,
      ]);
      assert.notEqual(wrongHostKeyAttempt.status, 0);
      assert.match(
        wrongHostKeyAttempt.stderr,
        /Host key verification failed|HOST IDENTIFICATION HAS CHANGED/,
      );
      assert.equal(ingress.stats().accepted, acceptedBeforeNegative);
      completedChecks.add("changed-host-key-no-tunnel-bytes");

      const wrongKey = await captureProcess(sshExe, [
        "-F",
        emptyConfig,
        "-i",
        wrongClientKey,
        "-p",
        String(sshPort),
        "-o",
        "BatchMode=yes",
        "-o",
        "StrictHostKeyChecking=yes",
        "-o",
        `UserKnownHostsFile=${knownHosts.replace(/\\/g, "/")}`,
        "-o",
        "GlobalKnownHostsFile=NUL",
        "-o",
        "IdentitiesOnly=yes",
        "-o",
        "HostKeyAlgorithms=ssh-ed25519",
        "-o",
        "UpdateHostKeys=no",
        "-o",
        "LogLevel=ERROR",
        `${account}@127.0.0.1`,
        "whoami",
      ]);
      assert.notEqual(wrongKey.status, 0);
      assert.match(wrongKey.stderr, /Permission denied/);
      completedChecks.add("wrong-user-key");
      assert.equal(ingress.stats().accepted, acceptedBeforeNegative);

      const csc = [
        path.join(systemRoot, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe"),
        path.join(systemRoot, "Microsoft.NET", "Framework", "v4.0.30319", "csc.exe"),
      ].find((candidate) => existsSync(candidate));
      assert.ok(
        csc,
        "Windows .NET Framework csc.exe is required for the password-rejection subcase",
      );
      if (csc) {
        const askpassSource = path.join(bundle, "askpass.cs");
        const askpassExe = path.join(bundle, "askpass.exe");
        writeFileSync(
          askpassSource,
          'using System; class P { static int Main() { Console.WriteLine("DefinitelyWrongPassword!"); return 0; } }',
          "utf8",
        );
        requireSuccess(
          runSync(csc, ["/nologo", `/out:${askpassExe}`, askpassSource]),
          "compile askpass helper",
        );
        const passwordAttempt = await captureProcess(
          sshExe,
          [
            "-F",
            emptyConfig,
            "-p",
            String(sshPort),
            "-o",
            "BatchMode=no",
            "-o",
            "PreferredAuthentications=password",
            "-o",
            "PubkeyAuthentication=no",
            "-o",
            "KbdInteractiveAuthentication=no",
            "-o",
            "NumberOfPasswordPrompts=1",
            "-o",
            "StrictHostKeyChecking=yes",
            "-o",
            `UserKnownHostsFile=${knownHosts.replace(/\\/g, "/")}`,
            "-o",
            "GlobalKnownHostsFile=NUL",
            "-o",
            "HostKeyAlgorithms=ssh-ed25519",
            "-o",
            "LogLevel=ERROR",
            `${account}@127.0.0.1`,
            "whoami",
          ],
          {
            env: {
              ...process.env,
              SSH_ASKPASS: askpassExe,
              SSH_ASKPASS_REQUIRE: "force",
              DISPLAY: "127.0.0.1:0",
            },
          },
        );
        assert.notEqual(passwordAttempt.status, 0);
        assert.match(
          `${passwordAttempt.stdout}\n${passwordAttempt.stderr}`,
          /Permission denied|Authentication failed|password authentication/i,
          JSON.stringify(passwordAttempt),
        );
        assert.equal(ingress.stats().accepted, acceptedBeforeNegative);
        completedChecks.add("password-authentication-rejected");
      }

      const deniedTargets: ReadonlyArray<{
        readonly target: string;
        readonly checks: readonly MatrixCheck[];
      }> = [
        {
          target: "127.0.0.1:8060",
          checks:
            HTTP_PORT === 8060
              ? ["forwarding-denied-8060", "forwarding-denied-effective-http-port"]
              : ["forwarding-denied-8060"],
        },
        ...(HTTP_PORT === 8060
          ? []
          : [
              {
                target: `127.0.0.1:${HTTP_PORT}`,
                checks: ["forwarding-denied-effective-http-port"] as const,
              },
            ]),
        {
          target: `127.0.0.1:${otherDeniedPort}`,
          checks: ["forwarding-denied-other-port"],
        },
        {
          target: `localhost:${MOBILE_PROTOCOL_PORT}`,
          checks: ["forwarding-denied-hostname"],
        },
      ];
      for (const { target, checks } of deniedTargets) {
        const denied = await captureProcess(sshExe, [
          "-F",
          emptyConfig,
          "-i",
          clientKey,
          "-p",
          String(sshPort),
          "-o",
          "BatchMode=yes",
          "-o",
          "StrictHostKeyChecking=yes",
          "-o",
          `UserKnownHostsFile=${knownHosts.replace(/\\/g, "/")}`,
          "-o",
          "GlobalKnownHostsFile=NUL",
          "-o",
          "IdentitiesOnly=yes",
          "-o",
          "HostKeyAlgorithms=ssh-ed25519",
          "-o",
          "LogLevel=ERROR",
          "-W",
          target,
          `${account}@127.0.0.1`,
        ]);
        assert.notEqual(denied.status, 0, target);
        assert.match(
          `${denied.stdout}\n${denied.stderr}`,
          /administratively prohibited|open failed|stdio forwarding failed/i,
        );
        assert.equal(ingress.stats().accepted, acceptedBeforeNegative);
        for (const check of checks) completedChecks.add(check);
      }
      const remoteForward = await captureProcess(
        sshExe,
        [
          "-F",
          emptyConfig,
          "-i",
          clientKey,
          "-p",
          String(sshPort),
          "-o",
          "BatchMode=yes",
          "-o",
          "StrictHostKeyChecking=yes",
          "-o",
          `UserKnownHostsFile=${knownHosts.replace(/\\/g, "/")}`,
          "-o",
          "GlobalKnownHostsFile=NUL",
          "-o",
          "IdentitiesOnly=yes",
          "-o",
          "HostKeyAlgorithms=ssh-ed25519",
          "-o",
          "ExitOnForwardFailure=yes",
          "-o",
          "LogLevel=ERROR",
          "-N",
          "-R",
          "127.0.0.1:0:127.0.0.1:8060",
          `${account}@127.0.0.1`,
        ],
        { timeoutMs: 5_000 },
      );
      assert.equal(remoteForward.timedOut, false);
      assert.notEqual(remoteForward.status, 0);
      assert.match(
        `${remoteForward.stdout}\n${remoteForward.stderr}`,
        /administratively prohibited|open failed|remote port forwarding failed/i,
      );
      completedChecks.add("remote-forwarding-denied");

      const shell = await captureProcess(sshExe, [
        "-F",
        emptyConfig,
        "-i",
        clientKey,
        "-p",
        String(sshPort),
        "-o",
        "BatchMode=yes",
        "-o",
        "StrictHostKeyChecking=yes",
        "-o",
        `UserKnownHostsFile=${knownHosts.replace(/\\/g, "/")}`,
        "-o",
        "GlobalKnownHostsFile=NUL",
        "-o",
        "IdentitiesOnly=yes",
        "-o",
        "HostKeyAlgorithms=ssh-ed25519",
        "-o",
        "LogLevel=ERROR",
        `${account}@127.0.0.1`,
        "whoami",
      ]);
      assert.notEqual(shell.status, 0);
      assert.doesNotMatch(`${shell.stdout}\n${shell.stderr}`, new RegExp(account, "i"));
      completedChecks.add("shell-denied");
      const pty = await captureProcess(sshExe, [
        "-F",
        emptyConfig,
        "-tt",
        "-i",
        clientKey,
        "-p",
        String(sshPort),
        "-o",
        "BatchMode=yes",
        "-o",
        "StrictHostKeyChecking=yes",
        "-o",
        `UserKnownHostsFile=${knownHosts.replace(/\\/g, "/")}`,
        "-o",
        "GlobalKnownHostsFile=NUL",
        "-o",
        "IdentitiesOnly=yes",
        "-o",
        "HostKeyAlgorithms=ssh-ed25519",
        "-o",
        "LogLevel=ERROR",
        `${account}@127.0.0.1`,
        "whoami",
      ]);
      assert.notEqual(pty.status, 0);
      completedChecks.add("pty-denied");
      const sftp = await captureProcess(sshExe, [
        "-F",
        emptyConfig,
        "-s",
        "-i",
        clientKey,
        "-p",
        String(sshPort),
        "-o",
        "BatchMode=yes",
        "-o",
        "StrictHostKeyChecking=yes",
        "-o",
        `UserKnownHostsFile=${knownHosts.replace(/\\/g, "/")}`,
        "-o",
        "GlobalKnownHostsFile=NUL",
        "-o",
        "IdentitiesOnly=yes",
        "-o",
        "HostKeyAlgorithms=ssh-ed25519",
        "-o",
        "LogLevel=ERROR",
        `${account}@127.0.0.1`,
        "sftp",
      ]);
      assert.notEqual(sftp.status, 0);
      completedChecks.add("sftp-denied");

      writeFileSync(authorizedKeys, "# revoked\n", "utf8");
      const revoked = await captureProcess(sshExe, [
        "-F",
        emptyConfig,
        "-i",
        clientKey,
        "-p",
        String(sshPort),
        "-o",
        "BatchMode=yes",
        "-o",
        "StrictHostKeyChecking=yes",
        "-o",
        `UserKnownHostsFile=${knownHosts.replace(/\\/g, "/")}`,
        "-o",
        "GlobalKnownHostsFile=NUL",
        "-o",
        "IdentitiesOnly=yes",
        "-o",
        "HostKeyAlgorithms=ssh-ed25519",
        "-o",
        "LogLevel=ERROR",
        `${account}@127.0.0.1`,
        "whoami",
      ]);
      assert.notEqual(revoked.status, 0);
      assert.match(revoked.stderr, /Permission denied/);
      completedChecks.add("authorized-key-revocation");

      const missingChecks = MATRIX_CHECKS.filter(
        (check) => !completedChecks.has(check),
      );
      assert.deepEqual(missingChecks, [], "every required matrix check must run");
      matrixPassed = true;
    } finally {
      noiseClient?.close();
      forward?.kill();
      await ingress?.close().catch(() => {});
      await runtime?.close().catch(() => {});
      database?.close();
      let sshdProcessExited = !taskCreated;
      let sshdListenerClosed = !taskCreated;
      if (taskCreated) {
        runSync("pwsh.exe", [
          "-NoProfile",
          "-Command",
          [
            `Stop-ScheduledTask -TaskName '${taskName}' -ErrorAction SilentlyContinue`,
            `Unregister-ScheduledTask -TaskName '${taskName}' -Confirm:$false -ErrorAction SilentlyContinue`,
            ...(sshdPid === null
              ? []
              : [
                  `if (Get-Process -Id ${sshdPid} -ErrorAction SilentlyContinue) { Stop-Process -Id ${sshdPid} -Force }`,
                ]),
          ].join("; "),
        ]);
        if (sshdPid !== null) {
          sshdProcessExited = await waitForProcessExit(sshdPid, 8_000);
        }
        try {
          await waitTcp(sshPort, false, 8_000);
          sshdListenerClosed = true;
        } catch {
          sshdListenerClosed = false;
        }
      }
      if (accountCreated) {
        runSync("pwsh.exe", [
          "-NoProfile",
          "-Command",
          `Remove-LocalUser -Name '${account}' -ErrorAction SilentlyContinue`,
        ]);
      }
      const hostKeyPath = path.join(hostDir, "ssh_host_ed25519_key");
      if (existsSync(hostKeyPath)) {
        runSync("takeown.exe", ["/F", hostKeyPath, "/A"]);
        runSync("icacls.exe", [hostKeyPath, "/reset"]);
      }
      const resolved = path.resolve(bundle);
      const tempRoot = path.resolve(tmpdir());
      if (resolved.startsWith(`${tempRoot}${path.sep}`)) {
        rmSync(resolved, { recursive: true, force: true });
      }
      const cleanupCheck = runSync("pwsh.exe", [
        "-NoProfile",
        "-Command",
        `[pscustomobject]@{ accountRemoved = -not [bool](Get-LocalUser -Name '${account}' -ErrorAction SilentlyContinue); taskRemoved = -not [bool](Get-ScheduledTask -TaskName '${taskName}' -ErrorAction SilentlyContinue) } | ConvertTo-Json -Compress`,
      ]);
      let accountRemoved = false;
      let taskRemoved = false;
      try {
        const parsed = JSON.parse(String(cleanupCheck.stdout).trim()) as {
          readonly accountRemoved?: unknown;
          readonly taskRemoved?: unknown;
        };
        accountRemoved = parsed.accountRemoved === true;
        taskRemoved = parsed.taskRemoved === true;
      } catch {
        accountRemoved = false;
        taskRemoved = false;
      }
      const cleanup = {
        temporaryAccountRemoved: accountRemoved,
        temporaryScheduledTaskRemoved: taskRemoved,
        temporaryBundleRemoved: !existsSync(bundle),
        temporarySshdProcessExited: sshdProcessExited,
        temporarySshdListenerClosed: sshdListenerClosed,
      };
      const cleanupPassed =
        cleanup.temporaryAccountRemoved &&
        cleanup.temporaryScheduledTaskRemoved &&
        cleanup.temporaryBundleRemoved &&
        cleanup.temporarySshdProcessExited &&
        cleanup.temporarySshdListenerClosed;
      if (matrixPassed) {
        assert.equal(
          cleanupPassed,
          true,
          `matrix cleanup incomplete: ${JSON.stringify(cleanup)}`,
        );
      }
      if (matrixPassed && cleanupPassed && evidencePath) {
        const commitSha = requireSuccess(
          runSync("git", ["rev-parse", "HEAD"]),
          "git head for matrix evidence",
        ).trim();
        const statusOutput = requireSuccess(
          runSync("git", ["status", "--porcelain"]),
          "git status for matrix evidence",
        );
        const statusLines = statusOutput
          .split(/\r?\n/)
          .filter((line) => line.length > 0);
        const trackedFilesDirty = statusLines.some(
          (line) => !line.startsWith("?? "),
        );
        const untrackedFilesPresent = statusLines.some((line) =>
          line.startsWith("?? "),
        );
        const workingTreeDirty = statusLines.length > 0;
        const checks = MATRIX_CHECKS.map((name) => ({
          name,
          passed: completedChecks.has(name),
        }));
        const missingChecks = checks
          .filter((check) => !check.passed)
          .map((check) => check.name);
        const passwordPassed = completedChecks.has(
          "password-authentication-rejected",
        );
        const evidence = {
          schemaVersion: "sovrel-ssh-openssh-matrix-evidence-v2",
          gate: {
            env: "SOVREL_SSH_REAL_MATRIX",
            requiredValue: "1",
            platform: process.platform,
            arch: process.arch,
            requiresElevatedPrivileges: true,
          },
          configuration: {
            sshTransportTarget: "127.0.0.1",
            sshPort,
            mobileProtocolPort: MOBILE_PROTOCOL_PORT,
            gatewayHttpPort: HTTP_PORT,
            customGatewayHttpPort: HTTP_PORT !== 8060,
            routeHostClass: "non-loopback-policy-descriptor",
          },
          openssh: {
            product: "OpenSSH_for_Windows",
            version: openssh.version,
            major: openssh.major,
            minor: openssh.minor,
            patch: openssh.patch,
            build: openssh.build,
            minimumVersion: "9.5",
            supported: true,
          },
          noise: {
            package: "sovrel-mobile-e2ee",
            packageVersion,
            sidecarSha256: noiseSha256,
            buildTarget: noiseBuild.buildTarget,
          },
          checks,
          missingChecks,
          passwordSubcase: {
            tool: "csc.exe",
            required: true,
            executed: passwordPassed,
            passed: passwordPassed,
          },
          passed:
            matrixPassed &&
            cleanupPassed &&
            missingChecks.length === 0 &&
            passwordPassed,
          cleanup: {
            ...cleanup,
            cleanupPassed,
          },
          commit: {
            sha: commitSha,
            workingTreeDirty,
            trackedFilesDirty,
            untrackedFilesPresent,
            exactCommit: !workingTreeDirty,
          },
          knownHostsPolicy:
            "test-only files inside the temporary bundle; user known_hosts neither read nor modified",
          generatedAt: new Date().toISOString(),
        };
        writeFileSync(evidencePath, `${JSON.stringify(evidence, null, 2)}\n`, "utf8");
      }
    }
  },
);
