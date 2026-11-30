$ErrorActionPreference = "Stop"
$Root = $PSScriptRoot
Set-Location $Root

if (-not (Test-Path "$Root\.venv\Scripts\python.exe")) {
    Write-Host "[Second Brain] Creating Python virtual environment (.venv)..." -ForegroundColor Cyan
    python -m venv "$Root\.venv"
    & "$Root\.venv\Scripts\python.exe" -m pip install -r "$Root\backend\requirements.txt" -r "$Root\mcp_server\requirements.txt"
}

if (-not (Test-Path "$Root\frontend\dist\index.html")) {
    Write-Host "[Second Brain] Building frontend SPA..." -ForegroundColor Cyan
    Push-Location "$Root\frontend"
    try {
        if (-not (Test-Path "$Root\frontend\node_modules")) {
            npm install
        }
        npm run build
    } finally {
        Pop-Location
    }
}

Write-Host "`n  Second Brain -> http://localhost:8765`n" -ForegroundColor Magenta
Set-Location "$Root\backend"
& "$Root\.venv\Scripts\python.exe" -m brain
