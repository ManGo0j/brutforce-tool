$ErrorActionPreference = "Stop"
Set-Location -LiteralPath $PSScriptRoot

$node = Get-Command node -ErrorAction SilentlyContinue
if (-not $node) {
    Write-Host ""
    Write-Host " [!] Node.js не найден в PATH." -ForegroundColor Red
    Write-Host "     Установите Node.js 18+ с https://nodejs.org и запустите снова." -ForegroundColor Yellow
    Write-Host ""
    Read-Host "Нажмите Enter для выхода"
    exit 1
}

Write-Host " Запускаю Rate-Limit Brute..." -ForegroundColor Cyan
Write-Host " Открой в браузере: http://127.0.0.1:8791" -ForegroundColor Green
Write-Host " Остановить: Ctrl+C" -ForegroundColor DarkGray
Write-Host ""

& node .\src\server.js
