import { execFile } from "node:child_process";
import { promisify } from "node:util";

export const LOOPBACK_HOST = "127.0.0.1";
export const LAUNCH_FLAG = "--sovrel-verify-launch-id";
export const WINDOWS_PORT_BEGIN = "__SOVREL_PORT_OWNERS_BEGIN__";
export const WINDOWS_PORT_END = "__SOVREL_PORT_OWNERS_END__";

const execFileAsync = promisify(execFile);

export function parsePidOutput(stdout, source) {
  const tokens = String(stdout)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const pids = tokens.map((token) => {
    if (!/^[1-9]\d*$/.test(token)) {
      throw new Error(`${source} returned an invalid PID token`);
    }
    return Number.parseInt(token, 10);
  });
  return [...new Set(pids)].sort((left, right) => left - right);
}

export function parseWindowsPortOwners(stdout) {
  const lines = String(stdout)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines[0] !== WINDOWS_PORT_BEGIN || lines.at(-1) !== WINDOWS_PORT_END) {
    throw new Error("PowerShell port ownership query did not return complete sentinels");
  }
  return parsePidOutput(lines.slice(1, -1).join("\n"), "PowerShell");
}

export async function listeningPids(port, dependencies = {}) {
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error("port must be an integer from 1 to 65535");
  }
  const platform = dependencies.platform ?? process.platform;
  const execute = dependencies.execFileAsync ?? execFileAsync;
  if (platform === "win32") {
    const script = [
      "$ErrorActionPreference = 'Stop'",
      "try {",
      `  $owners = @(Get-NetTCPConnection -State Listen -ErrorAction Stop |`,
      `    Where-Object { $_.LocalPort -eq ${port} -and $_.LocalAddress -eq '${LOOPBACK_HOST}' } |`,
      "    Select-Object -ExpandProperty OwningProcess -Unique);",
      `  Write-Output '${WINDOWS_PORT_BEGIN}';`,
      "  foreach ($owner in $owners) { Write-Output ([string]$owner) }",
      `  Write-Output '${WINDOWS_PORT_END}';`,
      "} catch {",
      "  [Console]::Error.WriteLine($_.Exception.Message);",
      "  exit 42;",
      "}",
    ].join("\n");
    let result;
    try {
      result = await execute(
        "pwsh",
        ["-NoProfile", "-NonInteractive", "-Command", script],
        { windowsHide: true },
      );
    } catch (error) {
      throw new Error(
        `Could not inspect loopback port ${port} ownership with PowerShell: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    return parseWindowsPortOwners(result.stdout);
  }

  try {
    const result = await execute(
      "lsof",
      [
        "-nP",
        "-a",
        `-iTCP@${LOOPBACK_HOST}:${port}`,
        "-sTCP:LISTEN",
        "-t",
      ],
      { windowsHide: true },
    );
    return parsePidOutput(result.stdout, "lsof");
  } catch (error) {
    const exitCode = Number(error?.code);
    const stdout = String(error?.stdout ?? "");
    const stderr = String(error?.stderr ?? "").trim();
    if (exitCode === 1 && stdout.trim() === "" && stderr === "") return [];
    throw new Error(
      `Could not inspect loopback port ${port} ownership with lsof: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

export function classifyCleanupOwnership(input) {
  const owners = [...new Set(input.portOwners)].sort((left, right) => left - right);
  const expectedLaunch = `${LAUNCH_FLAG}=${input.launchId}`;
  const common = {
    action: "refuse",
    processOwnedByVerification: false,
    portReleased: false,
    portOwners: owners,
    refusedReason: "",
  };
  if (!input.processWasAlive) {
    if (owners.length > 0) {
      return {
        ...common,
        refusedReason: "recorded PID exited but another process owns the isolated loopback port",
      };
    }
    return {
      ...common,
      action: "none",
      portReleased: true,
    };
  }
  if (!input.sentinelMatches) {
    return { ...common, refusedReason: "isolated data sentinel does not match the recorded run" };
  }
  if (!input.commandLine.includes(expectedLaunch)) {
    return { ...common, refusedReason: "recorded PID lacks the exact per-run launch identity" };
  }
  if (owners.length === 0) {
    return { ...common, refusedReason: "recorded PID does not own the isolated loopback port" };
  }
  if (owners.some((owner) => owner !== input.pid)) {
    return { ...common, refusedReason: "a foreign process also owns the isolated loopback port" };
  }
  return {
    ...common,
    action: "kill",
    processOwnedByVerification: true,
  };
}

export async function stopOwnedProcess(input) {
  const first = await input.checkOwnership("initial");
  if (first.action !== "kill") return { ...first, processWasAlive: input.isAlive() };
  const beforeSignal = await input.checkOwnership("before-signal");
  if (beforeSignal.action !== "kill") {
    return {
      ...beforeSignal,
      processWasAlive: input.isAlive(),
      refusedReason: `ownership changed before stop signal: ${beforeSignal.refusedReason || "state changed"}`,
    };
  }
  try {
    await input.signal(input.pid, "SIGTERM");
  } catch (error) {
    const current = await input.checkOwnership("after-signal-error");
    if (current.action === "none") return current;
    return {
      ...current,
      processWasAlive: input.isAlive(),
      refusedReason: `stop signal was not delivered safely: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  let exited = await input.waitForExit(input.gracePolls);
  let lastVerified = beforeSignal;
  if (!exited) {
    if (!input.allowEscalation) {
      return {
        ...beforeSignal,
        action: "refuse",
        processWasAlive: input.isAlive(),
        portReleased: false,
        refusedReason: "verified Gateway PID did not exit during the bounded stop attempt",
      };
    }
    const beforeEscalation = await input.checkOwnership("before-escalation");
    if (beforeEscalation.action === "none") return beforeEscalation;
    if (beforeEscalation.action !== "kill") {
      return {
        ...beforeEscalation,
        processWasAlive: input.isAlive(),
        refusedReason: `ownership changed before escalation: ${beforeEscalation.refusedReason || "state changed"}`,
      };
    }
    lastVerified = beforeEscalation;
    try {
      await input.signal(input.pid, "SIGKILL");
    } catch (error) {
      const current = await input.checkOwnership("after-escalation-error");
      if (current.action === "none") return current;
      return {
        ...current,
        processWasAlive: input.isAlive(),
        refusedReason: `escalation signal was not delivered safely: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
    exited = await input.waitForExit(input.escalationPolls);
  }
  if (!exited || input.isAlive()) {
    return {
      ...lastVerified,
      action: "refuse",
      processWasAlive: input.isAlive(),
      portReleased: false,
      refusedReason: "verified Gateway PID did not exit after the bounded stop attempt",
    };
  }
  let ownersAfter;
  try {
    ownersAfter = await input.listPortOwners();
  } catch (error) {
    return {
      ...lastVerified,
      action: "killed",
      portReleased: false,
      refusedReason: `could not verify port release: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  if (ownersAfter.length > 0) {
    return {
      ...lastVerified,
      action: "killed",
      portReleased: false,
      portOwners: ownersAfter,
      refusedReason: "isolated port was rebound by another process during cleanup",
    };
  }
  return {
    ...lastVerified,
    action: "killed",
    processOwnedByVerification: true,
    portReleased: true,
    portOwners: [],
  };
}
