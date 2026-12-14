@echo off
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0Close-DuliAdmin.ps1"
if errorlevel 1 pause
