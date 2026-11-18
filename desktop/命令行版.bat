@echo off
setlocal
chcp 65001 >nul
set "ELECTRON_RUN_AS_NODE=1"
set "ELECTRON_EXE=%~dp0runtime\electron.exe"
if not exist "%ELECTRON_EXE%" (
  echo Electron runtime not found: %ELECTRON_EXE%
  echo Copy the Electron dist folder to desktop\runtime\ and try again.
  exit /b 1
)
"%ELECTRON_EXE%" "%~dp0cli.cjs" %*
exit /b %errorlevel%
