import { execFileSync } from "node:child_process";

const WINDOWS_ACL_SCRIPT = [
  "$ErrorActionPreference='Stop'",
  "$path=$env:SOVREL_PROTECTED_FILE_PATH",
  "$drive=[System.IO.Path]::GetPathRoot($path)",
  String.raw`if ($drive -notmatch '^[A-Za-z]:\\$') { throw 'unsupported volume root' }`,
  String.raw`$disk=Get-CimInstance Win32_LogicalDisk -Filter ("DeviceID='" + $drive.TrimEnd('\') + "'")`,
  "if ($null -eq $disk) { throw 'volume lookup failed' }",
  "$serial=[Convert]::ToUInt32([string]$disk.VolumeSerialNumber,16)",
  "$stream=[System.IO.File]::Open($path,[System.IO.FileMode]::Open,[System.IO.FileAccess]::Read,[System.IO.FileShare]::Read)",
  "try {",
  "$acl=[System.IO.FileSystemAclExtensions]::GetAccessControl($stream)",
  "$sections=[System.Security.AccessControl.AccessControlSections]::Owner -bor [System.Security.AccessControl.AccessControlSections]::Group -bor [System.Security.AccessControl.AccessControlSections]::Access",
  "$sddl=$acl.GetSecurityDescriptorSddlForm($sections)",
  "$sid=[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value",
  "$idText=(& fsutil.exe file queryfileid $path) -join ' '",
  "if ($LASTEXITCODE -ne 0) { throw 'file id lookup failed' }",
  String.raw`$match=[regex]::Match($idText,'0x([0-9A-Fa-f]+)')`,
  "if (-not $match.Success) { throw 'file id parse failed' }",
  "$fileId=[System.Numerics.BigInteger]::Parse($match.Groups[1].Value,[System.Globalization.NumberStyles]::HexNumber).ToString()",
  "[Console]::Out.Write((@{sddl=$sddl;userSid=$sid;volumeSerialNumber=[string]$serial;fileId=$fileId}|ConvertTo-Json -Compress))",
  "} finally { $stream.Dispose() }",
].join("; ");

export interface WindowsFileAclEvidence {
  readonly sddl: string;
  readonly userSid: string;
  readonly volumeSerialNumber: string;
  readonly fileId: string;
}

export interface WindowsFileIdentity {
  readonly dev: bigint;
  readonly ino: bigint;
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

export function readWindowsFileAcl(filePath: string): WindowsFileAclEvidence | null {
  try {
    const output = execFileSync(
      "pwsh",
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", WINDOWS_ACL_SCRIPT],
      {
        env: { ...process.env, SOVREL_PROTECTED_FILE_PATH: filePath },
        encoding: "utf8",
        timeout: 15_000,
        windowsHide: true,
      },
    );
    const parsed = JSON.parse(output) as Partial<Record<keyof WindowsFileAclEvidence, unknown>>;
    if (
      typeof parsed.sddl !== "string" ||
      typeof parsed.userSid !== "string" ||
      typeof parsed.volumeSerialNumber !== "string" ||
      typeof parsed.fileId !== "string" ||
      !/^[0-9]+$/u.test(parsed.volumeSerialNumber) ||
      !/^[0-9]+$/u.test(parsed.fileId)
    ) {
      return null;
    }
    return parsed as WindowsFileAclEvidence;
  } catch {
    return null;
  }
}

export function windowsFileAclMatchesIdentity(
  evidence: WindowsFileAclEvidence,
  identity: WindowsFileIdentity,
): boolean {
  try {
    return (
      BigInt(evidence.volumeSerialNumber) === identity.dev &&
      BigInt(evidence.fileId) === identity.ino
    );
  } catch {
    return false;
  }
}

export function windowsFileAclIsProtectedForHandle(
  filePath: string,
  identity: WindowsFileIdentity,
): boolean {
  const evidence = readWindowsFileAcl(filePath);
  return (
    evidence !== null &&
    windowsFileAclMatchesIdentity(evidence, identity) &&
    validateWindowsControlSecretAclSddl(evidence.sddl, evidence.userSid)
  );
}
