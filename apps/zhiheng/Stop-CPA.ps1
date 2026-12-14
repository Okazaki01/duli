$ErrorActionPreference = 'Stop'
$pidFile = Join-Path $PSScriptRoot '.local\server.pid'
if (!(Test-Path -LiteralPath $pidFile)) { Write-Output 'No launcher-owned process was recorded.'; exit 0 }
$serverPid = [int](Get-Content -LiteralPath $pidFile)
$serverProcess = Get-CimInstance Win32_Process -Filter ('ProcessId = ' + $serverPid)
if (!$serverProcess) { Write-Output 'The recorded process has already stopped.'; exit 0 }
$expectedServer = Join-Path $PSScriptRoot 'server\index.ts'
if (!$serverProcess.CommandLine -or !$serverProcess.CommandLine.Contains($expectedServer)) { throw 'Process identity changed. Nothing has been stopped.' }
Stop-Process -Id $serverPid
Remove-Item -LiteralPath $pidFile
Write-Output 'CPA workspace stopped. Saved learning data has been retained.'
