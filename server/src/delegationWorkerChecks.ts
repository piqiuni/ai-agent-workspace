import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  getDelegation,
  getHost,
  getWorkspace,
  type HostConfig,
  type HostRow,
} from "./db.js";
import { env } from "./env.js";
import { isTerminalRuntimeState } from "./delegationRuntime.js";
import {
  getCodexWorkerRun,
  markCodexWorkerCheck,
} from "./delegationWorkerStore.js";
import {
  remoteWorktreeOverlapsRepo,
  remoteWorkerWorktreePath,
  type WorkerWorktreeRuntime,
} from "./delegationWorktree.js";
import {
  sameHostPath,
  verifyScopedHostRealPath,
  type HostPathRealPathRuntime,
} from "./hostPathRealPath.js";
import {
  verifiedWorkspaceScope,
  type VerifiedWorkspaceScope,
} from "./hostPathScope.js";
import { runRemoteAsync, type RemoteAsyncResult } from "./rpc/host-connection.js";

const WORKER_EXECUTION_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const WORKER_BRANCH_PREFIX = "aiaw/worker-";
const REMOTE_GIT_TIMEOUT_MS = 20_000;
const LOCAL_GIT_TIMEOUT_MS = 20_000;
const TYPE_CHECK_TIMEOUT_MS = 180_000;
const REMOTE_DEPENDENCY_PROBE_TIMEOUT_MS = 15_000;
export const WORKER_CHECK_OUTPUT_MAX_BYTES = 16 * 1024;

export const WORKER_CHECK_NAMES = ["typecheck", "unit"] as const;
export type WorkerCheckName = (typeof WORKER_CHECK_NAMES)[number];
export type WorkerCheckStatus =
  | "passed"
  | "failed"
  | "timed_out"
  | "dependencies_missing"
  | "unsupported"
  | "error";

export type WorkerCheckDependencySource = "worktree" | "source";

export interface CodexWorkerCheckReceipt {
  check: WorkerCheckName;
  status: WorkerCheckStatus;
  command: string;
  transport: "local" | "ssh";
  dependencySource: WorkerCheckDependencySource | null;
  timeoutMs: number;
  exitCode: number | null;
  durationMs: number;
  executedAt: number;
  stdout: string;
  stderr: string;
  truncated: boolean;
  summary: string;
}

const REMOTE_DEPENDENCY_PROBE_SCRIPT = `# aiaw-worker-dependency-probe
for candidate in "$@"; do
  if [ -f "$candidate" ]; then
    printf '%s\n' "$candidate"
    exit 0
  fi
done
exit 4
`;

/**
 * Fixed remote wrapper. Positional paths are passed as separate argv entries
 * and quoted by the SSH transport; no browser-provided environment is used.
 */
const REMOTE_TYPE_CHECK_SCRIPT = `# aiaw-worker-typecheck
set -eu
dependency_bin=$1
dependency_node_path=$2
worktree=$3
export PATH="$dependency_bin:$PATH"
export NODE_PATH="$dependency_node_path"
exec npm --prefix "$worktree" run typecheck
`;

export type CodexWorkerChecks = Partial<
  Record<WorkerCheckName, CodexWorkerCheckReceipt>
>;

export interface WorkerCheckRegistryEntry {
  check: WorkerCheckName;
  timeoutMs: number;
  supported: boolean;
  unsupportedReason?: string;
}

/**
 * Browser requests may only select a name from this fixed server-side registry.
 * `unit` intentionally has no command: there is no bounded, targeted unit-test
 * selector in this slice, and the full suite is far beyond a merge-gate budget.
 */
export const WORKER_CHECK_REGISTRY: Record<
  WorkerCheckName,
  WorkerCheckRegistryEntry
> = {
  typecheck: {
    check: "typecheck",
    timeoutMs: TYPE_CHECK_TIMEOUT_MS,
    supported: true,
  },
  unit: {
    check: "unit",
    timeoutMs: 0,
    supported: false,
    unsupportedReason:
      "No bounded targeted unit-test command is registered; the full suite is not used as a Worker check.",
  },
};

export interface LocalWorkerCheckOptions {
  cwd: string;
  timeoutMs: number;
  env: NodeJS.ProcessEnv;
}

