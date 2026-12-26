import type { HostConfig } from "./db.js";
import { runRemoteAsync, type RemoteAsyncResult } from "./rpc/host-remote-exec.js";
import {
  getCachedSshShellPlatform,
  looksLikeWindowsShellFailure,
  runWindowsPowerShellRemote,
  setCachedSshShellPlatform,
} from "./rpc/windowsSsh.js";

export const WINDOWS_REMOTE_TELEMETRY_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "$ProgressPreference = 'SilentlyContinue'",
  "[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)",
  "$os = Get-CimInstance Win32_OperatingSystem",
  "$cpus = @(Get-CimInstance Win32_Processor)",
  "$cpuFirst = $cpus | Select-Object -First 1",
  "$driveId = if ($env:SystemDrive) { $env:SystemDrive } else { 'C:' }",
  "$di = New-Object System.IO.DriveInfo($driveId)",
  "Write-Output 'platform=win32'",
  "$cpuCount = [System.Environment]::ProcessorCount",
  "Write-Output ('cpu_count=' + $cpuCount)",
  "$loadValues = @($cpus | Where-Object { $null -ne $_.LoadPercentage } | ForEach-Object { [double]$_.LoadPercentage })",
  "if ($loadValues.Count -gt 0) { $avgLoad = ($loadValues | Measure-Object -Average).Average; Write-Output ('cpu_percent=' + [math]::Round([math]::Min(100, [math]::Max(0, $avgLoad)), 1)) }",
  "if ($cpuFirst -and $cpuFirst.Name) { Write-Output ('cpu_model=' + ([string]$cpuFirst.Name).Trim()) }",
  "Write-Output ('memory_total_kb=' + [int64]$os.TotalVisibleMemorySize)",
  "Write-Output ('memory_available_kb=' + [int64]$os.FreePhysicalMemory)",
  "if ($os.TotalVirtualMemorySize -gt $os.TotalVisibleMemorySize) {",
  "  $swapTotal = [int64]($os.TotalVirtualMemorySize - $os.TotalVisibleMemorySize)",
  "  $swapFree = [int64][math]::Max(0, [math]::Min($swapTotal, ([int64]$os.FreeVirtualMemory - [int64]$os.FreePhysicalMemory)))",
  "  if ($swapTotal -gt 0) { Write-Output ('swap_total_kb=' + $swapTotal); Write-Output ('swap_free_kb=' + $swapFree) }",
  "}",
  "if ($di.IsReady -and $di.TotalSize -gt 0) {",
  "  Write-Output ('disk_mount=' + $driveId + '\\')",
  "  Write-Output ('disk_total_kb=' + [int64][math]::Floor($di.TotalSize / 1024))",
  "  Write-Output ('disk_available_kb=' + [int64][math]::Floor($di.AvailableFreeSpace / 1024))",
  "}",
  "$uptimeSec = [int64][math]::Max(0, [math]::Floor(((Get-Date) - $os.LastBootUpTime).TotalSeconds))",
  "Write-Output ('uptime_sec=' + $uptimeSec)",
  "$gpuReported = $false",
  "try {",
  "  $nvsmi = Get-Command nvidia-smi -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1",
  "  if ($nvsmi) {",
  "    $prevEap = $ErrorActionPreference",
  "    $ErrorActionPreference = 'Continue'",
  "    try {",
  "      $gpuLines = & $nvsmi.Source --query-gpu=index,name,utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw,power.limit --format=csv,noheader,nounits 2>$null",
  "      foreach ($gline in @($gpuLines)) { $s = ([string]$gline).Trim(); if ($s) { Write-Output ('gpu_nvidia_item=' + $s); if (-not $gpuReported) { Write-Output ('gpu_nvidia=' + $s); $gpuReported = $true } } }",
  "    } finally {",
  "      $ErrorActionPreference = $prevEap",
  "      $global:LASTEXITCODE = 0",
  "    }",
  "  }",
  "} catch {}",
  "if (-not $gpuReported) {",
  "  try {",
  "    $phys = @(Get-CimInstance Win32_VideoController | ForEach-Object { ([string]$_.Name).Trim() } | Where-Object { $_ -and $_ -notmatch '(?i)orayidd|gameviewer|virtual display|indirect display|microsoft basic|hyper-v|vmware|virtualbox|parsec|qxl|virtio|citrix|rdpdd|mirage' })",
  "    if ($phys.Count -gt 0) { Write-Output ('gpu_pci=' + $phys[0]) } else { Write-Output 'gpu_status=none' }",
  "  } catch { Write-Output 'gpu_status=none' }",
  "}",
].join("\n");

export async function runRemoteTelemetryProbe(
  config: HostConfig,
  posixScript: string,
  signal?: AbortSignal,
  options: {
    runPosix?: (
      config: HostConfig,
      command: string[],
      timeoutMs?: number,
      connectTimeoutSeconds?: number,
      signal?: AbortSignal,
    ) => Promise<RemoteAsyncResult>;
  } = {},
): Promise<RemoteAsyncResult> {
  const cached = getCachedSshShellPlatform(config);
  const runWindows = () =>
    runWindowsPowerShellRemote(config, WINDOWS_REMOTE_TELEMETRY_SCRIPT, {
      timeoutMs: 18_000,
      connectTimeoutSeconds: 5,
      signal,
      runner: options.runPosix,
    });

  if (cached === "win32") {
    return runWindows();
  }
  const posixResult = options.runPosix
    ? await options.runPosix(config, ["sh", "-c", posixScript], 18_000, 5, signal)
    : await runRemoteAsync(
        config,
        ["sh", "-c", posixScript],
        18_000,
        5,
        signal,
        { skipPathBootstrap: true, controlMaster: true },
      );
  if (posixResult.ok) {
    setCachedSshShellPlatform(config, "posix");
    return posixResult;
  }
  if (looksLikeWindowsShellFailure(posixResult)) {
    const winResult = await runWindows();
    if (winResult.ok) {
      setCachedSshShellPlatform(config, "win32");
    }
    return winResult;
  }
  return posixResult;
}
