@echo off
rem Canopy-Server Windows 启动脚本。
rem 优先使用同目录 runtime\node.exe（便携版 / 安装包自带），否则找系统 PATH 里的 node（需要 22.13+）。
setlocal
cd /d "%~dp0.."

if not defined CANOPY_PORT set "CANOPY_PORT=8787"
if not defined CANOPY_DATA_DIR set "CANOPY_DATA_DIR=%LOCALAPPDATA%\CanopyServer"

set "NODE_BIN="
if exist "runtime\node.exe" set "NODE_BIN=runtime\node.exe"
if not defined NODE_BIN (
  where node >nul 2>nul
  if not errorlevel 1 set "NODE_BIN=node"
)
if not defined NODE_BIN (
  echo [canopy] Need Node.js 22.13 or newer: install it, or put node.exe at runtime\node.exe.
  pause
  exit /b 1
)

if "%1"=="--service" goto run
echo [canopy] Starting Canopy Server: http://127.0.0.1:%CANOPY_PORT%/  admin: /admin  data: %CANOPY_DATA_DIR%
echo [canopy] Press Ctrl+C to stop.

:run
"%NODE_BIN%" src\server.mjs
set "CODE=%ERRORLEVEL%"
if not "%CODE%"=="0" if not "%1"=="--service" pause
exit /b %CODE%