export interface WorkerCheckRuntime
  extends WorkerWorktreeRuntime,
    HostPathRealPathRuntime {
  /** Test seam for deterministic local command fixtures. */
  runLocalCommand?: (
    command: string[],
    options: LocalWorkerCheckOptions,
  ) => Promise<RemoteAsyncResult>;
}

export class DelegationWorkerCheckError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "DelegationWorkerCheckError";
  }
}

function fail(status: number, code: string, message: string): never {
  throw new DelegationWorkerCheckError(status, code, message);
}

function isWithin(parent: string, child: string): boolean {
  const relative = path.relative(path.resolve(parent), path.resolve(child));
  return (
    relative.length > 0 &&
    !relative.startsWith(`..${path.sep}`) &&
    relative !== ".." &&
    !path.isAbsolute(relative)
  );
}

function isPosixWithin(parent: string, child: string): boolean {
  const relative = path.posix.relative(
    path.posix.resolve(parent),
    path.posix.resolve(child),
  );
  return (
    relative.length > 0 &&
    !relative.startsWith("../") &&
    relative !== ".." &&
    !path.posix.isAbsolute(relative)
  );
}

function sameLocalPath(left: string, right: string): boolean {
  const normalize = (value: string) => {
    const resolved = path.resolve(value);
    return process.platform === "win32" ? resolved.toLowerCase() : resolved;
  };
  return normalize(left) === normalize(right);
}

function localWorktreeRoot(): string {
  return path.resolve(env.dataDir, "delegation-worktrees");
}

function localWorktreePath(executionId: string): string {
  const root = localWorktreeRoot();
  const target = path.resolve(root, `worker-${executionId}`);
  if (!isWithin(root, target)) {
    fail(
      409,
      "worktree_path_conflict",
      "worker worktree path escapes the delegated worktree root",
    );
  }
  return target;
}

function npmCliPath(): string | null {
  const candidates = [
    process.env.npm_execpath,
    path.join(path.dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js"),
    path.join(
      path.dirname(process.execPath),
      "lib",
      "node_modules",
      "npm",
      "bin",
      "npm-cli.js",
    ),
  ];
  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate)) return candidate;
  }
  return null;
}

function typecheckCommand(hostKind: "local" | "ssh", worktreePath: string): string[] {
  if (hostKind === "ssh") {
    return ["npm", "--prefix", worktreePath, "run", "typecheck"];
  }
  if (process.platform === "win32") {
    const cli = npmCliPath();
    if (cli) return [process.execPath, cli, "run", "typecheck"];
  }
  return ["npm", "run", "typecheck"];
}

function checkCommandDisplay(hostKind: "local" | "ssh"): string {
  return hostKind === "ssh"
    ? "PATH=<dependency-node_modules-bin>:$PATH npm --prefix <worker-worktree> run typecheck"
    : "npm run typecheck";
}

function boundedOutput(value: string): { text: string; truncated: boolean } {
  const bytes = Buffer.from(String(value ?? ""), "utf8");
  if (bytes.length <= WORKER_CHECK_OUTPUT_MAX_BYTES) {
    return { text: bytes.toString("utf8"), truncated: false };
  }
  let text = bytes.subarray(0, WORKER_CHECK_OUTPUT_MAX_BYTES).toString("utf8");
  while (Buffer.byteLength(text, "utf8") > WORKER_CHECK_OUTPUT_MAX_BYTES) {
    text = text.slice(0, -1);
  }
  return { text, truncated: true };
}

