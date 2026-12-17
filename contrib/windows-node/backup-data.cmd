@echo off
rem Copy the profiles' data (plan, workouts, weigh-ins, settings) into the backup folder of the
rem data repository, commit and push it. The server can stay running. See data-sync.mjs.
title openGym backup
node "%~dp0data-sync.mjs" backup
pause
