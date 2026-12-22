import { execFileSync } from "node:child_process";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
} from "node:fs";

export interface ControlSecretFileMetadata {
  readonly platform: NodeJS.Platform;
  readonly isSymbolicLink: boolean;
  readonly isFile: boolean;
  readonly size: number;
  readonly mode: number;
  readonly uid: number;
  readonly expectedUid: number | null;
}

export function validateControlSecretFileMetadata(input: ControlSecretFileMetadata): boolean {
  if (
    input.isSymbolicLink ||
    !input.isFile ||
    input.size < 32 ||
    input.size > 4_097
  ) {
    return false;
  }
  if (input.platform === "win32") return true;
  return (
    input.expectedUid !== null &&
    input.uid === input.expectedUid &&
    (input.mode & 0o777) === 0o600
  );
}

export function validateWindowsControlSecretAclSddl(
  sddl: string,
  currentUserSid: string,
): boolean {
  if (!/^S-1-[0-9-]+$/u.test(currentUserSid)) return false;
  const ownerMatch = /^O:(S-1-[0-9-]+|[A-Z]{2})/u.exec(sddl);
  if (!ownerMatch) return false;
  const allowedSids = new Set([currentUserSid, "S-1-5-18", "S-1-5-32-544"]);
  if (!allowedSids.has(normalizeWindowsSid(ownerMatch[1]!, currentUserSid))) return false;
  const dacl = /D:([^()]*)((?:\([^()]*\))*)/u.exec(sddl);
  if (!dacl || !dacl[1]!.includes("P")) return false;
  const aces = [...dacl[2]!.matchAll(/\(([^()]*)\)/gu)];
  if (aces.length === 0) return false;
  let grantsCurrentUser = false;
  for (const aceMatch of aces) {
    const fields = aceMatch[1]!.split(";");
    if (fields.length !== 6 || (fields[0] !== "A" && fields[0] !== "OA")) return false;
    const trustee = normalizeWindowsSid(fields[5]!, currentUserSid);
    if (!allowedSids.has(trustee)) return false;
    if (trustee === currentUserSid) grantsCurrentUser = true;
  }
  return grantsCurrentUser;
}

function normalizeWindowsSid(value: string, currentUserSid: string): string {
  if (value === "SY") return "S-1-5-18";
  if (value === "BA") return "S-1-5-32-544";
  if (value === "LA" && currentUserSid.endsWith("-500")) return currentUserSid;
  return value;
}

export function loadGatewayControlSecret(filePath: string): Buffer {
  try {
    if (lstatSync(filePath).isSymbolicLink()) throw new Error("secret file is a symlink");
    const noFollow =
      (constants as unknown as { readonly O_NOFOLLOW?: number }).O_NOFOLLOW ?? 0;
    const fd = openSync(filePath, constants.O_RDONLY | noFollow);
    try {
      const info = fstatSync(fd);
      if (
        !validateControlSecretFileMetadata({
          platform: process.platform,
          isSymbolicLink: false,
          isFile: info.isFile(),
          size: info.size,
          mode: info.mode,
          uid: info.uid,
          expectedUid: process.getuid?.() ?? null,
        })
      ) {
        throw new Error("secret file metadata is unsafe");
      }
      if (process.platform === "win32" && !windowsSecretAclIsProtected(filePath)) {
        throw new Error("Windows secret file ACL is not protected");
      }
      const raw = new TextDecoder("utf-8", { fatal: true })
        .decode(readFileSync(fd))
        .replace(/[\r\n]+$/u, "");
      if (/[\u0000-\u001f\u007f]/u.test(raw)) throw new Error("invalid bytes");
      const secret = Buffer.from(raw, "utf8");
      if (secret.byteLength < 32 || secret.byteLength > 4_096) {
        throw new Error("invalid size");
      }
      return secret;
    } finally {
      closeSync(fd);
    }
  } catch {
    throw new Error("invalid secret");
  }
}

export function windowsSecretAclIsProtected(filePath: string): boolean {
  try {
    const script =
      "$ErrorActionPreference='Stop';" +
      "$acl=Get-Acl -LiteralPath $env:SOVREL_CONTROL_SECRET_PATH;" +
      "$sid=[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value;" +
      "[Console]::Out.Write((@{sddl=$acl.Sddl;userSid=$sid}|ConvertTo-Json -Compress))";
    const output = execFileSync(
      "pwsh",
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script],
      {
        env: { ...process.env, SOVREL_CONTROL_SECRET_PATH: filePath },
        encoding: "utf8",
        timeout: 15_000,
        windowsHide: true,
      },
    );
    const parsed = JSON.parse(output) as { readonly sddl?: unknown; readonly userSid?: unknown };
    return (
      typeof parsed.sddl === "string" &&
      typeof parsed.userSid === "string" &&
      validateWindowsControlSecretAclSddl(parsed.sddl, parsed.userSid)
    );
  } catch {
    return false;
  }
}
