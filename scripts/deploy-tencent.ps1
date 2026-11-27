#!/usr/bin/env pwsh
#Requires -Version 7.0
<#
.SYNOPSIS
  Deploy codex-hub to the tencent host under /opt/codex-hub and restart its
  systemd unit.

.DESCRIPTION
  Uploads the repository with a tar stream over ssh (excluding node_modules,
  data, .git, dist, .env and *.log), installs dependencies, builds, prepares
  the data directory and unit, restarts the service and waits for
  /api/health.

  The script is re-runnable. It never removes /opt/codex-hub itself, never
  touches nginx, and keeps the existing .env and data directory.
#>
[CmdletBinding()]
param(
    [string] $Target = 'tencent',
    [string] $RemoteRoot = '/opt/codex-hub',
    [string] $ServiceName = 'codex-hub',
    [int]    $Port = 8060,
    [int]    $HealthTimeoutSeconds = 90
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

function Write-Step([string] $Message) {
    Write-Host ''
    Write-Host ('==> ' + $Message) -ForegroundColor Cyan
}

function Fail([string] $Message) {
    Write-Host ('deploy failed: ' + $Message) -ForegroundColor Red
    exit 1
}

function Assert-LastExit([string] $What) {
    if ($LASTEXITCODE -ne 0) {
        Fail ($What + ' exited with code ' + $LASTEXITCODE)
    }
}

function Invoke-RemoteCommand([string] $Command, [string] $Label) {
    Write-Step $Label
    ssh -o BatchMode=yes -o ConnectTimeout=10 -- $Target $Command
    Assert-LastExit $Label
}

function Invoke-RemoteScript([string] $Script, [string] $Label) {
    Write-Step $Label
    # PowerShell terminates the final piped line with CRLF, which breaks bash
    # keywords ("fi\r"). Strip CRs before bash parses the stream.
    ($Script + "`n") | ssh -o BatchMode=yes -o ConnectTimeout=10 -- $Target "tr -d '\r' | bash -s"
    Assert-LastExit $Label
}

function New-RemoteScript([string] $Body) {
    $header = @'
set -euo pipefail
export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
APP_ROOT={APP_ROOT}
SERVICE={SERVICE}
PORT={PORT}
HEALTH_TIMEOUT={HEALTH_TIMEOUT}
'@
    $header = $header.Replace('{APP_ROOT}', $RemoteRoot)
    $header = $header.Replace('{SERVICE}', $ServiceName)
    $header = $header.Replace('{PORT}', [string] $Port)
    $header = $header.Replace('{HEALTH_TIMEOUT}', [string] $HealthTimeoutSeconds)
    return $header + $Body
}

if ($PSVersionTable.PSVersion.Major -lt 7) {
    Fail 'PowerShell 7 or newer is required.'
}
if ($RemoteRoot -notmatch '^/[A-Za-z0-9._/-]+$' -or $RemoteRoot -match '\.\.') {
    Fail ('RemoteRoot must be a plain absolute POSIX path: ' + $RemoteRoot)
}
if ($ServiceName -notmatch '^[A-Za-z0-9._-]+$') {
    Fail ('Invalid service name: ' + $ServiceName)
}
if ($Port -lt 1 -or $Port -gt 65535) {
    Fail ('Invalid port: ' + $Port)
}
if ($HealthTimeoutSeconds -lt 10) {
    Fail 'HealthTimeoutSeconds must be at least 10.'
}
if (-not (Get-Command ssh -ErrorAction SilentlyContinue)) {
    Fail 'ssh.exe was not found in PATH.'
}
if (-not (Get-Command tar -ErrorAction SilentlyContinue)) {
    Fail 'tar was not found in PATH.'
}

$repoRoot = Split-Path -Parent $PSScriptRoot
$required = @(
    'package.json',
    'server\tsconfig.json',
    'server\src\index.ts',
    'web\vite.config.ts',
    'scripts\codex-hub.service'
)
foreach ($relative in $required) {
    if (-not (Test-Path -LiteralPath (Join-Path $repoRoot $relative) -PathType Leaf)) {
        Fail ('Missing required file: ' + (Join-Path $repoRoot $relative))
    }
}

Write-Host ('codex-hub deploy -> ' + $Target + ':' + $RemoteRoot) -ForegroundColor Green
Write-Host ('repo root: ' + $repoRoot)

$preflight = New-RemoteScript @'

echo "host: $(hostname) ($(id -un))"
if [ "$(id -un)" != 'ubuntu' ]; then
    echo "expected the SSH user to be ubuntu, got $(id -un)"
    exit 1
fi
command -v node >/dev/null || { echo "node is not installed"; exit 1; }
node --version
command -v npm >/dev/null || { echo "npm is not installed"; exit 1; }
npm --version
command -v curl >/dev/null || { echo "curl is not installed"; exit 1; }
command -v tar >/dev/null || { echo "tar is not installed"; exit 1; }
sudo -n true || { echo "passwordless sudo is not available"; exit 1; }
systemctl --version | head -n 1

if [ ! -d /opt ]; then
    echo "/opt does not exist"
    exit 1
fi
if [ -L "$APP_ROOT" ] || { [ -e "$APP_ROOT" ] && [ ! -d "$APP_ROOT" ]; }; then
    echo "refusing to deploy: $APP_ROOT exists but is not a directory"
    exit 1
fi
if [ -d "$APP_ROOT" ] && [ ! -f "$APP_ROOT/package.json" ]; then
    if [ -n "$(find "$APP_ROOT" -mindepth 1 -maxdepth 1 -print -quit 2>/dev/null)" ]; then
        echo "refusing to deploy: $APP_ROOT already contains unrelated files"
        exit 1
    fi
fi

sudo -n mkdir -p "$APP_ROOT"
if [ "$(stat -c %U "$APP_ROOT")" != "$(id -un)" ]; then
    sudo -n chown -R "$(id -un):$(id -gn)" "$APP_ROOT"
fi
chmod 0755 "$APP_ROOT"

echo "existing port listeners on $PORT (informational):"
ss -lnt 2>/dev/null | grep -E ":${PORT}\b" || echo "  none"
echo "preflight ok"
'@
Invoke-RemoteScript $preflight 'preflight checks on remote host'

$excludes = @(
    '--exclude=node_modules',
    '--exclude=data',
    '--exclude=.git',
    '--exclude=dist',
    '--exclude=.env',
    '--exclude=*.log'
)
$extractCommand = "rm -rf -- '$RemoteRoot/server/dist' '$RemoteRoot/web/dist' && umask 022 && tar -xzf - -C '$RemoteRoot' && chmod -R go-w '$RemoteRoot'"
Write-Step ('uploading repository to ' + $Target + ':' + $RemoteRoot)
tar -czf - -C $repoRoot @excludes . | ssh -o BatchMode=yes -o ConnectTimeout=10 -- $Target $extractCommand
Assert-LastExit 'repository upload'

$verifyUpload = New-RemoteScript @'

cd "$APP_ROOT"
test -f package.json
test -f server/tsconfig.json
test -f web/vite.config.ts
echo "uploaded package.json version: $(node -e 'console.log(require("./package.json").version)')"
'@
Invoke-RemoteScript $verifyUpload 'verify uploaded tree'

$dependencies = New-RemoteScript @'

cd "$APP_ROOT"
if [ -f package-lock.json ]; then
    echo "package-lock.json found; running npm ci"
    if ! npm ci --no-audit --no-fund; then
        echo "npm ci failed; falling back to npm install"
        npm install --no-audit --no-fund
    fi
else
    echo "no package-lock.json; running npm install"
    npm install --no-audit --no-fund
fi
'@
Invoke-RemoteScript $dependencies 'install dependencies (npm ci, fallback npm install)'

$build = New-RemoteScript @'

cd "$APP_ROOT"
npm run build
test -f "$APP_ROOT/server/dist/index.js" || { echo "server/dist/index.js was not produced"; exit 1; }
test -f "$APP_ROOT/web/dist/index.html" || { echo "web/dist/index.html was not produced"; exit 1; }
echo "build artifacts present"
'@
Invoke-RemoteScript $build 'build server and web assets'

$prepare = New-RemoteScript @'

if [ -d "$APP_ROOT/data" ] && [ "$(stat -c %U "$APP_ROOT/data")" != "$(id -un)" ]; then
    sudo -n chown -R "$(id -un):$(id -gn)" "$APP_ROOT/data"
fi
install -d -m 0700 "$APP_ROOT/data"
chmod 0700 "$APP_ROOT/data"
echo "data directory: $(stat -c '%a %U:%G' "$APP_ROOT/data")"

if [ -d "$APP_ROOT/.env" ]; then
    echo "$APP_ROOT/.env is a directory; refusing to continue"
    exit 1
fi
if [ ! -f "$APP_ROOT/.env" ]; then
    umask 077
    printf '%s\n' \
        '# codex-hub environment' \
        '# KEY=value lines, read by systemd EnvironmentFile=-/opt/codex-hub/.env' \
        '# see /opt/codex-hub/docs/DEPLOY.md' > "$APP_ROOT/.env"
    chmod 0600 "$APP_ROOT/.env"
    echo "created empty $APP_ROOT/.env (mode 600); add secrets there"
else
    chmod 0600 "$APP_ROOT/.env"
    echo "kept existing $APP_ROOT/.env"
fi

if ! grep -q '^CODEX_HUB_ADMIN_USER=' "$APP_ROOT/.env"; then
    echo "note: CODEX_HUB_ADMIN_USER is not set; add admin credentials before the first login"
fi
if ! grep -q '^CODEX_HUB_SECRET=' "$APP_ROOT/.env"; then
    echo "note: CODEX_HUB_SECRET is not set; the server will persist data/secret.key"
fi
'@
Invoke-RemoteScript $prepare 'prepare data directory and .env'

$installUnit = New-RemoteScript @'

test -f "$APP_ROOT/scripts/codex-hub.service"
sudo -n install -m 0644 "$APP_ROOT/scripts/codex-hub.service" "/etc/systemd/system/${SERVICE}.service"
sudo -n systemctl daemon-reload
sudo -n systemctl enable "$SERVICE" >/dev/null 2>&1 || true
if ! sudo -n systemctl restart "$SERVICE"; then
    echo "systemctl restart failed"
    sudo -n systemctl --no-pager --full status "$SERVICE" || true
    sudo -n journalctl -u "$SERVICE" -n 40 --no-pager || true
    exit 1
fi
echo "unit installed and service restarted"
'@
Invoke-RemoteScript $installUnit 'install systemd unit and restart service'

$health = New-RemoteScript @'

start=$SECONDS
while :; do
    if body=$(curl -fsS --max-time 3 "http://127.0.0.1:${PORT}/api/health"); then
        echo "healthy after $((SECONDS - start))s: $body"
        echo "service: $(systemctl is-active "$SERVICE")"
        echo "listening on http://127.0.0.1:${PORT} (bind HOST=0.0.0.0)"
        exit 0
    fi
    if [ $((SECONDS - start)) -ge "$HEALTH_TIMEOUT" ]; then
        echo "health check timed out after $((SECONDS - start))s"
        sudo -n systemctl --no-pager --full status "$SERVICE" || true
        echo "--- last 40 journal lines ---"
        sudo -n journalctl -u "$SERVICE" -n 40 --no-pager || true
        exit 1
    fi
    if ! systemctl is-active --quiet "$SERVICE"; then
        echo "service $SERVICE is not active"
        sudo -n journalctl -u "$SERVICE" -n 40 --no-pager || true
        exit 1
    fi
    sleep 2
done
'@
Invoke-RemoteScript $health ('wait for http://127.0.0.1:' + $Port + '/api/health')

Write-Host ''
Write-Host 'deploy complete.' -ForegroundColor Green
Write-Host ('check: pwsh -NoProfile -File scripts/check-tencent.ps1')
