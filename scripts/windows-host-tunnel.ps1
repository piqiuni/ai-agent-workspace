#!/usr/bin/env pwsh
#Requires -Version 7.0
<#
.SYNOPSIS
  Expose this Windows machine's Codex app-server to a hub over an SSH reverse
  tunnel, without installing anything on the hub or opening a firewall port.

.DESCRIPTION
  Starts a private `codex app-server --listen ws://127.0.0.1:<LocalPort>` and an
  `ssh -N -R <RemotePort>:127.0.0.1:<LocalPort> <Hub>` forward. Add a `ws` host
  to the hub pointing at `ws://127.0.0.1:<RemotePort>`.

  Both processes stop when this script exits. Keep the terminal open while the
  host should stay reachable.

.EXAMPLE
  pwsh -NoProfile -File scripts/windows-host-tunnel.ps1 -Hub tencent -RemotePort 8902
#>
[CmdletBinding()]
param(
    [string] $Hub = 'tencent',
    [int]    $RemotePort = 8902,
    [int]    $LocalPort = 8816
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

if ($RemotePort -lt 1 -or $RemotePort -gt 65535 -or $LocalPort -lt 1 -or $LocalPort -gt 65535) {
    throw 'ports must be between 1 and 65535'
}

$appServer = Start-Process -FilePath 'codex' `
    -ArgumentList @('app-server', '--listen', "ws://127.0.0.1:$LocalPort") `
    -WindowStyle Hidden -PassThru

try {
    $ready = $false
    foreach ($attempt in 1..30) {
        Start-Sleep -Milliseconds 300
        try {
            $response = Invoke-WebRequest "http://127.0.0.1:$LocalPort/readyz" -TimeoutSec 2
            if ($response.StatusCode -eq 200) {
                $ready = $true
                break
            }
        } catch {
            # not up yet
        }
    }
    if (-not $ready) {
        throw "codex app-server did not become ready on 127.0.0.1:$LocalPort"
    }

    Write-Host "app-server ready on ws://127.0.0.1:$LocalPort" -ForegroundColor Green
    Write-Host "tunnel: $Hub :$RemotePort -> 127.0.0.1:$LocalPort" -ForegroundColor Green
    Write-Host "add a ws host in the hub with wsUrl = ws://127.0.0.1:$RemotePort"

    ssh -o BatchMode=yes -o ExitOnForwardFailure=yes -N -R "${RemotePort}:127.0.0.1:$LocalPort" $Hub
} finally {
    if (-not $appServer.HasExited) {
        $appServer.Kill()
    }
}
