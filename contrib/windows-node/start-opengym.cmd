@echo off
rem openGym without Docker: starts the API and the web gateway (serve.mjs next to this file).
rem Stop it with Ctrl+C. Everything it stores is in the data folder of the checkout.
title openGym
node "%~dp0serve.mjs"
pause