function boundedSummary(value: string, fallback: string): string {
  const lines = String(value ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const selected = lines.at(-1) ?? fallback;
  return selected.slice(0, 500);
}

function localCommandEnvironment(): NodeJS.ProcessEnv {
  const allowed = [
    "PATH",
    "Path",
    "SystemRoot",
    "SYSTEMROOT",
    "WINDIR",
    "ComSpec",
    "PATHEXT",
    "TEMP",
    "TMP",
    "TMPDIR",
    "HOME",
    "USERPROFILE",
    "APPDATA",
    "LOCALAPPDATA",
    "NUMBER_OF_PROCESSORS",
    "PROCESSOR_ARCHITECTURE",
  ];
  const result: NodeJS.ProcessEnv = { CI: "1", NO_COLOR: "1" };
  for (const key of allowed) {
    if (process.env[key] !== undefined) result[key] = process.env[key];
  }
  return result;
}

interface WorkerCheckDependencySelection {
  source: WorkerCheckDependencySource;
  binDir: string;
  nodeModulesRoot: string;
}

function tscCandidates(nodeModulesRoot: string): string[] {
  return [
    path.join(nodeModulesRoot, ".bin", "tsc"),
    path.join(nodeModulesRoot, ".bin", "tsc.cmd"),
    path.join(nodeModulesRoot, ".bin", "tsc.exe"),
    path.join(nodeModulesRoot, "typescript", "bin", "tsc"),
  ];
}

function existingLocalTsc(nodeModulesRoot: string): string | null {
  for (const candidate of tscCandidates(nodeModulesRoot)) {
    try {
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      /* try the next deterministic dependency location */
    }
  }
  return null;
}

function dependencySelection(
  source: WorkerCheckDependencySource,
  tscPath: string,
  nodeModulesRoot: string,
): WorkerCheckDependencySelection {
  return {
    source,
    binDir: path.dirname(tscPath),
    nodeModulesRoot,
  };
}

function selectLocalTypecheckDependencies(
  worktreePath: string,
  repoRoot: string,
): WorkerCheckDependencySelection | null {
  const worktreeModules = path.join(worktreePath, "node_modules");
  const worktreeTsc = existingLocalTsc(worktreeModules);
  if (worktreeTsc) {
    return dependencySelection("worktree", worktreeTsc, worktreeModules);
  }
  const sourceModules = path.join(repoRoot, "node_modules");
  const sourceTsc = existingLocalTsc(sourceModules);
  return sourceTsc
    ? dependencySelection("source", sourceTsc, sourceModules)
    : null;
}

/**
 * NODE_PATH is set alongside PATH so package scripts that load helper modules
 * from the verified checkout can resolve them without copying dependencies into
 * the worktree. TypeScript's own compiler still receives cwd = worktree.
 */
function localTypecheckEnvironment(
  dependencies: WorkerCheckDependencySelection,
): NodeJS.ProcessEnv {
  const environment = localCommandEnvironment();
  const existingPath = environment.PATH ?? environment.Path ?? "";
  const prefixed = existingPath
    ? `${dependencies.binDir}${path.delimiter}${existingPath}`
    : dependencies.binDir;
  environment.PATH = prefixed;
  if (process.platform === "win32") environment.Path = prefixed;
  environment.NODE_PATH = dependencies.nodeModulesRoot;
  return environment;
}

function remoteTscCandidates(nodeModulesRoot: string): string[] {
  return [
    path.posix.join(nodeModulesRoot, ".bin", "tsc"),
    path.posix.join(nodeModulesRoot, ".bin", "tsc.cmd"),
    path.posix.join(nodeModulesRoot, ".bin", "tsc.exe"),
    path.posix.join(nodeModulesRoot, "typescript", "bin", "tsc"),
  ];
}

async function probeRemoteTsc(input: {
  host: HostRow;
  runtime: WorkerCheckRuntime;
  candidates: string[];
}): Promise<string | null> {
  const result = await (input.runtime.runRemoteAsync ?? runRemoteAsync)(
    input.host.config,
    [
      "sh",
      "-c",
      REMOTE_DEPENDENCY_PROBE_SCRIPT,
      "sh",
      ...input.candidates,
    ],
    REMOTE_DEPENDENCY_PROBE_TIMEOUT_MS,
    10,
  );
  if (result.ok) {
    const selected = String(result.stdout ?? "").trim();
    if (!selected) {
      fail(
        502,
        "dependency_probe_failed",
        "remote dependency probe returned no path",
      );
    }
    return selected;
  }
  if (result.code === 4) return null;
  fail(
    502,
    "dependency_probe_failed",
    String(
      result.timedOut
        ? "remote dependency probe timed out"
        : result.stderr || "remote dependency probe failed",
    ).slice(0, 500),
  );
}

async function selectRemoteTypecheckDependencies(input: {
  host: HostRow;
  runtime: WorkerCheckRuntime;
  worktreePath: string;
  repoRoot: string;
}): Promise<WorkerCheckDependencySelection | null> {
  const worktreeModules = path.posix.join(input.worktreePath, "node_modules");
  const worktreeTsc = await probeRemoteTsc({
    host: input.host,
    runtime: input.runtime,
    candidates: remoteTscCandidates(worktreeModules),
  });
  if (worktreeTsc) {
    return dependencySelection("worktree", worktreeTsc, worktreeModules);
  }
  const sourceModules = path.posix.join(input.repoRoot, "node_modules");
  const sourceTsc = await probeRemoteTsc({
    host: input.host,
    runtime: input.runtime,
    candidates: remoteTscCandidates(sourceModules),
  });
  return sourceTsc
    ? dependencySelection("source", sourceTsc, sourceModules)
    : null;
}

/**
 * Local checks run without a shell and with a small server-owned environment.
 * Browser input cannot supply a command, working directory, or environment.
 */
async function runLocalCheckCommand(
  command: string[],
  options: LocalWorkerCheckOptions,
): Promise<RemoteAsyncResult> {
  const executable = command[0];
  if (!executable) {
    return {
      ok: false,
      stdout: "",
      stderr: "empty worker check command",
      code: null,
      timedOut: false,
    };
  }
  return new Promise<RemoteAsyncResult>((resolve) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    let child: ReturnType<typeof spawn> | null = null;

    const finish = (code: number | null, error?: Error): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve({
        ok: !error && !timedOut && code === 0,
        stdout,
        stderr: error ? error.message : stderr,
        code,
        timedOut,
      });
    };

    let spawned: ReturnType<typeof spawn>;
    try {
      spawned = spawn(executable, command.slice(1), {
        cwd: options.cwd,
        env: options.env,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
      child = spawned;
    } catch (error) {
      resolve({
        ok: false,
        stdout: "",
        stderr: (error as Error).message,
        code: null,
        timedOut: false,
      });
      return;
    }

    timer = setTimeout(() => {
      timedOut = true;
      try {
        child?.kill("SIGTERM");
      } catch {
        /* best-effort bounded check */
      }
      finish(null);
      setTimeout(() => {
        try {
          child?.kill("SIGKILL");
        } catch {
          /* the check was already abandoned */
        }
      }, 1_000);
    }, options.timeoutMs);

    const captureLimit = WORKER_CHECK_OUTPUT_MAX_BYTES * 4;
    spawned.stdout?.on("data", (chunk: Buffer) => {
      if (stdout.length < captureLimit) stdout += chunk.toString("utf8");
    });
    spawned.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < captureLimit) stderr += chunk.toString("utf8");
    });
    spawned.once("error", (error) => finish(null, error));
    spawned.once("close", (code) => finish(code));
  });
}

