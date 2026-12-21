@echo off
title YT Downloader - one-time setup
cd /d "%~dp0"
echo.
echo  YT Downloader - one-time setup
echo  Installs: Python 3.12, FFmpeg, Deno, cloudflared (skips what you already have)
echo.

where winget >nul 2>nul
if errorlevel 1 (
  echo  [X] winget not found. Update "App Installer" from the Microsoft Store, then run this again.
  pause
  exit /b 1
)

python -c "import sys; sys.exit(0 if sys.version_info >= (3, 11) else 1)" >nul 2>nul
if errorlevel 1 (
  echo  Installing Python 3.12 ...
  winget install --id Python.Python.3.12 -e --accept-source-agreements --accept-package-agreements
) else (
  echo  [OK] Python 3.11+ already installed
)

call :tool ffmpeg Gyan.FFmpeg
call :tool deno DenoLand.Deno
call :tool cloudflared Cloudflare.cloudflared

echo.
echo  ============================================================
echo   Setup finished.
echo   CLOSE this window, then double-click start.bat
echo   (a new window is needed so Windows sees the new programs)
echo  ============================================================
echo.
pause
exit /b 0

:tool
where %1 >nul 2>nul
if errorlevel 1 (
  echo  Installing %1 ...
  winget install --id %2 -e --accept-source-agreements --accept-package-agreements
) else (
  echo  [OK] %1 already installed
)
exit /b 0
