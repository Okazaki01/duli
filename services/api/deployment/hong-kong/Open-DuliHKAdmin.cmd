@echo off
if /i "%~1"=="copy-password" (
  powershell.exe -NoProfile -STA -Command "$credential = Import-Clixml -LiteralPath (Join-Path $env:LOCALAPPDATA 'DuliControlAdmin\hk-admin.credential.xml'); Set-Clipboard -Value ($credential.GetNetworkCredential().Password)"
  if errorlevel 1 exit /b 1
)
start "" "https://admin.duli-ai.cn/admin/"
