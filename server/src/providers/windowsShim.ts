import fs from "node:fs";
import path from "node:path";

export interface WindowsSpawnSpec {
  command: string;
  args: string[];
  shell: boolean;
  windowsHide: boolean;
}

export interface WindowsShimResolutionOptions {
  platform?: NodeJS.Platform;
  arch?: string;
  envPath?: string;
  nodeExecPath?: string;
}

const SHIM_EXT_RE = /\.(cmd|bat|ps1)$/i;
const EXE_EXT_RE = /\.(exe|com)$/i;
const NODE_SCRIPT_RE = /\.(c?m?js)$/i;

function isRegularFile(candidate: string): boolean {
  try {
    return fs.statSync(candidate).isFile();
  } catch {
    return false;
  }
}

function findDirectExecutableOnPath(binary: string, envPath: string | undefined): string | null {
  const trimmed = binary.trim().replace(/^"+|"+$/g, "");
  if (!trimmed) return null;
  if (path.isAbsolute(trimmed) || trimmed.includes("\\") || trimmed.includes("/")) {
    if (isRegularFile(trimmed)) return trimmed;
    if (!path.extname(trimmed)) {
      for (const ext of [".exe", ".com", ".cmd", ".bat", ".ps1"]) {
        if (isRegularFile(`${trimmed}${ext}`)) return `${trimmed}${ext}`;
      }
    }
    return null;
  }
  const dirs = (envPath ?? "").split(";").map((d) => d.trim().replace(/^"+|"+$/g, "")).filter(Boolean);
  for (const dir of dirs) {
    for (const ext of [".exe", ".com", ".cmd", ".bat", ".ps1", ""]) {
      const candidate = path.join(dir, ext ? `${trimmed}${ext}` : trimmed);
      if (isRegularFile(candidate)) return candidate;
    }
  }
  return null;
}

function resolveCodexNativeBinaryFromJs(scriptPath: string, arch: string): string | null {
  if (!scriptPath.replace(/\\/g, "/").toLowerCase().endsWith("/@openai/codex/bin/codex.js")) return null;
  const pkgRoot = path.resolve(path.dirname(scriptPath), "..");
  const triple = arch === "arm64" ? "aarch64-pc-windows-msvc" : "x86_64-pc-windows-msvc";
  const archPkg = arch === "arm64" ? "codex-win32-arm64" : "codex-win32-x64";
  for (const base of [path.join(pkgRoot, "node_modules", "@openai", archPkg), path.resolve(pkgRoot, "..", archPkg), pkgRoot]) {
    for (const leaf of ["codex", "bin"]) {
      const candidate = path.join(base, "vendor", triple, leaf, "codex.exe");
      if (isRegularFile(candidate)) return candidate;
    }
  }
  return null;
}

function unwrapWindowsShim(
  shimPath: string,
  arch: string,
  nodeExecPath: string,
): { command: string; prefixArgs: string[]; isNativeExe: boolean } | null {
  let content = "";
  try {
    content = fs.readFileSync(shimPath, "utf8").slice(0, 16_384);
  } catch {
    return null;
  }
  const shimDir = path.dirname(shimPath);
  for (const token of content.match(/(?:"[^"\r\n]+"|'[^'\r\n]+')/g) ?? []) {
    const raw = token
      .trim()
      .replace(/^["']|["']$/g, "")
      .replace(/%(?:~)?dp0%?\\?/gi, `${shimDir}${path.sep}`)
      .replace(/\$basedir[\\/]?/gi, `${shimDir}${path.sep}`);
    const candidate = path.normalize(raw.replace(/[\\/]+/g, path.sep));
    if (EXE_EXT_RE.test(candidate) && isRegularFile(candidate)) {
      const base = path.basename(candidate).toLowerCase();
      if (!["node.exe", "cmd.exe", "powershell.exe", "pwsh.exe"].includes(base)) {
        return { command: candidate, prefixArgs: [], isNativeExe: true };
      }
    }
    if (NODE_SCRIPT_RE.test(candidate) && isRegularFile(candidate)) {
      const nativeCodex = resolveCodexNativeBinaryFromJs(candidate, arch);
      return nativeCodex
        ? { command: nativeCodex, prefixArgs: [], isNativeExe: true }
        : { command: nodeExecPath, prefixArgs: [candidate], isNativeExe: false };
    }
  }
  return null;
}

/** Resolves a Windows `.cmd`/`.bat`/`.ps1` wrapper or CLI name to its native `.exe` if present. */
export function resolveWindowsNativeExecutable(
  binary: string,
  options: WindowsShimResolutionOptions = {},
): string | null {
  if ((options.platform ?? process.platform) !== "win32") return null;
  const arch = options.arch ?? process.arch;
  const nodeExec = options.nodeExecPath ?? process.execPath;
  const found = findDirectExecutableOnPath(binary, options.envPath ?? process.env.PATH);
  if (!found) return null;
  if (EXE_EXT_RE.test(found)) return found;

  const probes = SHIM_EXT_RE.test(found) ? [found] : !path.extname(found) ? [found, `${found}.cmd`, `${found}.ps1`, `${found}.bat`] : [];
  for (const target of probes) {
    if (!isRegularFile(target)) continue;
    const unwrapped = unwrapWindowsShim(target, arch, nodeExec);
    if (unwrapped?.isNativeExe) return unwrapped.command;
  }
  return null;
}

/** Prepares a `child_process.spawn` spec avoiding Windows console windows (`shell: false, windowsHide: true`). */
export function prepareWindowsSpawn(
  binary: string,
  args: readonly string[],
  options: WindowsShimResolutionOptions = {},
): WindowsSpawnSpec {
  if ((options.platform ?? process.platform) !== "win32") {
    return { command: binary, args: [...args], shell: false, windowsHide: true };
  }
  const arch = options.arch ?? process.arch;
  const nodeExec = options.nodeExecPath ?? process.execPath;
  const candidate = findDirectExecutableOnPath(binary, options.envPath ?? process.env.PATH) ?? binary;
  if (EXE_EXT_RE.test(candidate)) {
    return { command: candidate, args: [...args], shell: false, windowsHide: true };
  }
  const probes = SHIM_EXT_RE.test(candidate)
    ? [candidate]
    : !path.extname(candidate)
      ? [candidate, `${candidate}.cmd`, `${candidate}.ps1`, `${candidate}.bat`]
      : [];
  for (const target of probes) {
    if (!isRegularFile(target)) continue;
    const unwrapped = unwrapWindowsShim(target, arch, nodeExec);
    if (unwrapped) {
      return { command: unwrapped.command, args: [...unwrapped.prefixArgs, ...args], shell: false, windowsHide: true };
    }
  }
  return { command: candidate, args: [...args], shell: /\.(cmd|bat)$/i.test(candidate), windowsHide: true };
}
