import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";

import type { HostRow } from "../db.js";
import { ensureHostEnabled } from "../hostDisabled.js";
import { remoteCommand, sshArgs } from "../rpc/ssh.js";
import { wrapRemoteShellCommand } from "../rpc/remotePathBootstrap.js";

import type { CliNativeConfigRevision } from "./types.js";
import { CliNativeConfigError } from "./types.js";
import type { CliNativeLocation } from "./providers.js";

const MAX_CONFIG_BYTES = 1024 * 1024;
const BACKUP_DIR = ".aiaw-config-backups";
const MAX_BACKUPS = 5;
const DIGEST_DOMAIN = "ai-agent-workspace/cli-native-config/v1\0";

export interface NativeConfigRead {
  exists: boolean;
  content: string;
  revision: Omit<CliNativeConfigRevision, "digest"> & { digest: string };
}

export interface NativeConfigWriteResult {
  revision: CliNativeConfigRevision;
  backupId: string;
}

export interface NativeConfigBackup {
  backupId: string;
  createdAt: number;
  size: number;
  digest: string;
}

export function configDigest(provider: string, content: string): string {
  return crypto
    .createHash("sha256")
    .update(Buffer.from(DIGEST_DOMAIN, "utf8"))
    .update(provider)
    .update("\0")
    .update(content)
    .digest("hex");
}

function expandHome(expression: string): string {
  const trimmed = expression.trim();
  if (trimmed === "~" || trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return path.join(os.homedir(), trimmed.slice(1).replace(/^[\\/]/, ""));
  }
  if (!path.isAbsolute(trimmed)) {
    throw new CliNativeConfigError(409, "config_path_unverified", "CLI home must be absolute");
  }
  return trimmed;
}

function rejectSymlinkPath(root: string, target: string): void {
  if (!fs.existsSync(root)) return;
  const realRoot = fs.realpathSync(root);
  const rel = path.relative(realRoot, target);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new CliNativeConfigError(403, "config_path_unverified", "config path escapes CLI home");
  }
  let cursor = realRoot;
  for (const segment of rel.split(path.sep).filter(Boolean)) {
    cursor = path.join(cursor, segment);
    try {
      const stat = fs.lstatSync(cursor);
      if (stat.isSymbolicLink()) {
        throw new CliNativeConfigError(
          403,
          "config_symlink_escape",
          "symbolic links are not allowed in CLI config paths",
        );
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") break;
      throw new CliNativeConfigError(500, "config_io_failed", "could not inspect config path");
    }
  }
}

function localLocation(host: HostRow, location: CliNativeLocation): {
  root: string;
  target: string;
} {
  const configured = expandHome(location.homePath);
  let root: string;
  try {
    root = fs.existsSync(configured) ? fs.realpathSync(configured) : configured;
  } catch {
    throw new CliNativeConfigError(409, "config_path_unverified", "CLI home cannot be resolved");
  }
  if (fs.existsSync(root)) {
    const stat = fs.lstatSync(root);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new CliNativeConfigError(403, "config_symlink_escape", "CLI home must be a real directory");
    }
  }
  const target = path.join(root, location.fileName);
  rejectSymlinkPath(root, target);
  return { root, target };
}

function readLocalConfig(location: CliNativeLocation, host: HostRow): NativeConfigRead {
  const { target } = localLocation(host, location);
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return {
        exists: false,
        content: "",
        revision: { digest: configDigest(location.provider, ""), size: 0, mtimeMs: null },
      };
    }
    throw new CliNativeConfigError(500, "config_io_failed", "could not inspect native config");
  }
  if (stat.isSymbolicLink()) {
    throw new CliNativeConfigError(403, "config_symlink_escape", "config file is a symbolic link");
  }
  if (!stat.isFile()) {
    throw new CliNativeConfigError(409, "config_path_unverified", "config path is not a regular file");
  }
  if (stat.size > MAX_CONFIG_BYTES) {
    throw new CliNativeConfigError(413, "config_file_too_large", "native config exceeds 1 MiB");
  }
  let content: string;
  try {
    content = fs.readFileSync(target, "utf8");
  } catch {
    throw new CliNativeConfigError(500, "config_io_failed", "native config could not be read");
  }
  return {
    exists: true,
    content,
    revision: {
      digest: configDigest(location.provider, content),
      size: Buffer.byteLength(content, "utf8"),
      mtimeMs: Math.round(stat.mtimeMs),
    },
  };
}

