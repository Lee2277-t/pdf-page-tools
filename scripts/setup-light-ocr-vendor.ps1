# Populate desktop/vendor/light-ocr with a plain Node runtime + light-ocr.
# The desktop app uses it as an optional, offline OCR engine; without it the
# app falls back to the Windows OCR script (ocr.ps1).
#
# Usage (from the repo root):
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts/setup-light-ocr-vendor.ps1
#   powershell ... -NodeExe "C:\path\to\node.exe"    # explicit Node 22+
#
# The vendor directory is intentionally git-ignored: it is a build input, not
# source. Re-run this script after a clean checkout if you want light-ocr.

param(
  [string]$NodeExe = '',
  [string]$PnpmCjs = '',
  [string]$Version = '0.5.9',
  [switch]$Force
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$vendor = Join-Path $root 'desktop\vendor\light-ocr'
$workerSource = Join-Path $root 'desktop\light-ocr-worker.mjs'
$nodeTarget = Join-Path $vendor 'node.exe'

function Find-Node {
  if ($NodeExe) { return (Resolve-Path $NodeExe).Path }
  $candidates = @(
    'D:\DSH\DSH NEXT\resources\runtime\x64\primary-runtime\dependencies\node\bin\node.exe',
    "$env:ProgramFiles\nodejs\node.exe",
    "$env:LOCALAPPDATA\Programs\nodejs\node.exe"
  )
  foreach ($c in $candidates) {
    if (Test-Path $c) { return $c }
  }
  $cmd = Get-Command node -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }
  throw 'Node 22+ not found. Pass -NodeExe or install Node.'
}

function Get-Pnpm {
  if ($PnpmCjs) { return (Resolve-Path $PnpmCjs).Path }
  $candidates = @(
    'D:\DSH\DSH NEXT\resources\runtime\x64\primary-runtime\dependencies\pnpm\bin\pnpm.cjs'
  )
  foreach ($c in $candidates) {
    if (Test-Path $c) { return $c }
  }
  return ''
}

$node = Find-Node
$pnpm = Get-Pnpm

if ((Test-Path $nodeTarget) -and -not $Force) {
  $existing = (Get-Item $nodeTarget).Length
  if ($existing -eq (Get-Item $node).Length) {
    Write-Host "vendor already looks populated ($nodeTarget). Use -Force to rebuild."
    exit 0
  }
}

Write-Host "Node:   $node"
Write-Host "Vendor: $vendor"
New-Item -ItemType Directory -Force -Path $vendor | Out-Null
Copy-Item -Force $node $nodeTarget
Copy-Item -Force $workerSource (Join-Path $vendor 'worker.mjs')

$packageJson = @'
{
  "name": "pdfpagetools-light-ocr-runtime",
  "private": true,
  "version": "1.0.0",
  "description": "Vendored light-ocr runtime for PDFPageTools desktop",
  "dependencies": {
    "@arcships/light-ocr": "__VERSION__"
  }
}
'@.Replace('__VERSION__', $Version)
Set-Content -Path (Join-Path $vendor 'package.json') -Value $packageJson -Encoding ASCII

$env:npm_config_registry = if ($env:npm_config_registry) { $env:npm_config_registry } else { 'https://registry.npmjs.org/' }
if ($pnpm) {
  Write-Host "Installing light-ocr with pnpm: $pnpm"
  & $node $pnpm install --dir $vendor --config.confirmModulesPurge=false
  if ($LASTEXITCODE -ne 0) { throw "pnpm install failed with exit code $LASTEXITCODE" }
} else {
  $npm = Get-Command npm -ErrorAction SilentlyContinue
  if (-not $npm) { throw 'Neither pnpm nor npm is available to install @arcships/light-ocr.' }
  Push-Location $vendor
  try {
    & $npm.Source install --no-audit --no-fund
    if ($LASTEXITCODE -ne 0) { throw "npm install failed with exit code $LASTEXITCODE" }
  } finally {
    Pop-Location
  }
}

$pkg = Join-Path $vendor 'node_modules\@arcships\light-ocr\package.json'
if (-not (Test-Path $pkg)) { throw "light-ocr install did not produce $pkg" }
$installed = (Get-Content $pkg -Raw | ConvertFrom-Json).version
Set-Content -Path (Join-Path $vendor 'VERSION') -Value "$installed light-ocr $(Split-Path -Leaf $node)" -Encoding ASCII

# Smoke test the worker without Electron (script lives inside vendor so ESM
# resolution can find the vendored package).
$smoke = Join-Path $vendor '_smoke.mjs'
@'
import { createEngine, getVersion } from '@arcships/light-ocr'
const engine = await createEngine()
const version = getVersion()
console.log('light-ocr', version, 'ready', typeof engine.recognizeEncoded === 'function')
process.exit(0)
'@ | Set-Content -Path $smoke -Encoding ASCII
Push-Location $vendor
try {
  & $node $smoke
  if ($LASTEXITCODE -ne 0) { throw "light-ocr smoke test failed with exit code $LASTEXITCODE" }
} finally {
  Pop-Location
  Remove-Item $smoke -Force -ErrorAction SilentlyContinue
}

$sizeMb = [math]::Round(((Get-ChildItem $vendor -Recurse -File | Measure-Object Length -Sum).Sum / 1MB), 1)
Write-Host "OK: light-ocr $installed vendored at $vendor ($sizeMb MB)"
