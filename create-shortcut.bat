@echo off
cd /d "%~dp0"
rem repo does not bundle node: default to system icon; use node icon if node\node.exe placed manually
set "ICON=%SystemRoot%\System32\shell32.dll,137"
if exist "%~dp0node\node.exe" set "ICON=%~dp0node\node.exe"
powershell -NoProfile -ExecutionPolicy Bypass -Command ^
  "$target = Join-Path '%~dp0' ([string][char]0x542F + [char]0x52A8 + '.bat');" ^
  "$ws = New-Object -ComObject WScript.Shell;" ^
  "$lnk = $ws.CreateShortcut([Environment]::GetFolderPath('Desktop') + '\study-web.lnk');" ^
  "$lnk.TargetPath = $target;" ^
  "$lnk.WorkingDirectory = '%~dp0';" ^
  "$lnk.IconLocation = '%ICON%';" ^
  "$lnk.Description = 'study-web control panel';" ^
  "$lnk.Save()"
echo.
echo Desktop shortcut created: study-web.lnk
echo Double-click it to start the control panel.
echo.
pause
