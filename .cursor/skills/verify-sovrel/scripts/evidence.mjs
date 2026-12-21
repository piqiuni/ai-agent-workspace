import { promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const defaultRepoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");

export function sanitizeText(value, state) {
  let result = String(value);
  const replacements = [
    [state?.adminUser, "$VERIFY_USER"],
    [state?.adminPassword, "$VERIFY_PASSWORD"],
    [state?.sessionCookie, "$VERIFY_SESSION"],
    [state?.instanceToken, "$VERIFY_INSTANCE"],
    [state?.launchId, "$VERIFY_LAUNCH_ID"],
    [state?.workspaceRoot, "$VERIFY_WORKSPACE"],
    [state?.dataDir, "$VERIFY_DATA"],
    [state?.homeDir, "$VERIFY_HOME"],
    [state?.repoRoot ?? defaultRepoRoot, "$REPO"],
    [os.homedir(), "%USERPROFILE%"],
  ];
  for (const [raw, alias] of replacements) {
    if (!raw) continue;
    const jsonVariant = JSON.stringify(raw).slice(1, -1);
    for (const variant of new Set([
      raw,
      raw.replaceAll("\\", "/"),
      jsonVariant,
      jsonVariant.replaceAll("\\\\", "/"),
    ])) {
      result = result.replaceAll(variant, alias);
    }
  }
  return result
    .replace(/[A-Za-z]:\\{2,}Users\\{2,}[^\s"',;}]+/gi, "%USERPROFILE%")
    .replace(/[A-Za-z]:\/Users\/[^\s"',;}]+/gi, "%USERPROFILE%")
    .replace(/\/(?:home|Users)\/[^\s"',;}]+/g, "%USERPROFILE%")
    .replace(/((?:ch_session|ch_csrf)=)[^;\s"',}]+/gi, "$1[redacted]")
    .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?-----END [^-]*PRIVATE KEY-----/g, "[redacted private key]");
}

export async function sanitizedWrite(filePath, value, state, mode) {
  const text = sanitizeText(
    typeof value === "string" ? value : JSON.stringify(value, null, 2),
    state,
  );
  await fsp.mkdir(path.dirname(filePath), { recursive: true });
  await fsp.writeFile(filePath, text.endsWith("\n") ? text : `${text}\n`, { mode });
}