function localGit(cwd: string, args: string[]): string {
  const result = spawnSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    timeout: LOCAL_GIT_TIMEOUT_MS,
    windowsHide: true,
  });
  if (result.error || result.status !== 0) {
    const message = String(
      result.stderr ?? result.error?.message ?? "local repository check failed",
    ).trim();
    fail(
      502,
      "git_failed",
      `git ${args[0] ?? "command"} failed: ${message.slice(0, 500)}`,
    );
  }
  return String(result.stdout ?? "").trim();
}

function assertWorkerBranch(branch: string, workspaceBranch: string | null): void {
  if (
    branch.length > 256 ||
    !branch.startsWith(WORKER_BRANCH_PREFIX) ||
    /[\s\u0000-\u001f]/u.test(branch)
  ) {
    fail(
      409,
      "worktree_branch_unverified",
      "worker worktree branch is not owned by this adapter",
    );
  }
  if (workspaceBranch && branch === workspaceBranch) {
    fail(
      409,
      "worktree_branch_unverified",
      "worker branch collides with the source checkout branch",
    );
  }
}

function verifyLocalWorktree(input: {
  executionId: string;
  repoRoot: string;
  branch: string;
}): string {
  const worktreePath = localWorktreePath(input.executionId);
  if (
    isWithin(input.repoRoot, worktreePath) ||
    isWithin(worktreePath, input.repoRoot)
  ) {
    fail(
      409,
      "worktree_path_conflict",
      "worker worktree path overlaps the source checkout",
    );
  }
  if (!fs.existsSync(worktreePath)) {
    fail(409, "worktree_not_found", "worker worktree does not exist");
  }

  let realRoot: string;
  let realTarget: string;
  try {
    realRoot = fs.realpathSync(localWorktreeRoot());
    realTarget = fs.realpathSync(worktreePath);
  } catch {
    fail(409, "worktree_path_unverified", "worker worktree path cannot be resolved");
  }
  if (!isWithin(realRoot, realTarget)) {
    fail(
      409,
      "worktree_path_conflict",
      "worker worktree resolves outside the delegated worktree root",
    );
  }
  let realRepoRoot: string;
  try {
    realRepoRoot = fs.realpathSync(input.repoRoot);
  } catch {
    fail(409, "path_unverified", "source repository root cannot be resolved");
  }
  if (isWithin(realRepoRoot, realTarget) || isWithin(realTarget, realRepoRoot)) {
    fail(
      409,
      "worktree_path_conflict",
      "worker worktree resolves onto the source checkout",
    );
  }

  const topLevel = localGit(realTarget, ["rev-parse", "--show-toplevel"]);
  if (!sameLocalPath(topLevel, realTarget)) {
    fail(
      409,
      "worktree_path_conflict",
      "worker worktree is not the verified Git repository root",
    );
  }
  const branch = localGit(realTarget, ["rev-parse", "--abbrev-ref", "HEAD"]);
  if (branch !== input.branch) {
    fail(
      409,
      "worktree_branch_unverified",
      "worker worktree branch no longer matches the recorded branch",
    );
  }
  return realTarget;
}

