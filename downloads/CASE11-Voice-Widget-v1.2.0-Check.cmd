@echo off
setlocal
set "APP=%~dp0CASE11-Voice-Widget-v1.2.0.exe"
set "REPORT=%TEMP%\CASE11-Voice-Widget-Check.txt"
if not exist "%APP%" (
  echo CASE11 Voice Widget exe not found next to this file.
  echo Put this Check file in the same folder as CASE11-Voice-Widget-v1.2.0.exe.
  pause
  exit /b 1
)
echo Running CASE11 Voice Widget check...
"%APP%" --diagnose > "%REPORT%" 2>&1
set "CODE=%ERRORLEVEL%"
type "%REPORT%"
if not exist "%REPORT%" echo The check wrote no output.
echo.
echo Exit code: %CODE%
echo.
echo Report file: %REPORT%
echo Widget log: %LOCALAPPDATA%\CASE11VoiceWidget\widget.log
if not "%CODE%"=="0" echo The check found a problem. Send this report and the log to Mike.
pause
endlocal & exit /b %CODE%