function backupDirectory(root: string): string {
  return path.join(root, BACKUP_DIR);
}

function listLocalBackups(location: CliNativeLocation, host: HostRow): NativeConfigBackup[] {
  const { root } = localLocation(host, location);
  const directory = backupDirectory(root);
  if (!fs.existsSync(directory)) return [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(directory, { withFileTypes: true });
  } catch {
    return [];
  }
  const rows: NativeConfigBackup[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".bak")) continue;
    try {
      const file = path.join(directory, entry.name);
      const stat = fs.lstatSync(file);
      if (stat.isSymbolicLink() || stat.size > MAX_CONFIG_BYTES) continue;
      const content = fs.readFileSync(file, "utf8");
      rows.push({
        backupId: entry.name,
        createdAt: Math.round(stat.mtimeMs),
        size: stat.size,
        digest: configDigest(location.provider, content),
      });
    } catch {
      /* skip corrupt backup */
    }
  }
  return rows.sort((a, b) => b.createdAt - a.createdAt).slice(0, MAX_BACKUPS);
}

function pruneLocalBackups(directory: string, keep: number): void {
  try {
    const files = fs
      .readdirSync(directory, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith(".bak"))
      .map((entry) => {
        const file = path.join(directory, entry.name);
        return { file, at: fs.lstatSync(file).mtimeMs };
      })
      .sort((a, b) => b.at - a.at);
    for (const extra of files.slice(keep)) fs.unlinkSync(extra.file);
  } catch {
    /* retention is best-effort and never affects the applied config */
  }
}

