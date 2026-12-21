import { execFile } from "node:child_process";
import { promisify } from "node:util";

export const LOOPBACK_HOST = "127.0.0.1";
export const LAUNCH_FLAG = "--sovrel-verify-launch-id";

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

export async function listeningPids(port, dependencies = {}) {
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error("port must be an integer from 1 to 65535");
  }
  const platform = dependencies.platform ?? process.platform;
  const execute = dependencies.execFileAsync ?? execFileAsync;
  if (platform === "win32") {
    const script = [
      `$owners = Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue |`,
      `  Where-Object { $_.LocalPort -eq ${port} -and $_.LocalAddress -eq '${LOOPBACK_HOST}' } |`,
      "  Select-Object -ExpandProperty OwningProcess -Unique;",
      "$owners",
    ].join(" ");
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
    return parsePidOutput(result.stdout, "PowerShell");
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
