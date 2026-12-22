import { chmodSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";

const protectedPaths = new Set<string>();

export function protectTestFile(filePath: string): void {
  if (process.platform !== "win32") {
    chmodSync(filePath, 0o600);
    return;
  }
  if (protectedPaths.has(filePath)) return;
  const script =
    "$ErrorActionPreference='Stop';" +
    "$user=[Security.Principal.WindowsIdentity]::GetCurrent().Name;" +
    "& icacls.exe $env:SOVREL_TEST_FILE /inheritance:r " +
    "/grant:r \"${user}:(M)\" /grant:r 'SYSTEM:(F)' " +
    "/grant:r 'BUILTIN\\Administrators:(F)' | Out-Null";
  execFileSync(
    "pwsh",
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script],
    {
      env: { ...process.env, SOVREL_TEST_FILE: filePath },
      encoding: "utf8",
      timeout: 15_000,
      windowsHide: true,
    },
  );
  protectedPaths.add(filePath);
}

export function writeProtectedTestFile(filePath: string, data: string | Buffer): void {
  writeFileSync(filePath, data);
  protectTestFile(filePath);
}