function writeLocalConfig(
  location: CliNativeLocation,
  host: HostRow,
  content: string,
): NativeConfigWriteResult {
  const { root, target } = localLocation(host, location);
  if (!fs.existsSync(root)) {
    throw new CliNativeConfigError(
      409,
      "config_path_unverified",
      "CLI home was not observed on this Host",
    );
  }
  rejectSymlinkPath(root, target);
  const directory = backupDirectory(root);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const backupId = `${location.provider}-${Date.now()}-${crypto.randomBytes(5).toString("hex")}.bak`;
  const backupPath = path.join(directory, backupId);
  try {
    if (fs.existsSync(target)) {
      fs.copyFileSync(target, backupPath);
      fs.chmodSync(backupPath, 0o600);
    }
  } catch {
    throw new CliNativeConfigError(500, "config_backup_failed", "could not create config backup");
  }

  const temp = path.join(root, `.${location.fileName}.tmp-${process.pid}-${crypto.randomBytes(5).toString("hex")}`);
  try {
    const fd = fs.openSync(temp, "wx", 0o600);
    try {
      fs.writeFileSync(fd, content, "utf8");
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(temp, target);
    try {
      const dirFd = fs.openSync(root, "r");
      try {
        fs.fsyncSync(dirFd);
      } finally {
        fs.closeSync(dirFd);
      }
    } catch {
      /* directory fsync is not available on every platform */
    }
  } catch {
    try {
      if (fs.existsSync(temp)) fs.unlinkSync(temp);
    } catch {
      /* best effort */
    }
    throw new CliNativeConfigError(500, "config_write_failed", "atomic config write failed");
  }
  pruneLocalBackups(directory, MAX_BACKUPS);
  const read = readLocalConfig(location, host);
  return {
    revision: read.revision,
    backupId,
  };
}

function restoreLocalBackup(
  location: CliNativeLocation,
  host: HostRow,
  backupId: string,
): NativeConfigWriteResult {
  const { root } = localLocation(host, location);
  const safe = /^[a-z0-9][a-z0-9-_.]{0,120}\.bak$/i.test(backupId);
  if (!safe) {
    throw new CliNativeConfigError(400, "config_backup_invalid", "backup id is invalid");
  }
  const source = path.join(backupDirectory(root), backupId);
  let content: string;
  try {
    const stat = fs.lstatSync(source);
    if (stat.isSymbolicLink() || !stat.isFile() || stat.size > MAX_CONFIG_BYTES) {
      throw new CliNativeConfigError(409, "config_backup_invalid", "backup is not a regular config file");
    }
    content = fs.readFileSync(source, "utf8");
  } catch {
    throw new CliNativeConfigError(404, "config_backup_not_found", "backup was not found");
  }
  return writeLocalConfig(location, host, content);
}

const REMOTE_SCRIPT = String.raw`
import base64, datetime, hashlib, json, os, pathlib, re, sys, tempfile

MAX = 1024 * 1024
DOMAIN = b"ai-agent-workspace/cli-native-config/v1\0"
payload = json.loads(sys.stdin.read())
action = payload["action"]
provider = payload["provider"]
base_expr = payload["base"]
file_name = payload["file"]

def expand_base():
    raw = base_expr.strip()
    if raw == "~" or raw.startswith("~/") or raw.startswith("~\\"):
        return os.path.expanduser(raw)
    if not os.path.isabs(raw):
        raise ValueError("config_path_unverified")
    return raw

root = os.path.realpath(expand_base())
target = os.path.realpath(os.path.join(root, file_name))
if os.path.commonpath([root, target]) != root:
    raise ValueError("config_path_unverified")

def reject_symlinks():
    if os.path.islink(root):
        raise ValueError("config_symlink_escape")
    if not os.path.exists(root):
        return
    if not os.path.isdir(root):
        raise ValueError("config_path_unverified")
    rel = os.path.relpath(target, root)
    cursor = root
    for segment in rel.split(os.sep):
        if not segment or segment == ".":
            continue
        cursor = os.path.join(cursor, segment)
        if os.path.islink(cursor):
            raise ValueError("config_symlink_escape")

def digest(content):
    h = hashlib.sha256()
    h.update(DOMAIN)
    h.update(provider.encode())
    h.update(b"\0")
    h.update(content)
    return h.hexdigest()

def read_target():
    if not os.path.exists(target):
        return {"exists": False, "content": b"", "size": 0, "mtimeMs": None}
    if os.path.islink(target) or not os.path.isfile(target):
        raise ValueError("config_symlink_escape")
    size = os.path.getsize(target)
    if size > MAX:
        raise ValueError("config_file_too_large")
    with open(target, "rb") as fh:
        content = fh.read()
    return {"exists": True, "content": content, "size": size, "mtimeMs": int(os.path.getmtime(target) * 1000)}

def backup_dir():
    return os.path.join(root, ".aiaw-config-backups")

def create_backup(content):
    os.makedirs(backup_dir(), mode=0o700, exist_ok=True)
    name = provider + "-" + str(int(datetime.datetime.now().timestamp() * 1000)) + "-" + os.urandom(5).hex() + ".bak"
    path = os.path.join(backup_dir(), name)
    with open(path, "xb") as fh:
        fh.write(content)
    os.chmod(path, 0o600)
    prune_backups()
    return name

def prune_backups():
    try:
        rows = []
        for name in os.listdir(backup_dir()):
            if not name.endswith(".bak"):
                continue
            path = os.path.join(backup_dir(), name)
            if os.path.isfile(path) and not os.path.islink(path):
                rows.append((os.path.getmtime(path), path))
        rows.sort(reverse=True)
        for _, path in rows[5:]:
            os.unlink(path)
    except OSError:
        pass

def atomic_write(content):
    if not os.path.isdir(root):
        raise ValueError("config_path_unverified")
    reject_symlinks()
    fd, temp = tempfile.mkstemp(prefix="." + file_name + ".tmp-", dir=root)
    try:
        os.fchmod(fd, 0o600)
        with os.fdopen(fd, "wb") as fh:
            fh.write(content)
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(temp, target)
        try:
            dir_fd = os.open(root, os.O_RDONLY)
            try:
                os.fsync(dir_fd)
            finally:
                os.close(dir_fd)
        except OSError:
            pass
    except Exception:
        try:
            os.unlink(temp)
        except OSError:
            pass
        raise

def backup_rows():
    rows = []
    directory = backup_dir()
    if not os.path.isdir(directory):
        return rows
    for name in os.listdir(directory):
        if not name.endswith(".bak"):
            continue
        path = os.path.join(directory, name)
        try:
            if os.path.islink(path) or not os.path.isfile(path) or os.path.getsize(path) > MAX:
                continue
            with open(path, "rb") as fh:
                content = fh.read()
            rows.append({
                "backupId": name,
                "createdAt": int(os.path.getmtime(path) * 1000),
                "size": os.path.getsize(path),
                "digest": digest(content),
            })
        except OSError:
            continue
    rows.sort(key=lambda row: row["createdAt"], reverse=True)
    return rows[:5]

try:
    reject_symlinks()
    if action == "read":
        current = read_target()
        print(json.dumps({
            "exists": current["exists"],
            "content": base64.b64encode(current["content"]).decode("ascii"),
            "size": current["size"],
            "mtimeMs": current["mtimeMs"],
            "digest": digest(current["content"]),
            "backups": backup_rows(),
        }))
    elif action == "write":
        previous = read_target()
        backup = create_backup(previous["content"]) if previous["exists"] else ""
        content = base64.b64decode(payload["content"])
        if len(content) > MAX:
            raise ValueError("config_file_too_large")
        atomic_write(content)
        current = read_target()
        print(json.dumps({
            "backupId": backup,
            "size": current["size"],
            "mtimeMs": current["mtimeMs"],
            "digest": digest(current["content"]),
        }))
    elif action == "backups":
        print(json.dumps({"backups": backup_rows()}))
    elif action == "restore":
        backup_id = payload["backupId"]
        if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,120}\.bak", backup_id):
            raise ValueError("config_backup_invalid")
        source = os.path.join(backup_dir(), backup_id)
        if not os.path.isfile(source) or os.path.islink(source):
            raise ValueError("config_backup_not_found")
        with open(source, "rb") as fh:
            content = fh.read()
        if len(content) > MAX:
            raise ValueError("config_file_too_large")
        atomic_write(content)
        current = read_target()
        print(json.dumps({
            "backupId": backup_id,
            "size": current["size"],
            "mtimeMs": current["mtimeMs"],
            "digest": digest(current["content"]),
        }))
    else:
        raise ValueError("config_action_invalid")
except ValueError as error:
    print(json.dumps({"error": str(error)}))
    sys.exit(2)
except Exception:
    print(json.dumps({"error": "config_io_failed"}))
    sys.exit(3)
`;

function runRemoteInput(
  host: HostRow,
  input: string,
): Promise<{ ok: boolean; stdout: string; stderr: string; timedOut: boolean }> {
  ensureHostEnabled(host.config);
  if (host.config.kind !== "ssh") {
    return Promise.resolve({ ok: false, stdout: "", stderr: "unsupported host", timedOut: false });
  }
  const spec = {
    command: "ssh",
    args: [
      ...sshArgs(host.config, 10),
      wrapRemoteShellCommand(remoteCommand(host.config, ["python3", "-c", REMOTE_SCRIPT])),
    ],
  };
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    const child = spawn(spec.command, spec.args, {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    const finish = (code: number | null, error?: Error) => {
      if (settled) return;
      settled = true;
      resolve({
        ok: !error && !timedOut && code === 0,
        stdout,
        stderr: error ? error.message : stderr,
        timedOut,
      });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill("SIGTERM");
      } catch {
        /* bounded operation */
      }
      finish(null);
    }, 30_000);
    child.on("error", (error) => {
      clearTimeout(timer);
      finish(null, error);
    });
    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdout.length < MAX_CONFIG_BYTES * 2) stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < 64 * 1024) stderr += chunk.toString("utf8");
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      finish(code);
    });
    child.stdin?.end(input);
  });
}

