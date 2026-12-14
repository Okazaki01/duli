$ErrorActionPreference='Stop'
$script=Join-Path $PSScriptRoot 'Check-DuliCertificate.ps1'
$process=Start-Process -FilePath (Join-Path $env:WINDIR 'System32\WindowsPowerShell\v1.0\powershell.exe') -ArgumentList @('-NoProfile','-ExecutionPolicy','Bypass','-File',('"'+$script+'"'),'-Monitor') -WindowStyle Hidden -PassThru
$sessionPath=Join-Path $env:LOCALAPPDATA 'DuliCertificateMonitor\session.json'
for($attempt=0;$attempt -lt 30;$attempt++){
    Start-Sleep -Milliseconds 100
    $process.Refresh()
    if($process.HasExited){throw '提醒未能启动。若已开启，请先使用停止提醒入口。'}
    if(Test-Path -LiteralPath $sessionPath){
        try{$session=Get-Content -LiteralPath $sessionPath -Encoding UTF8 -Raw | ConvertFrom-Json}catch{continue}
        if([int]$session.pid -eq $process.Id -and [string]$session.script -eq $script){
            Write-Host '已启动独砺服务器提醒，运行期间每5分钟检查一次。'
            exit 0
        }
    }
}
throw '尚未确认提醒启动，请使用检查服务器证书入口查看状态。'
