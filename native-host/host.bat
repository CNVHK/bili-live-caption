@echo off
rem Native messaging host launcher. Keep this file ASCII-only (cmd parses non-ASCII as GBK).
setlocal
set "PY="
if exist "%~dp0python-path.txt" set /p PY=<"%~dp0python-path.txt"
if not defined PY set "PY=python"
"%PY%" "%~dp0host.py"
