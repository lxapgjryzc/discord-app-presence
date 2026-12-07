@echo off
setlocal
for %%I in ("%~dp0..") do set "ROOT=%%~fI"
set "STARTUP=%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup"
if not exist "%STARTUP%" mkdir "%STARTUP%"
> "%STARTUP%\DiscordAppPresence.vbs" echo Set sh = CreateObject("WScript.Shell")
>> "%STARTUP%\DiscordAppPresence.vbs" echo sh.Run "cmd /c ""%ROOT%\scripts\run-bridge.cmd""", 0, False
echo Installed: "%STARTUP%\DiscordAppPresence.vbs"
echo The bridge will start automatically at your next logon.
