@echo off
setlocal
cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0Start-RedeemHelper.ps1" %*
if errorlevel 1 (
  echo.
  echo Redeem helper finished with an error. Check the PowerShell output above.
  pause
  exit /b 1
)
echo.
echo Redeem helper finished successfully.
pause
