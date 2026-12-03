#!/usr/bin/env pwsh
#Requires -Version 7.0
<#
.SYNOPSIS
  Read-only safety audit for a local Tier-2 SSH profile.

.DESCRIPTION
  Checks that the named profile stays inside its profile directory, is ignored by
  Git, is not tracked, and then runs the repository's official dry-run audit.
  This script never starts ssh, never touches a remote host, never creates users,
  and never writes files. The dry-run itself opens no socket.
#>
[CmdletBinding()]
param(
    [ValidatePattern('^[a-z0-9][a-z0-9_-]{0,63}$')]
    [string] $Profile = 'zgca_pro6000',
    [string] $ProfileDir = ''
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

function Fail([string] $Message, [int] $Code = 2) {
    Write-Host "verify-tier2-profile: $Message" -ForegroundColor Red
    exit $Code
}

if (-not $ProfileDir) {
    $ProfileDir = Join-Path $PSScriptRoot 'tier2-profiles'
}

$repo = Split-Path -Parent $PSScriptRoot
$node = Get-Command node -ErrorAction SilentlyContinue
if (-not $node) {
    Fail 'node was not found in PATH'
}
$git = Get-Command git -ErrorAction SilentlyContinue
if (-not $git) {
    Fail 'git was not found in PATH'
}

$nodeVersion = [string] (& $node.Source --version)
$nodeVersion = $nodeVersion.Trim()
$nodeVersionMatch = [regex]::Match($nodeVersion, '^v?(\d+)\.')
if (-not $nodeVersionMatch.Success) {
    Fail "unexpected node version: $nodeVersion"
}
if ([int] $nodeVersionMatch.Groups[1].Value -lt 22) {
    Fail "node 22 or newer is required; found $nodeVersion"
}

$topLevel = (& git -C $repo rev-parse --show-toplevel)
if ($LASTEXITCODE -ne 0) {
    Fail "not a Git worktree: $repo"
}
$repo = [IO.Path]::GetFullPath((($topLevel -join "`n").Trim()))

$profileDirPath = [IO.Path]::GetFullPath($ProfileDir)
$profilePath = [IO.Path]::GetFullPath(
    (Join-Path $profileDirPath ($Profile + '.env'))
)
$relativeToDir = [IO.Path]::GetRelativePath($profileDirPath, $profilePath)
if (
    [IO.Path]::IsPathRooted($relativeToDir) -or
    $relativeToDir -eq '..' -or
    $relativeToDir.StartsWith('../') -or
    $relativeToDir.StartsWith('..\')
) {
    Fail "profile path escaped $profileDirPath"
}

if (-not (Test-Path -LiteralPath $profilePath -PathType Leaf)) {
    Fail "profile does not exist: $profilePath"
}
$profileItem = Get-Item -LiteralPath $profilePath -ErrorAction Stop
if ($profileItem.LinkType) {
    Fail "profile must not be a link: $profilePath"
}

$repoRelative = [IO.Path]::GetRelativePath($repo, $profilePath).Replace('\', '/')
if ([IO.Path]::IsPathRooted($repoRelative) -or $repoRelative.StartsWith('../')) {
    Fail "profile is outside the repository: $profilePath"
}

$tracked = (& git -C $repo ls-files -- $repoRelative)
if ($LASTEXITCODE -ne 0) {
    Fail 'git ls-files failed'
}
if (($tracked -join "`n").Trim()) {
    Fail "profile is tracked by Git and may leak local configuration: $repoRelative"
}

& git -C $repo check-ignore -q -- $repoRelative
switch ($LASTEXITCODE) {
    0 { }
    1 { Fail "profile is not ignored by Git: $repoRelative" }
    default { Fail 'git check-ignore failed' }
}

Write-Host "profile: $Profile"
Write-Host "path: $profilePath"
Write-Host 'Git: ignored and untracked'
Write-Host 'Running official dry-run audit (no SSH, no remote writes)...'

# The official audit defaults to dry-run; removing the gate makes the boundary
# explicit even if the caller's shell has it enabled for another command.
$previousGate = $env:CODEX_SSH_TIER2_ALLOW_NETWORK
$auditExit = 1
try {
    Remove-Item Env:CODEX_SSH_TIER2_ALLOW_NETWORK -ErrorAction SilentlyContinue
    & node (Join-Path $repo 'scripts/tier2-preflight.mjs') `
        --profile $Profile --dry-run
    $auditExit = $LASTEXITCODE
} finally {
    if ($null -ne $previousGate) {
        $env:CODEX_SSH_TIER2_ALLOW_NETWORK = $previousGate
    }
}

if ($auditExit -ne 0) {
    exit $auditExit
}

Write-Host 'Tier-2 profile dry-run passed. No network access was attempted.'
