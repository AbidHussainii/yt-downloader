@echo off
title YT Downloader
cd /d "%~dp0"

python -c "import sys; sys.exit(0 if sys.version_info >= (3, 11) else 1)" >nul 2>nul
if errorlevel 1 (
  echo  [X] Python 3.11+ not found. Run setup.bat first, then open a NEW window.
  pause
  exit /b 1
)

if not exist "venv\Scripts\python.exe" (
  echo  First run: installing Python packages, this takes a minute...
  python -m venv venv
  "venv\Scripts\python.exe" -m pip install --upgrade pip
  "venv\Scripts\python.exe" -m pip install -r requirements.txt
  if errorlevel 1 (
    echo  [X] pip install failed. Check your internet and run start.bat again.
    pause
    exit /b 1
  )
)

echo  Updating yt-dlp (YouTube changes often)...
"venv\Scripts\python.exe" -m pip install -q -U "yt-dlp[default]"

echo.
set "APP_PASSWORD="
set /p "APP_PASSWORD=Set a password for the link? (type one, or just press Enter for none): "

start "YT Downloader - server (keep open)" cmd /k ""venv\Scripts\python.exe" app.py"
timeout /t 4 /nobreak >nul
start "" http://127.0.0.1:5000

where cloudflared >nul 2>nul
if errorlevel 1 (
  echo.
  echo  cloudflared not found, so there is no public link. The tool works on this PC at
  echo  http://127.0.0.1:5000  - run setup.bat to get a shareable link.
  pause
  exit /b 0
)

echo.
echo  ====================================================================
echo   Your shareable link appears below in a box, looking like:
echo       https://something-random.trycloudflare.com
echo   Open it on any phone/PC. It works while this window and the server
echo   window stay open. The link changes every time you run start.bat.
if defined APP_PASSWORD echo   Login: any username, password = the one you just typed.
echo  ====================================================================
echo.
cloudflared tunnel --url http://127.0.0.1:5000
pause