async function remoteCall(
  host: HostRow,
  location: CliNativeLocation,
  payload: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const result = await runRemoteInput(
    host,
    JSON.stringify({
      ...payload,
      provider: location.provider,
      base: location.homePath,
      file: location.fileName,
    }),
  );
  if (!result.ok) {
    if (result.timedOut) {
      throw new CliNativeConfigError(504, "config_timeout", "native config operation timed out");
    }
    let parsed: { error?: string } | null = null;
    try {
      parsed = result.stdout.trim() ? JSON.parse(result.stdout) as { error?: string } : null;
    } catch {
      parsed = null;
    }
    const code = parsed?.error ?? "config_io_failed";
    throw new CliNativeConfigError(code.startsWith("config_") ? 409 : 502, code, "native config operation failed");
  }
  try {
    const parsed = JSON.parse(result.stdout) as Record<string, unknown>;
    if (parsed.error) {
      throw new CliNativeConfigError(409, String(parsed.error), "native config operation failed");
    }
    return parsed;
  } catch {
    throw new CliNativeConfigError(502, "config_io_failed", "Host returned an invalid config response");
  }
}

export async function readNativeConfig(
  host: HostRow,
  location: CliNativeLocation,
): Promise<NativeConfigRead & { backups: NativeConfigBackup[] }> {
  if (host.config.kind === "local") {
    const read = readLocalConfig(location, host);
    return { ...read, backups: listLocalBackups(location, host) };
  }
  const result = await remoteCall(host, location, { action: "read" });
  if (typeof result.content !== "string") {
    throw new CliNativeConfigError(502, "config_io_failed", "Host returned no config content");
  }
  return {
    exists: result.exists === true,
    content: Buffer.from(result.content, "base64").toString("utf8"),
    revision: {
      digest: String(result.digest ?? ""),
      size: Number(result.size ?? 0),
      mtimeMs: result.mtimeMs === null ? null : Number(result.mtimeMs),
    },
    backups: Array.isArray(result.backups) ? (result.backups as NativeConfigBackup[]) : [],
  };
}

