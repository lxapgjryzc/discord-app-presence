@echo off
setlocal
cd /d "%~dp0.."
if not exist logs mkdir logs
for %%A in (logs\bridge.log) do if %%~zA GTR 5242880 move /y "logs\bridge.log" "logs\bridge.old.log" >nul
set "NODE=node"
if exist "%ProgramFiles%\nodejs\node.exe" set "NODE=%ProgramFiles%\nodejs\node.exe"
:loop
"%NODE%" src\index.js >> logs\bridge.log 2>&1
timeout /t 5 /nobreak >nul
goto loop
