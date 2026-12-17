@echo off
rem Pull the data repository and file the snapshots back under this instance's account.
rem Stop the server first. See data-sync.mjs next to this file.
title openGym restore
node "%~dp0data-sync.mjs" restore --pull
pause
