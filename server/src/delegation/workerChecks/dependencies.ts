import fs from "node:fs";
import path from "node:path";
import type { HostRow } from "../../db.js";
import { runRemoteAsync } from "../../rpc/host-connection.js";
import {
  REMOTE_DEPENDENCY_PROBE_TIMEOUT_MS,
  fail,
  type WorkerCheckDependencySelection,
  type WorkerCheckDependencySource,
  type WorkerCheckRuntime,
} from "./types.js";

const REMOTE_DEPENDENCY_PROBE_SCRIPT = `# aiaw-worker-dependency-probe
for candidate in "$@"; do
  if [ -f "$candidate" ]; then
    printf '%s\n' "$candidate"
    exit 0
  fi
done
exit 4
`;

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

export function selectLocalTypecheckDependencies(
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
export function localTypecheckEnvironment(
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

export async function selectRemoteTypecheckDependencies(input: {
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
