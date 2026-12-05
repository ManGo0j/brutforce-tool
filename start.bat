@echo off
setlocal
cd /d "%~dp0"

where node >nul 2>nul
if not errorlevel 1 goto run

echo.
echo  [!] Node.js не найден в PATH.
echo      Установите Node.js 18+ с https://nodejs.org и запустите снова.
echo.
pause
exit /b 1

:run
echo  Запускаю Rate-Limit Brute...
echo  Открой в браузере: http://127.0.0.1:8791
echo  Остановить: Ctrl+C
echo.
node src\server.js
if errorlevel 1 pause
