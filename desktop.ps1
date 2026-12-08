<#
.SYNOPSIS
    Launches Second Brain as a Native Borderless Desktop App Window (WebView2 / Edge App Mode or Tauri)
    with a hidden background Python backend process.
    Use -Restart to cleanly stop any running Second Brain app and backend on port 8765 before launching.
#>
param(
    [switch]$Restart
)
$ErrorActionPreference = "Stop"
$Root = $PSScriptRoot
Set-Location $Root

if ($Restart) {
    Write-Host "[Second Brain] Stopping existing app and backend..." -ForegroundColor Yellow
    Get-Process -Name "second-brain-desktop" -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
    $conns = Get-NetTCPConnection -LocalPort 8765 -State Listen -ErrorAction SilentlyContinue
    foreach ($c in $conns) {
        if ($c.OwningProcess -gt 0) {
            Stop-Process -Id $c.OwningProcess -Force -ErrorAction SilentlyContinue
        }
    }
    Start-Sleep -Milliseconds 600
}

# 1. Ensure venv & frontend dist exist
if (-not (Test-Path "$Root\.venv\Scripts\python.exe")) {
    Write-Host "[Second Brain] Creating Python virtual environment (.venv)..." -ForegroundColor Cyan
    python -m venv "$Root\.venv"
    & "$Root\.venv\Scripts\python.exe" -m pip install -r "$Root\backend\requirements.txt" -r "$Root\mcp_server\requirements.txt"
}

if (-not (Test-Path "$Root\frontend\dist\index.html")) {
    Write-Host "[Second Brain] Building frontend SPA..." -ForegroundColor Cyan
    Push-Location "$Root\frontend"
    try {
        if (-not (Test-Path "$Root\frontend\node_modules")) { npm install }
        npm run build
    } finally {
        Pop-Location
    }
}

# 2. If compiled Tauri binary exists, launch it directly
$TauriExe = "$Root\src-tauri\target\release\second-brain-desktop.exe"
if (Test-Path $TauriExe) {
    Start-Process -FilePath $TauriExe
    exit 0
}

# 3. Start backend silently in the background if port 8765 isn't already listening
$Listening = Get-NetTCPConnection -LocalPort 8765 -State Listen -ErrorAction SilentlyContinue
if (-not $Listening) {
    Start-Process -FilePath "$Root\.venv\Scripts\python.exe" -ArgumentList "-m", "brain" -WorkingDirectory "$Root\backend" -WindowStyle Hidden
    # Wait up to 8s for server readiness
    for ($i = 0; $i -lt 16; $i++) {
        Start-Sleep -Milliseconds 350
        if (Get-NetTCPConnection -LocalPort 8765 -State Listen -ErrorAction SilentlyContinue) { break }
    }
}

# 4. Launch borderless native WebView2 / Edge App window
$EdgePaths = @(
    "${env:ProgramFiles(x86)}\Microsoft\Edge\Application\msedge.exe",
    "$env:ProgramFiles\Microsoft\Edge\Application\msedge.exe"
)
$Edge = $EdgePaths | Where-Object { Test-Path $_ } | Select-Object -First 1

if ($Edge) {
    Start-Process -FilePath $Edge -ArgumentList "--app=http://localhost:8765", "--window-size=1480,920"
} else {
    Start-Process "http://localhost:8765"
}
