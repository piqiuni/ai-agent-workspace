#!/usr/bin/env pwsh
#Requires -Version 7.0
<#
.SYNOPSIS
  Read-only diagnostics for the codex-hub deployment on tencent.

.DESCRIPTION
  Reports node version, port listeners, systemd state, HTTP health and the last
  40 journal lines. It never writes files, never changes services and never
  touches nginx.
#>
[CmdletBinding()]
param(
    [string] $Target = 'tencent',
    [string] $ServiceName = 'codex-hub',
    [int]    $Port = 8060
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

if ($ServiceName -notmatch '^[A-Za-z0-9._-]+$') {
    Write-Host ('invalid service name: ' + $ServiceName) -ForegroundColor Red
    exit 2
}
if ($Port -lt 1 -or $Port -gt 65535) {
    Write-Host ('invalid port: ' + $Port) -ForegroundColor Red
    exit 2
}
if (-not (Get-Command ssh -ErrorAction SilentlyContinue)) {
    Write-Host 'ssh.exe was not found in PATH.' -ForegroundColor Red
    exit 2
}

$header = @'
set -uo pipefail
export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
SERVICE={SERVICE}
PORT={PORT}
HEALTH_URL=http://127.0.0.1:{PORT}/api/health
'@
$header = $header.Replace('{SERVICE}', $ServiceName)
$header = $header.Replace('{PORT}', [string] $Port)

$script = $header + @'

echo "== host =="
echo "host: $(hostname)"
echo "user: $(id -un)"
echo "uptime: $(uptime -p 2>/dev/null || uptime)"

echo
echo "== node =="
if command -v node >/dev/null; then
    echo "path: $(command -v node)"
    echo "version: $(node --version)"
else
    echo "node: not found"
fi
if command -v npm >/dev/null; then
    echo "npm: $(npm --version)"
else
    echo "npm: not found"
fi

echo
echo "== port ${PORT} =="
if ss -lnt 2>/dev/null | grep -E ":${PORT}\b"; then
    :
else
    echo "no listener on port ${PORT}"
fi

echo
echo "== service ${SERVICE} =="
unit_path=$(systemctl show -p FragmentPath --value "$SERVICE" 2>/dev/null)
unit_state=$(systemctl show -p UnitFileState --value "$SERVICE" 2>/dev/null)
active_state=$(systemctl show -p ActiveState --value "$SERVICE" 2>/dev/null)
echo "unit file: ${unit_path:-not installed}"
echo "enabled: ${unit_state:-not installed}"
echo "active: ${active_state:-unknown}"
systemctl --no-pager --full status "$SERVICE" 2>/dev/null | head -n 20 || echo "no status available (unit not installed)"

echo
echo "== http health =="
if command -v curl >/dev/null; then
    if health=$(curl -sS --max-time 5 -w '\nHTTP %{http_code}\n' "$HEALTH_URL" 2>&1); then
        echo "$health"
    else
        echo "$health"
        echo "health request failed (service down or endpoint missing)"
    fi
else
    echo "curl not installed"
fi

echo
echo "== journal (last 40 lines) =="
if sudo -n journalctl -u "$SERVICE" -n 40 --no-pager 2>/dev/null; then
    :
else
    echo "no journal available (unit not installed or journal not readable)"
fi

echo
echo "== app directory =="
if [ -d /opt/codex-hub ]; then
    echo "/opt/codex-hub present; data: $(stat -c '%a %U:%G' /opt/codex-hub/data 2>/dev/null || echo 'missing')"
else
    echo "/opt/codex-hub not present"
fi
'@

# PowerShell terminates the final piped line with CRLF, which breaks bash
# keywords ("fi\r"). Strip CRs before bash parses the stream.
($script + "`n") | ssh -o BatchMode=yes -o ConnectTimeout=10 -- $Target "tr -d '\r' | bash -s"
$code = $LASTEXITCODE
if ($code -ne 0) {
    Write-Host ('check failed: ssh/diagnostics exited with code ' + $code) -ForegroundColor Red
}
exit $code
