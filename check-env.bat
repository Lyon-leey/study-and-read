@echo off
cd /d "%~dp0"
echo ============================================
echo   study-web environment check
echo ============================================
echo.
echo [1/3] Node.js runtime
set "NODE_OK="
where node >nul 2>nul && set "NODE_OK=1"
if defined NODE_OK (
  for /f "delims=" %%V in ('node -v 2^>nul') do echo   node: %%V
  for /f "delims=" %%V in ('npm -v 2^>nul') do echo   npm : %%V
) else (
  echo   NOT FOUND. Install Node.js LTS ^(18+^):
  echo     https://nodejs.org/zh-cn/download
  echo   Keep "Add to PATH" checked during install, then rerun this check.
)
echo.
echo [2/3] Project files
if exist "server.js" (echo   server.js: OK) else (echo   server.js: MISSING - wrong folder?)
if exist "public\index.html" (echo   public\index.html: OK) else (echo   public\index.html: MISSING)
if exist "config.json" (echo   config.json: present) else (echo   config.json: not created yet ^(auto on first run^))
echo.
echo [3/3] Note
echo   Repo does not bundle Node - use your own Node.js ^(see README "Install Node.js"^).
echo.
pause
