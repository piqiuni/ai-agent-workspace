import type { ProviderId, ProviderLoginStatus, ProviderProbeAvailability, ProviderProbeErrorKind } from "./contracts.js";
import type { HostConfig } from "./db.js";
import type { RemoteAsyncResult } from "./rpc/host-remote-exec.js";
import {
  encodePowerShellJsonArg,
  runWindowsPowerShellRemote,
  stripUtf8Bom,
  type WindowsSshRunner,
} from "./rpc/windowsSsh.js";
import { classifySshFailure, sshFailureMessage } from "./sshFailure.js";
import {
  classifyAgyLoginStatusResult,
  classifyJsonAuthStatus,
  classifyLoginStatus,
  classifyWhoamiStatus,
} from "./providerProbeAuth.js";

export interface WindowsProviderProbeOutcome {
  availability: ProviderProbeAvailability;
  version: string | null;
  loginStatus: ProviderLoginStatus | null;
  error: string | null;
  errorKind: ProviderProbeErrorKind | null;
}

export function buildWindowsProviderProbeScript(provider: ProviderId, binary: string): string {
  const payload = encodePowerShellJsonArg({ provider, binary });
  return [
    "$ErrorActionPreference = 'Stop'",
    "$ProgressPreference = 'SilentlyContinue'",
    "[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)",
    `$cfg = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${payload}')) | ConvertFrom-Json`,
    "$bin = [string]$cfg.binary",
    "$provider = [string]$cfg.provider",
    "$resolved = $null",
    "if ($bin -match '^[A-Za-z]:[\\\\/]' -or $bin -match '^\\\\\\\\[^\\\\]+\\\\[^\\\\]+') {",
    "  if (Test-Path -LiteralPath $bin -PathType Leaf) { $resolved = (Get-Item -LiteralPath $bin -Force).FullName }",
    "} else {",
    "  $cmd = Get-Command -Name $bin -CommandType Application,ExternalScript -ErrorAction SilentlyContinue | Select-Object -First 1",
    "  if ($cmd -and $cmd.Source -and (Test-Path -LiteralPath $cmd.Source -PathType Leaf)) { $resolved = $cmd.Source }",
    "  if (-not $resolved) {",
    "    $prevWhereEap = $ErrorActionPreference",
    "    $ErrorActionPreference = 'Continue'",
    "    $whereLines = @()",
    "    try { $whereLines = @(where.exe $bin 2>$null) } catch { $whereLines = @() }",
    "    $ErrorActionPreference = $prevWhereEap",
    "    $global:LASTEXITCODE = 0",
    "    foreach ($wl in $whereLines) { $c = ([string]$wl).Trim(); if ($c -and (Test-Path -LiteralPath $c -PathType Leaf)) { $resolved = $c; break } }",
    "  }",
    "  if (-not $resolved) {",
    "    $cands = @()",
    "    if ($env:APPDATA) { $cands += (Join-Path $env:APPDATA \"npm\\$bin.cmd\"); $cands += (Join-Path $env:APPDATA \"npm\\$bin.exe\") }",
    "    if ($env:USERPROFILE) {",
    "      $cands += (Join-Path $env:USERPROFILE \".local\\bin\\$bin.exe\")",
    "      $cands += (Join-Path $env:USERPROFILE \".cargo\\bin\\$bin.exe\")",
    "      $cands += (Join-Path $env:USERPROFILE \".bun\\bin\\$bin.exe\")",
    "    }",
    "    if ($env:LOCALAPPDATA) {",
    "      if ($bin -eq 'agy') { $cands += (Join-Path $env:LOCALAPPDATA 'agy\\bin\\agy.exe') }",
    "      if ($bin -eq 'codex') {",
    "        $codexRoot = Join-Path $env:LOCALAPPDATA 'OpenAI\\Codex\\bin'",
    "        if (Test-Path -LiteralPath $codexRoot -PathType Container) {",
    "          $found = Get-ChildItem -LiteralPath $codexRoot -Filter 'codex.exe' -File -Recurse -Depth 2 -ErrorAction SilentlyContinue | Select-Object -First 1",
    "          if ($found) { $cands += $found.FullName }",
    "        }",
    "      }",
    "    }",
    "    foreach ($c in $cands) { if ($c -and (Test-Path -LiteralPath $c -PathType Leaf)) { $resolved = $c; break } }",
    "  }",
    "}",
    "if (-not $resolved) {",
    "  @{ found = $false; exitCode = 127; versionText = ''; loginStatusExit = $null; loginStatusText = ''; authExit = $null; authText = ''; whoamiExit = $null; whoamiText = '' } | ConvertTo-Json -Compress",
    "  exit 0",
    "}",
    "$prevEap = $ErrorActionPreference",
    "$ErrorActionPreference = 'Continue'",
    "$verOut = (& $resolved --version 2>&1 | Out-String)",
    "$verExit = if ($null -ne $LASTEXITCODE) { [int]$LASTEXITCODE } else { 0 }",
    "$loginStatusExit = $null; $loginStatusText = ''; $authExit = $null; $authText = ''; $whoamiExit = $null; $whoamiText = ''; $authMarkerFound = $false",
    "if ($verExit -eq 0) {",
    "  if ($provider -eq 'codex') {",
    "    $authText = (& $resolved login status 2>&1 | Out-String)",
    "    $authExit = if ($null -ne $LASTEXITCODE) { [int]$LASTEXITCODE } else { 0 }",
    "  } elseif ($provider -eq 'claude-code') {",
    "    $authText = (& $resolved auth status --json 2>&1 | Out-String)",
    "    $authExit = if ($null -ne $LASTEXITCODE) { [int]$LASTEXITCODE } else { 0 }",
    "  } elseif ($provider -eq 'agy') {",
    "    $loginStatusText = (& $resolved login --status 2>&1 | Out-String)",
    "    $loginStatusExit = if ($null -ne $LASTEXITCODE) { [int]$LASTEXITCODE } else { 0 }",
    "    if ($loginStatusExit -ne 0 -and $loginStatusExit -ne 1) {",
    "      $global:LASTEXITCODE = 0",
    "      $authText = (& $resolved auth status 2>&1 | Out-String)",
    "      $authExit = if ($null -ne $LASTEXITCODE) { [int]$LASTEXITCODE } else { 0 }",
    "      $global:LASTEXITCODE = 0",
    "      $whoamiText = (& $resolved whoami 2>&1 | Out-String)",
    "      $whoamiExit = if ($null -ne $LASTEXITCODE) { [int]$LASTEXITCODE } else { 0 }",
    "    }",
    "    if ($env:GEMINI_API_KEY -or $env:GOOGLE_API_KEY -or $env:AGY_API_KEY) {",
    "      $authMarkerFound = $true",
    "    } else {",
    "      $mCands = @()",
    "      if ($env:USERPROFILE) {",
    "        $mCands += (Join-Path $env:USERPROFILE '.gemini\\oauth_creds.json')",
    "        $mCands += (Join-Path $env:USERPROFILE '.gemini\\google_accounts.json')",
    "        $mCands += (Join-Path $env:USERPROFILE '.gemini\\antigravity-cli\\antigravity_state.pbtxt')",
    "        $mCands += (Join-Path $env:USERPROFILE '.gemini\\antigravity-cli\\antigravity-oauth-token')",
    "        $mCands += (Join-Path $env:USERPROFILE '.gemini\\antigravity-cli\\jetski-standalone-oauth-token')",
    "        $mCands += (Join-Path $env:USERPROFILE '.gemini\\antigravity-cli\\jetski_state.pbtxt')",
    "        $mCands += (Join-Path $env:USERPROFILE '.gemini\\antigravity\\antigravity_state.pbtxt')",
    "        $mCands += (Join-Path $env:USERPROFILE '.gemini\\antigravity\\antigravity-oauth-token')",
    "        $mCands += (Join-Path $env:USERPROFILE '.gemini\\antigravity\\jetski-standalone-oauth-token')",
    "        $mCands += (Join-Path $env:USERPROFILE '.antigravity_tools\\accounts.json')",
    "        $mCands += (Join-Path $env:USERPROFILE '.antigravity_tools\\agy-key.env')",
    "        $mCands += (Join-Path $env:USERPROFILE '.agy\\auth.json')",
    "        $mCands += (Join-Path $env:USERPROFILE '.agy\\credentials.json')",
    "      }",
    "      if ($env:LOCALAPPDATA) {",
    "        $mCands += (Join-Path $env:LOCALAPPDATA 'agy\\auth.json')",
    "        $mCands += (Join-Path $env:LOCALAPPDATA 'agy\\credentials.json')",
    "        $mCands += (Join-Path $env:LOCALAPPDATA 'agy\\state.json')",
    "      }",
    "      foreach ($mc in $mCands) { if ($mc -and (Test-Path -LiteralPath $mc -PathType Leaf) -and ((Get-Item -LiteralPath $mc -Force).Length -gt 2)) { $authMarkerFound = $true; break } }",
    "      if (-not $authMarkerFound -and ($env:XDG_CONFIG_HOME -or $env:USERPROFILE)) {",
    "        $xdgRoot = if ($env:XDG_CONFIG_HOME) { $env:XDG_CONFIG_HOME } else { Join-Path $env:USERPROFILE '.config' }",
    "        if (Test-Path -LiteralPath $xdgRoot -PathType Container) {",
    "          $xdgMatch = Get-ChildItem -LiteralPath $xdgRoot -Filter 'antigravity*' -ErrorAction SilentlyContinue | ForEach-Object { if ($_.PSIsContainer) { Get-ChildItem -LiteralPath $_.FullName -File -ErrorAction SilentlyContinue } else { $_ } } | Where-Object { $_.Length -gt 2 } | Select-Object -First 1",
    "          if ($xdgMatch) { $authMarkerFound = $true }",
    "        }",
    "      }",
    "    }",
    "  }",
    "}",
    "$ErrorActionPreference = $prevEap",
    "@{ found = $true; exitCode = $verExit; versionText = $verOut.Trim(); loginStatusExit = $loginStatusExit; loginStatusText = $loginStatusText.Trim(); authExit = $authExit; authText = $authText.Trim(); whoamiExit = $whoamiExit; whoamiText = $whoamiText.Trim(); authMarkerFound = $authMarkerFound } | ConvertTo-Json -Compress",
  ].join("\n");
}