async function remoteGit(
  config: HostConfig,
  cwd: string,
  args: string[],
  runtime: WorkerCheckRuntime,
): Promise<RemoteAsyncResult> {
  const run = runtime.runRemoteAsync ?? runRemoteAsync;
  return run(config, ["git", "-C", cwd, ...args], REMOTE_GIT_TIMEOUT_MS, 10);
}

async function verifyRemoteWorktree(input: {
  host: HostRow;
  repoRoot: string;
  scope: VerifiedWorkspaceScope;
  executionId: string;
  branch: string;
  runtime: WorkerCheckRuntime;
}): Promise<string> {
  const worktreePath = remoteWorkerWorktreePath({
    executionId: input.executionId,
    homePath: input.scope.semantics.homePath,
  });
  const worktreeRoot = path.posix.dirname(worktreePath);
  if (!isPosixWithin(worktreeRoot, worktreePath)) {
    fail(
      409,
      "worktree_path_conflict",
      "worker worktree path escapes the delegated worktree root",
    );
  }
  if (remoteWorktreeOverlapsRepo(input.repoRoot, worktreePath)) {
    fail(
      409,
      "worktree_path_conflict",
      "worker worktree path overlaps the source checkout",
    );
  }

  const topLevel = await remoteGit(
    input.host.config,
    worktreePath,
    ["rev-parse", "--show-toplevel"],
    input.runtime,
  );
  if (!topLevel.ok) {
    fail(
      409,
      "worktree_not_found",
      String(topLevel.stderr || "worker worktree does not exist").slice(0, 500),
    );
  }
  const topLevelPath = String(topLevel.stdout ?? "").trim();
  if (
    !topLevelPath ||
    path.posix.resolve(topLevelPath) !== path.posix.resolve(worktreePath)
  ) {
    fail(
      409,
      "worktree_path_conflict",
      "worker worktree is not the verified remote Git repository root",
    );
  }

  const branch = await remoteGit(
    input.host.config,
    worktreePath,
    ["rev-parse", "--abbrev-ref", "HEAD"],
    input.runtime,
  );
  if (!branch.ok || String(branch.stdout ?? "").trim() !== input.branch) {
    fail(
      409,
      "worktree_branch_unverified",
      "worker worktree branch no longer matches the recorded branch",
    );
  }
  return worktreePath;
}

async function hasRemoteTypecheckScript(input: {
  host: HostRow;
  worktreePath: string;
  runtime: WorkerCheckRuntime;
}): Promise<boolean> {
  const result = await remoteGit(
    input.host.config,
    input.worktreePath,
    ["ls-files", "--error-unmatch", "--", "package.json"],
    input.runtime,
  );
  return result.ok && String(result.stdout ?? "").trim().length > 0;
}

function receiptFor(
  check: WorkerCheckName,
  command: string,
  transport: "local" | "ssh",
  dependencySource: WorkerCheckDependencySource,
  timeoutMs: number,
  startedAt: number,
  result: RemoteAsyncResult,
): CodexWorkerCheckReceipt {
  const stdout = boundedOutput(result.stdout);
  const stderr = boundedOutput(result.stderr);
  const status: WorkerCheckStatus = result.timedOut
    ? "timed_out"
    : result.ok
      ? "passed"
      : result.code == null
        ? "error"
        : "failed";
  const diagnostic = result.timedOut
    ? `Check timed out after ${timeoutMs} ms.`
    : status === "passed"
      ? "Check passed."
      : boundedSummary(
          String(result.stderr ?? "").trim() ||
            String(result.stdout ?? ""),
          `Check failed with exit code ${result.code ?? "unknown"}.`,
        );
  return {
    check,
    status,
    command,
    transport,
    dependencySource,
    timeoutMs,
    exitCode: result.code,
    durationMs: Math.max(0, Date.now() - startedAt),
    executedAt: Date.now(),
    stdout: stdout.text,
    stderr: stderr.text,
    truncated: stdout.truncated || stderr.truncated,
    summary: diagnostic.slice(0, 500),
  };
}

