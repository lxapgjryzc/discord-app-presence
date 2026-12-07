@echo off
setlocal
set "STARTUP=%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup"
if exist "%STARTUP%\DiscordAppPresence.vbs" del "%STARTUP%\DiscordAppPresence.vbs"
echo Removed autostart entry.
