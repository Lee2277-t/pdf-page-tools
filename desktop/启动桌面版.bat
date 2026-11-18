@echo off
setlocal
set "ELECTRON_RUN_AS_NODE="
set "ELECTRON_EXE=%~dp0runtime\electron.exe"
if not exist "%ELECTRON_EXE%" (
  echo Electron runtime not found: %ELECTRON_EXE%
  echo Copy the Electron dist folder to desktop\runtime\ and try again.
  pause
  exit /b 1
)
start "" "%ELECTRON_EXE%" "%~dp0."
exit /b 0