function unsupportedReceipt(
  check: WorkerCheckName,
  transport: "local" | "ssh",
  startedAt: number,
  reason: string,
): CodexWorkerCheckReceipt {
  return {
    check,
    status: "unsupported",
    command: "",
    transport,
    dependencySource: null,
    timeoutMs: 0,
    exitCode: null,
    durationMs: Math.max(0, Date.now() - startedAt),
    executedAt: Date.now(),
    stdout: "",
    stderr: "",
    truncated: false,
    summary: reason.slice(0, 500),
  };
}

function dependenciesMissingReceipt(
  check: WorkerCheckName,
  command: string,
  transport: "local" | "ssh",
  timeoutMs: number,
  startedAt: number,
): CodexWorkerCheckReceipt {
  return {
    check,
    status: "dependencies_missing",
    command,
    transport,
    dependencySource: null,
    timeoutMs,
    exitCode: null,
    durationMs: Math.max(0, Date.now() - startedAt),
    executedAt: Date.now(),
    stdout: "",
    stderr: "",
    truncated: false,
    summary:
      "No node_modules/typescript/bin/tsc or node_modules/.bin/tsc exists in the worktree or verified source checkout.",
  };
}

function persistReceipt(
  userId: string,
  executionId: string,
  receipt: CodexWorkerCheckReceipt,
): void {
  const updated = markCodexWorkerCheck(userId, executionId, receipt);
  if (!updated) {
    fail(
      409,
      "check_receipt_failed",
      "worker check completed but its receipt could not be persisted",
    );
  }
}

/**
 * Run one fixed, bounded check in the recorded Worker worktree. The browser
 * supplies only the registry name; the execution id derives every path.
 */