function semverOf(text: string): string | null {
  const match = /(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?)/.exec(text);
  return match?.[1] ?? null;
}

function toSyntheticResult(exitCode: number | null, text: string): RemoteAsyncResult {
  return {
    ok: exitCode === 0,
    stdout: text,
    stderr: "",
    code: exitCode,
    timedOut: false,
  };
}

function classifyLogin(
  provider: ProviderId,
  loginStatusExit: number | null,
  loginStatusText: string,
  authExit: number | null,
  authText: string,
  whoamiExit: number | null,
  whoamiText: string,
  authMarkerFound = false,
): ProviderLoginStatus {
  if (provider === "agy" && loginStatusExit !== null) {
    const fromLoginStatus = classifyAgyLoginStatusResult(
      toSyntheticResult(loginStatusExit, loginStatusText),
    );
    if (fromLoginStatus !== "unknown") return fromLoginStatus;
  }
  const fromJson = classifyJsonAuthStatus(authText);
  if (fromJson) return fromJson;
  const fromAuth = classifyLoginStatus(toSyntheticResult(authExit, authText));
  if (fromAuth !== "unknown") return fromAuth;
  if (provider === "agy") {
    const fromWhoami = classifyWhoamiStatus(toSyntheticResult(whoamiExit, whoamiText));
    if (fromWhoami !== "unknown") return fromWhoami;
    if (authMarkerFound) return "authenticated";
  }
  return "unknown";
}

