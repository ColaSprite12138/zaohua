@echo off
chcp 65001 >nul
rem ---------------------------------------------------------------------------
rem forgeax-game: table change to generated files to persistent PVP host.
rem Double-click this file; no command line needed.
rem Steps: fix numeric text cells / export_tables.py / check / rebuild / stop / start
rem NOTE: steps 6 and 7 restart the minimized forgeax-pvp-host window.
rem       This launcher window is safe to close; do NOT close the host window.
rem Why node lookup: double-click uses plain Windows PATH which may lack node.exe.
rem All text in this file is ASCII on purpose: a UTF-8 bat with Chinese text is
rem mis-parsed by cmd.exe under the default GBK code page and gets executed as
rem broken command fragments.
rem ---------------------------------------------------------------------------
setlocal
cd /d "%~dp0.."
echo [apply-table-and-host] root: %CD%

set "NODE_BIN="
for /f "delims=" %%i in ('where node 2^>nul') do if not defined NODE_BIN set "NODE_BIN=%%i"
rem versions\current is a text file, not a folder; /ad lists directories only.
if not defined NODE_BIN (
  for /f "delims=" %%d in ('dir /b /ad "%USERPROFILE%\.workbuddy\binaries\node\versions" 2^>nul') do (
    if exist "%USERPROFILE%\.workbuddy\binaries\node\versions\%%d\node.exe" set "NODE_BIN=%USERPROFILE%\.workbuddy\binaries\node\versions\%%d\node.exe"
  )
)
if not defined NODE_BIN (
  echo [FAIL] node.exe not found. Cannot run scripts\apply-table-and-host.mjs
  echo.
  pause
  exit /b 1
)
echo [apply-table-and-host] node: %NODE_BIN%
echo.

"%NODE_BIN%" scripts\apply-table-and-host.mjs
if errorlevel 1 (
  echo [FAIL] one or more steps failed. See output above.
) else (
  echo [ OK ] done. Host restarted, port 58081 ready.
)
echo.
pause