export async function runCodexWorkerCheck(
  userId: string,
  delegationId: string,
  executionId: string,
  checkName: string,
  runtime: WorkerCheckRuntime = {},
): Promise<CodexWorkerCheckReceipt> {
  const check = String(checkName ?? "").trim() as WorkerCheckName;
  if (!(WORKER_CHECK_NAMES as readonly string[]).includes(check)) {
    fail(
      400,
      "validation_failed",
      `check must be one of: ${WORKER_CHECK_NAMES.join(", ")}`,
    );
  }
  if (!WORKER_EXECUTION_ID.test(executionId)) {
    fail(
      409,
      "worktree_path_invalid",
      "worker execution id is not usable as a worktree path",
    );
  }

  const startedAt = Date.now();
  const run = getCodexWorkerRun(userId, executionId);
  if (!run || run.delegationId !== delegationId) {
    fail(404, "not_found", "worker run not found");
  }
  if (!isTerminalRuntimeState(run.state)) {
    fail(409, "worker_not_terminal", "only a terminal worker can run checks");
  }
  if (run.worktreeCleanup) {
    fail(409, "already_cleaned", "worker worktree was already cleaned");
  }

  const worker = (run.result as unknown as { worker?: unknown } | null)?.worker;
  const worktree =
    worker && typeof worker === "object"
      ? (worker as Record<string, unknown>).worktree as
          Record<string, unknown> | undefined
      : undefined;
  const branch =
    worktree && typeof worktree.branch === "string"
      ? worktree.branch.trim()
      : "";
  if (!branch) {
    fail(409, "worktree_not_found", "this worker has no recorded worktree");
  }

  const delegation = getDelegation(userId, delegationId);
  if (!delegation) fail(404, "not_found", "delegation plan not found");
  if (
    run.hostId !== delegation.targetHostId ||
    run.workspaceId !== delegation.targetWorkspaceId
  ) {
    fail(
      409,
      "worker_target_changed",
      "worker run target no longer matches its delegation",
    );
  }
  const host = getHost(userId, delegation.targetHostId);
  if (!host) fail(409, "host_missing", "target Host is missing");
  if (host.config.kind !== "local" && host.config.kind !== "ssh") {
    fail(
      409,
      "platform_unsupported",
      "Worker checks support local and SSH Hosts only",
    );
  }
  const workspace = getWorkspace(userId, delegation.targetWorkspaceId);
  if (!workspace || workspace.hostId !== host.id) {
    fail(409, "workspace_identity_changed", "target Workspace is missing or moved");
  }
  assertWorkerBranch(branch, workspace.branch ?? null);

  const scope = verifiedWorkspaceScope(userId, host, workspace.id);
  if (!scope.root) fail(409, "path_unverified", "target Workspace has no verified root");
  try {
    if (!sameHostPath(scope.root, delegation.targetWorkspaceRoot, scope.semantics)) {
      fail(
        409,
        "workspace_root_changed",
        "Workspace root no longer matches the delegation's verified root",
      );
    }
  } catch {
    fail(409, "path_unverified", "Workspace root cannot be compared with the delegation root");
  }

  const repoRoot = await verifyScopedHostRealPath(
    host.config,
    scope,
    scope.root,
    runtime,
  );
  const worktreePath =
    host.config.kind === "ssh"
      ? await verifyRemoteWorktree({
          host,
          repoRoot,
          scope,
          executionId,
          branch,
          runtime,
        })
      : verifyLocalWorktree({ executionId, repoRoot, branch });

  const registry = WORKER_CHECK_REGISTRY[check];
  if (!registry.supported) {
    const receipt = unsupportedReceipt(
      check,
      host.config.kind === "ssh" ? "ssh" : "local",
      startedAt,
      registry.unsupportedReason ?? "This Worker check is not supported.",
    );
    persistReceipt(userId, executionId, receipt);
    return receipt;
  }

  if (check === "typecheck") {
    const localPackage = path.join(worktreePath, "package.json");
    const hasPackage =
      host.config.kind === "ssh"
        ? await hasRemoteTypecheckScript({
            host,
            worktreePath,
            runtime,
          })
        : fs.existsSync(localPackage) && fs.statSync(localPackage).isFile();
    if (!hasPackage) {
      const receipt = unsupportedReceipt(
        check,
        host.config.kind === "ssh" ? "ssh" : "local",
        startedAt,
        "The worktree has no package.json, so npm run typecheck is not available.",
      );
      persistReceipt(userId, executionId, receipt);
      return receipt;
    }

    const timeoutMs = Math.min(registry.timeoutMs, TYPE_CHECK_TIMEOUT_MS);
    const transport = host.config.kind === "ssh" ? "ssh" : "local";
    const dependencies =
      host.config.kind === "ssh"
        ? await selectRemoteTypecheckDependencies({
            host,
            runtime,
            worktreePath,
            repoRoot,
          })
        : selectLocalTypecheckDependencies(worktreePath, repoRoot);
    if (!dependencies) {
      const receipt = dependenciesMissingReceipt(
        check,
        checkCommandDisplay(transport),
        transport,
        timeoutMs,
        startedAt,
      );
      persistReceipt(userId, executionId, receipt);
      return receipt;
    }

    const command =
      host.config.kind === "ssh"
        ? [
            "sh",
            "-c",
            REMOTE_TYPE_CHECK_SCRIPT,
            "sh",
            dependencies.binDir,
            dependencies.nodeModulesRoot,
            worktreePath,
          ]
        : typecheckCommand("local", worktreePath);
    const result =
      host.config.kind === "ssh"
        ? await (runtime.runRemoteAsync ?? runRemoteAsync)(
            host.config,
            command,
            timeoutMs,
            10,
          )
        : await (runtime.runLocalCommand ?? runLocalCheckCommand)(command, {
            cwd: worktreePath,
            timeoutMs,
            env: localTypecheckEnvironment(dependencies),
          });
    const receipt = receiptFor(
      check,
      checkCommandDisplay(transport),
      transport,
      dependencies.source,
      timeoutMs,
      startedAt,
      result,
    );
    persistReceipt(userId, executionId, receipt);
    return receipt;
  }

  const receipt = unsupportedReceipt(
    check,
    host.config.kind === "ssh" ? "ssh" : "local",
    startedAt,
    "This Worker check is not implemented.",
  );
  persistReceipt(userId, executionId, receipt);
  return receipt;
}
