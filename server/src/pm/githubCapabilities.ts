import { execFile } from "node:child_process";
import type { GitHubCapabilityReport } from "./types.js";

export interface GhCommandResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export type GhCommandRunner = (
  args: readonly string[],
  options?: { cwd?: string; timeoutMs?: number },
) => Promise<GhCommandResult>;

const TOKEN_PATTERNS: readonly RegExp[] = [
  /\bgh[pousr]_[A-Za-z0-9_]{8,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{8,}\b/g,
  /\bBearer\s+[A-Za-z0-9._-]{8,}/gi,
  /\btoken\s+[A-Za-z0-9._-]{12,}/gi,
];

export function redactGitHubOutput(text: string): string {
  let clean = text;
  for (const pattern of TOKEN_PATTERNS) {
    clean = clean.replace(pattern, "[REDACTED_TOKEN]");
  }
  return clean;
}

export const defaultGhRunner: GhCommandRunner = (args, options = {}) =>
  new Promise((resolve) => {
    execFile(
      "gh",
      [...args],
      {
        shell: false,
        windowsHide: true,
        cwd: options.cwd,
        timeout: options.timeoutMs ?? 15_000,
        maxBuffer: 4 * 1024 * 1024,
      },
      (error, stdout, stderr) => {
        const out = typeof stdout === "string" ? stdout : "";
        const errText = typeof stderr === "string" ? stderr : "";
        if (!error) {
          resolve({ stdout: out, stderr: errText, exitCode: 0 });
          return;
        }
        const code =
          typeof (error as { code?: unknown }).code === "number"
            ? ((error as { code: number }).code ?? 1)
            : 1;
        resolve({
          stdout: out,
          stderr: errText || error.message || "gh command failed",
          exitCode: code,
        });
      },
    );
  });

export function parseGhVersion(stdout: string): string | null {
  const match = /\bgh\s+version\s+([0-9]+\.[0-9]+\.[0-9]+)/i.exec(stdout);
  if (match?.[1]) return match[1];
  const bare = /\b([0-9]+\.[0-9]+\.[0-9]+)\b/.exec(stdout);
  return bare?.[1] ?? null;
}

export function supportsNativeSubIssues(version: string | null): boolean {
  if (!version) return false;
  const parts = version.split(".").map((n) => Number.parseInt(n, 10));
  const major = parts[0] ?? 0;
  const minor = parts[1] ?? 0;
  if (major > 2) return true;
  if (major < 2) return false;
  return minor >= 94;
}

export function parseGhAuthStatus(output: string): {
  authenticated: boolean;
  login: string | null;
  scopes: string[];
} {
  const clean = redactGitHubOutput(output);
  const authenticated =
    /Logged in to\s+[^\s]+\s+account\s+/i.test(clean) ||
    (/Logged in to/i.test(clean) && !/not logged into/i.test(clean));
  const loginMatch =
    /Logged in to\s+[^\s]+\s+account\s+([A-Za-z0-9-]+)(?:\s|\(|$)/i.exec(clean);
  const login = loginMatch?.[1] ?? null;

  const scopes: string[] = [];
  const scopeLineMatch = /Token scopes:\s*(.+)/i.exec(clean);
  if (scopeLineMatch?.[1]) {
    for (const token of scopeLineMatch[1].split(",")) {
      const normalized = token.trim().replace(/^['"]+|['"]+$/g, "");
      if (normalized && !scopes.includes(normalized)) {
        scopes.push(normalized);
      }
    }
  }

  return { authenticated, login, scopes };
}

export async function probeGitHubCapabilities(
  runner: GhCommandRunner = defaultGhRunner,
): Promise<GitHubCapabilityReport> {
  const verRes = await runner(["--version"], { timeoutMs: 8_000 });
  if (verRes.exitCode !== 0 && !verRes.stdout.trim()) {
    return {
      available: false,
      version: null,
      supportsSubIssues: false,
      authenticated: false,
      login: null,
      scopes: [],
      missingScopes: ["repo", "project"],
      remediationCommand: "gh auth login",
      warning: redactGitHubOutput(verRes.stderr || "gh CLI not found in PATH"),
    };
  }

  const version = parseGhVersion(`${verRes.stdout}\n${verRes.stderr}`);
  const subIssuesSupported = supportsNativeSubIssues(version);

  const authRes = await runner(["auth", "status"], { timeoutMs: 8_000 });
  const parsedAuth = parseGhAuthStatus(`${authRes.stdout}\n${authRes.stderr}`);
  const requiredScopes = ["repo", "project"];
  const missingScopes = !parsedAuth.authenticated
    ? [...requiredScopes]
    : parsedAuth.scopes.length > 0
      ? requiredScopes.filter((scope) => !parsedAuth.scopes.includes(scope))
      : [];

  let remediationCommand: string | null = null;
  let warning: string | null = null;
  if (!parsedAuth.authenticated) {
    remediationCommand = "gh auth login";
    warning = redactGitHubOutput(
      authRes.stderr.trim() || "GitHub CLI is not authenticated.",
    );
  } else if (missingScopes.length > 0) {
    remediationCommand = `gh auth refresh -h github.com -s ${missingScopes.join(",")}`;
    warning = `Missing GitHub token scope(s): ${missingScopes.join(", ")}`;
  }

  return {
    available: true,
    version,
    supportsSubIssues: subIssuesSupported,
    authenticated: parsedAuth.authenticated,
    login: parsedAuth.login,
    scopes: parsedAuth.scopes,
    missingScopes,
    remediationCommand,
    warning,
  };
}
