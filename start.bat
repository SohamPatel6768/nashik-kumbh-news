@echo off
rem Starts the Nashik Kumbh Mela News Sync dashboard and opens it in your browser.
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js is not installed.
  echo Install the LTS version from https://nodejs.org/ and run this file again.
  pause
  exit /b 1
)
if "%PORT%"=="" set PORT=3000
set OPEN_BROWSER=1
echo Dashboard: http://127.0.0.1:%PORT%   (keep this window open; press Ctrl+C to stop)
node server.js
pause
