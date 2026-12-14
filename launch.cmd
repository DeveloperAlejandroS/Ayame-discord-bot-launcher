@echo off
rem Ayame Launcher - install and run (Windows)
cd /d "%~dp0"

where npm >nul 2>nul
if errorlevel 1 (
  echo npm not found. Install Node.js first.
  pause
  exit /b 1
)

if not exist node_modules (
  echo Installing dependencies...
  call npm install
  if errorlevel 1 (
    pause
    exit /b 1
  )
)

call node_modules\.bin\electron.cmd .
if errorlevel 1 pause
