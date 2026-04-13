param(
  [string]$OutputDir = 'dist\redeem-helper'
)

$ErrorActionPreference = 'Stop'

$projectRoot = Split-Path -Parent $PSScriptRoot
$resolvedOutputDir = Join-Path $projectRoot $OutputDir
$bundleDir = Join-Path $resolvedOutputDir 'bundle'
$launcherSource = Join-Path $projectRoot 'scripts\Start-RedeemHelper.ps1'
$launcherTarget = Join-Path $bundleDir 'Start-RedeemHelper.ps1'
$launcherCmdSource = Join-Path $projectRoot 'scripts\Start-RedeemHelper.cmd'
$launcherCmdTarget = Join-Path $bundleDir 'Start-RedeemHelper.cmd'
$readmeTarget = Join-Path $bundleDir 'README.txt'
$zipTarget = Join-Path $resolvedOutputDir 'redeem-helper-windows.zip'

if (Test-Path -LiteralPath $bundleDir) {
  Remove-Item -LiteralPath $bundleDir -Recurse -Force
}

New-Item -ItemType Directory -Path $bundleDir -Force | Out-Null
Copy-Item -LiteralPath $launcherSource -Destination $launcherTarget -Force
Copy-Item -LiteralPath $launcherCmdSource -Destination $launcherCmdTarget -Force

$readme = @'
Ayaka Redeem Helper

1. Get the one-time connect URL from Discord via /redeem-connect.
2. Double-click Start-RedeemHelper.cmd.
3. Paste the connect URL when asked.
4. The helper will download its runtime on first launch, open the browser,
   wait for manual HoYoLab login, hydrate the needed cookies, encrypt them, and upload them.
'@

Set-Content -LiteralPath $readmeTarget -Value $readme -Encoding UTF8

if (Test-Path -LiteralPath $zipTarget) {
  Remove-Item -LiteralPath $zipTarget -Force
}

Compress-Archive -Path (Join-Path $bundleDir '*') -DestinationPath $zipTarget -Force
Write-Host "Redeem helper bundle created: $zipTarget"
