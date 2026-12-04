import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { RemoteAsyncResult } from "../../rpc/host-connection.js";
import {
  WORKER_CHECK_OUTPUT_MAX_BYTES,
  type LocalWorkerCheckOptions,
} from "./types.js";

/**
 * Fixed remote wrapper. Positional paths are passed as separate argv entries
 * and quoted by the SSH transport; no browser-provided environment is used.
 */
export const REMOTE_TYPE_CHECK_SCRIPT = `# aiaw-worker-typecheck
set -eu
dependency_bin=$1
dependency_node_path=$2
worktree=$3
export PATH="$dependency_bin:$PATH"
export NODE_PATH="$dependency_node_path"
exec npm --prefix "$worktree" run typecheck
`;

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

export function typecheckCommand(hostKind: "local" | "ssh", worktreePath: string): string[] {
  if (hostKind === "ssh") {
    return ["npm", "--prefix", worktreePath, "run", "typecheck"];
  }
  if (process.platform === "win32") {
    const cli = npmCliPath();
    if (cli) return [process.execPath, cli, "run", "typecheck"];
  }
  return ["npm", "run", "typecheck"];
}

/**
 * Local checks run without a shell and with a small server-owned environment.
 * Browser input cannot supply a command, working directory, or environment.
 */
export async function runLocalCheckCommand(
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
