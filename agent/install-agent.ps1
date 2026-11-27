#!/usr/bin/env pwsh
#Requires -Version 7.0
<#
.SYNOPSIS
  Install the codex-hub agent as a per-user logon task on Windows.

.EXAMPLE
  pwsh -NoProfile -File agent/install-agent.ps1 -Hub https://codex.hmilab.site -Token <token> -Hosts ali,zgca,zgca_gpu,zgca_cpu,tencent

.EXAMPLE
  pwsh -NoProfile -File agent/install-agent.ps1 -Uninstall
#>
[CmdletBinding()]
param(
    [string] $Hub = 'https://codex.hmilab.site',
    [string] $Token = '',
    [string] $Hosts = 'ali,zgca,zgca_gpu,zgca_cpu,tencent',
    [int]    $BasePort = 9100,
    [string] $HubSshAlias = '',
    [int]    $HubRelayPort = 18060,
    [int]    $HubPort = 8060,
    [switch] $Uninstall,
    [switch] $NoStart
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$taskName = 'codex-hub-agent'
$stateDir = Join-Path $env:USERPROFILE '.codex-hub-agent'
$agentScript = Join-Path $PSScriptRoot 'codex-hub-agent.mjs'

function Remove-Task {
    $existing = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
    if ($existing) {
        Stop-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
        Unregister-ScheduledTask -TaskName $taskName -Confirm:$false
        Write-Host "removed scheduled task $taskName"
    } else {
        Write-Host "scheduled task $taskName was not installed"
    }
    Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue |
        Where-Object { $_.CommandLine -like '*codex-hub-agent.mjs*' } |
        ForEach-Object {
            Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue
            Write-Host "stopped agent process $($_.ProcessId)"
        }
}

if ($Uninstall) {
    Remove-Task
    exit 0
}

if (-not $Token) {
    throw 'Token is required. Create one in the hub (Settings -> Agents) and pass -Token.'
}
if (-not (Test-Path -LiteralPath $agentScript)) {
    throw "agent script not found: $agentScript"
}
$node = (Get-Command node -ErrorAction Stop).Source
$hostList = @($Hosts.Split(',') | ForEach-Object { $_.Trim() } | Where-Object { $_ })
if (-not $hostList.Count) { throw 'Hosts must contain at least one ssh alias.' }

New-Item -ItemType Directory -Force -Path $stateDir | Out-Null

# cmd.exe reads its batch files in the system ANSI code page, so a checkout
# under a non-ASCII path (AI创作) cannot be referenced from the wrapper.
# Copy the agent next to the config, which always lives under the ASCII profile
# path, and run it from there.
$installedAgent = Join-Path $stateDir 'codex-hub-agent.mjs'
Copy-Item -LiteralPath $agentScript -Destination $installedAgent -Force

$config = [ordered]@{
    hubUrl    = $Hub.TrimEnd('/')
    token     = $Token
    hosts     = $hostList
    basePort  = $BasePort
    hubSshAlias  = $HubSshAlias
    hubRelayPort = $HubRelayPort
    hubPort      = $HubPort
}
$configPath = Join-Path $stateDir 'config.json'
$config | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath $configPath -Encoding utf8

$runnerPath = Join-Path $stateDir 'run-agent.cmd'
$runner = @"
@echo off
set CODEX_HUB_AGENT_DIR=%USERPROFILE%\.codex-hub-agent
"$node" "$installedAgent" >> "%USERPROFILE%\.codex-hub-agent\stdout.log" 2>&1
"@
Set-Content -LiteralPath $runnerPath -Value $runner -Encoding ascii

Remove-Task
$action = New-ScheduledTaskAction -Execute $runnerPath
$trigger = New-ScheduledTaskTrigger -AtLogOn -User "$env:USERNAME"
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit (New-TimeSpan -Days 0)
$principal = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType Interactive -RunLevel Limited
Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Description 'codex-hub agent: expose SSH-reachable Codex daemons to the hub' | Out-Null

Write-Host "installed scheduled task $taskName" -ForegroundColor Green
Write-Host "config: $configPath"
Write-Host "hosts : $($hostList -join ', ')"
Write-Host "log   : $(Join-Path $stateDir 'stdout.log')"

if (-not $NoStart) {
    Start-ScheduledTask -TaskName $taskName
    Start-Sleep -Seconds 3
    Write-Host 'agent started; check Settings -> Agents in the hub'
}
