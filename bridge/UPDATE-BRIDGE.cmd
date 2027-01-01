@echo off
cd /d "%~dp0"
echo Updating the CASE11 PC bridge...
powershell -NoProfile -ExecutionPolicy Bypass -Command "Invoke-WebRequest -UseBasicParsing 'https://slack-bot-luu5.onrender.com/bridge/file?path=update-bridge.js' -OutFile 'update-bridge.js'"
if errorlevel 1 (
  echo Could not download the bridge updater. Check the internet link and try again.
  pause
  exit /b 1
)
node update-bridge.js
if errorlevel 1 (
  echo The bridge update did not finish. Check the internet link and try again.
  pause
  exit /b 1
)
call start-bridge.cmd
