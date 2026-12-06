@echo off
chcp 65001 >nul
title BiliLiveCaption local ASR server
set "PY=E:\Software\pytools\whisper-venv\Scripts\python.exe"

if not exist "%PY%" (
  echo [ERROR] whisper venv python not found: %PY%
  echo Rebuild the venv, or edit the PY line in this file.
  pause
  exit /b 1
)

echo Starting local ASR server for bilibili captions. Close this window to stop.
echo.
"%PY%" "%~dp0server\server.py" %*

echo.
echo server exited, code %errorlevel%
pause
