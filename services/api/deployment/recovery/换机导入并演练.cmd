@echo off
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0Run-Recovery.ps1" -Action import-drill
pause
