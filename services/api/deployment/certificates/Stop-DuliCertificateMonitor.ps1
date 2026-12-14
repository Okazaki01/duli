$ErrorActionPreference='Stop'
$path=Join-Path $env:LOCALAPPDATA 'DuliCertificateMonitor\session.json'
if(-not(Test-Path -LiteralPath $path)){Write-Host '当前没有本入口的提醒记录。';exit 0}
$saved=Get-Content -LiteralPath $path -Encoding UTF8 -Raw | ConvertFrom-Json
$process=Get-Process -Id ([int]$saved.pid) -ErrorAction SilentlyContinue
if(-not $process){Write-Host '提醒进程已结束。';exit 0}
$native=Get-CimInstance Win32_Process -Filter ('ProcessId='+[int]$saved.pid)
$expected=Join-Path $PSScriptRoot 'Check-DuliCertificate.ps1'
if($process.StartTime.ToUniversalTime().Ticks -ne [long]$saved.startedUtcTicks -or [string]$saved.script -ne $expected -or -not $native.CommandLine.Contains($expected) -or -not $native.CommandLine.Contains('-Monitor')){throw 'MONITOR_PROCESS_NOT_IDENTIFIED'}
Stop-Process -Id $process.Id
Write-Host '已停止本入口启动的服务器提醒。'
