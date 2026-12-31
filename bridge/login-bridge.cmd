@echo off
cd /d "%~dp0"
if not exist node_modules (
  echo Installing bridge packages. This takes a minute the first time...
  call npm install
  if errorlevel 1 (
    echo npm install failed. Check that Node.js 20 or newer is installed.
    pause
    exit /b 1
  )
)
call npm run login
pause