export async function writeNativeConfig(
  host: HostRow,
  location: CliNativeLocation,
  content: string,
): Promise<NativeConfigWriteResult> {
  if (Buffer.byteLength(content, "utf8") > MAX_CONFIG_BYTES) {
    throw new CliNativeConfigError(413, "config_file_too_large", "native config exceeds 1 MiB");
  }
  if (host.config.kind === "local") return writeLocalConfig(location, host, content);
  const result = await remoteCall(host, location, {
    action: "write",
    content: Buffer.from(content, "utf8").toString("base64"),
  });
  return {
    backupId: String(result.backupId ?? ""),
    revision: {
      digest: String(result.digest ?? ""),
      size: Number(result.size ?? 0),
      mtimeMs: result.mtimeMs === null ? null : Number(result.mtimeMs),
    },
  };
}

export async function listNativeBackups(
  host: HostRow,
  location: CliNativeLocation,
): Promise<NativeConfigBackup[]> {
  if (host.config.kind === "local") return listLocalBackups(location, host);
  const result = await remoteCall(host, location, { action: "backups" });
  return Array.isArray(result.backups) ? (result.backups as NativeConfigBackup[]) : [];
}

export async function restoreNativeBackup(
  host: HostRow,
  location: CliNativeLocation,
  backupId: string,
): Promise<NativeConfigWriteResult> {
  if (host.config.kind === "local") return restoreLocalBackup(location, host, backupId);
  const result = await remoteCall(host, location, { action: "restore", backupId });
  return {
    backupId: backupId,
    revision: {
      digest: String(result.digest ?? ""),
      size: Number(result.size ?? 0),
      mtimeMs: result.mtimeMs === null ? null : Number(result.mtimeMs),
    },
  };
}
