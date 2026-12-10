@echo off
cd /d "%~dp0"
title AIBotV2
echo Starting AIBotV2 (server localhost:25566). Close this window to stop the bot.
:loop
node src\bot.js
echo.
echo AIBotV2 left the server. Joining again in 10 seconds... (close this window to stop)
timeout /t 10 >nul
goto loop
