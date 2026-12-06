@echo off
rem 备用入口：install.ps1 编译不出 host.exe 时才会用到（会有可见的 cmd 窗口，不推荐）。
rem 保持 ASCII-only：cmd 按 GBK 解析 UTF-8 会串行报错。
setlocal
set "PY="
if exist "%~dp0python-path.txt" set /p PY=<"%~dp0python-path.txt"
if not defined PY set "PY=python"
"%PY%" "%~dp0host.py" %*
