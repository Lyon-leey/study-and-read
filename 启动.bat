@echo off
setlocal enabledelayedexpansion
cd /d "%~dp0"
title study-web v1.3  http://localhost:3080

rem ============ locate Node.js (user-installed first) ============
set "NODE="

rem 1) node on PATH
for %%P in (node.exe) do if not "%%~$PATH:P"=="" set "NODE=%%~$PATH:P"

rem 2) common install locations
if not defined NODE if exist "%ProgramFiles%\nodejs\node.exe" set "NODE=%ProgramFiles%\nodejs\node.exe"
if not defined NODE if exist "%ProgramFiles(x86)%\nodejs\node.exe" set "NODE=%ProgramFiles(x86)%\nodejs\node.exe"
if not defined NODE if exist "%LocalAppData%\Programs\nodejs\node.exe" set "NODE=%LocalAppData%\Programs\nodejs\node.exe"

rem 3) legacy: node\node.exe placed manually in this folder (not in repo)
if not defined NODE if exist "%~dp0node\node.exe" set "NODE=%~dp0node\node.exe"

if not defined NODE (
  echo.
  echo   [ERROR] Node.js runtime not found.
  echo.
  echo   This repo does NOT bundle Node. Please install Node.js LTS ^(18 or 20^):
  echo     https://nodejs.org/zh-cn/download
  echo.
  echo   During install keep "Add to PATH" checked, then reopen this window.
  echo   Already installed? Add your Node folder to the PATH env variable.
  echo.
  echo   Verify: run "node -v" in any command prompt - it should print a version.
  echo.
  pause
  exit /b 1
)

for /f "delims=" %%V in ('"%NODE%" -v 2^>nul') do set "NODE_VER=%%V"
echo ============================================
echo   study-web v1.3   http://localhost:3080
echo   runtime: %NODE_VER%  (%NODE%)
echo ============================================
echo.
echo Starting server... the browser window will open automatically.
start "" /b powershell -NoProfile -WindowStyle Hidden -Command "for($i=0;$i -lt 120;$i++){ try{ $r=Invoke-WebRequest -Uri 'http://localhost:3080' -UseBasicParsing -TimeoutSec 1; if($r){ Start-Process 'http://localhost:3080'; break } }catch{}; Start-Sleep -Milliseconds 800 }"
"%NODE%" server.js

echo.
echo Server stopped. Press any key to close.
pause >nul