export function parseWindowsProviderProbeResult(
  provider: ProviderId,
  result: RemoteAsyncResult,
): WindowsProviderProbeOutcome {
  if (result.timedOut) {
    return { availability: "unknown", version: null, loginStatus: null, error: "provider probe timed out", errorKind: "timeout" };
  }
  const sshFailure = classifySshFailure(result.stderr);
  if (sshFailure) {
    return { availability: "unknown", version: null, loginStatus: null, error: sshFailureMessage(sshFailure), errorKind: sshFailure };
  }
  if (!result.ok && result.code === 255) {
    return { availability: "unknown", version: null, loginStatus: null, error: "SSH host unreachable", errorKind: "unreachable" };
  }
  if (!result.ok) {
    return { availability: "unknown", version: null, loginStatus: null, error: "provider CLI probe failed", errorKind: "failed" };
  }
  let payload: {
    found?: boolean;
    exitCode?: number;
    versionText?: string;
    loginStatusExit?: number | null;
    loginStatusText?: string;
    authExit?: number | null;
    authText?: string;
    whoamiExit?: number | null;
    whoamiText?: string;
    authMarkerFound?: boolean;
  };
  try {
    const lines = stripUtf8Bom(result.stdout).split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    payload = JSON.parse(lines.at(-1) ?? "{}") as typeof payload;
  } catch {
    return { availability: "unknown", version: null, loginStatus: null, error: "provider CLI probe failed", errorKind: "failed" };
  }
  if (payload.found === false) {
    return { availability: "missing", version: null, loginStatus: null, error: "provider CLI was not found on the host", errorKind: "cli-missing" };
  }
  if (payload.found !== true || payload.exitCode !== 0) {
    return { availability: "unknown", version: null, loginStatus: null, error: "provider CLI probe failed", errorKind: "failed" };
  }
  return {
    availability: "available",
    version: semverOf(String(payload.versionText ?? "")),
    loginStatus: classifyLogin(
      provider,
      typeof payload.loginStatusExit === "number" ? payload.loginStatusExit : null,
      String(payload.loginStatusText ?? ""),
      typeof payload.authExit === "number" ? payload.authExit : null,
      String(payload.authText ?? ""),
      typeof payload.whoamiExit === "number" ? payload.whoamiExit : null,
      String(payload.whoamiText ?? ""),
      payload.authMarkerFound === true,
    ),
    error: null,
    errorKind: null,
  };
}

export async function runWindowsSshProviderProbe(
  config: HostConfig,
  provider: ProviderId,
  binary: string,
  timeoutMs: number,
  signal?: AbortSignal,
  runner?: WindowsSshRunner,
): Promise<WindowsProviderProbeOutcome> {
  const result = await runWindowsPowerShellRemote(
    config,
    buildWindowsProviderProbeScript(provider, binary),
    { timeoutMs, connectTimeoutSeconds: 5, signal, runner },
  );
  return parseWindowsProviderProbeResult(provider, result);
}
