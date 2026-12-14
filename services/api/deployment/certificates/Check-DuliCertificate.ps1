param([switch]$Monitor,[switch]$NoNotify,[ValidateRange(30,86400)][int]$IntervalSeconds=300)
$ErrorActionPreference='Stop'
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
$data=Join-Path $env:LOCALAPPDATA 'DuliCertificateMonitor'
New-Item -ItemType Directory -Path $data -Force | Out-Null
$lock=$null
$icon=$null
function Get-ServerCheck {
    $info=[Diagnostics.ProcessStartInfo]::new()
    $info.FileName=Join-Path $env:WINDIR 'System32\OpenSSH\ssh.exe'
    $info.Arguments='-T -o BatchMode=yes -o StrictHostKeyChecking=yes -o ConnectTimeout=10 duli "sudo -n /usr/local/lib/duli/duli_control_maintenance.py --check"'
    $info.UseShellExecute=$false
    $info.CreateNoWindow=$true
    $info.RedirectStandardOutput=$true
    $info.RedirectStandardError=$true
    $info.StandardOutputEncoding=[Text.UTF8Encoding]::new($false)
    $process=[Diagnostics.Process]::Start($info)
    $outTask=$process.StandardOutput.ReadToEndAsync()
    $errTask=$process.StandardError.ReadToEndAsync()
    if(-not $process.WaitForExit(100000)){$process.Kill();throw 'SERVER_CHECK_TIMEOUT'}
    $output=$outTask.GetAwaiter().GetResult()
    [void]$errTask.GetAwaiter().GetResult()
    $line=@($output -split '\r?\n' | Where-Object { $_.StartsWith('{') } | Select-Object -Last 1)
    if($line.Count -ne 1){throw 'SERVER_CHECK_UNAVAILABLE'}
    return $line[0] | ConvertFrom-Json
}
try {
    if($Monitor){
        $lock=[IO.File]::Open((Join-Path $data 'monitor.lock'),[IO.FileMode]::OpenOrCreate,[IO.FileAccess]::ReadWrite,[IO.FileShare]::None)
        $self=Get-Process -Id $PID
        $session=@{pid=$PID;startedUtcTicks=$self.StartTime.ToUniversalTime().Ticks;script=$PSCommandPath}
        [IO.File]::WriteAllText((Join-Path $data 'session.json'),($session | ConvertTo-Json),[Text.UTF8Encoding]::new($false))
        if(-not $NoNotify){
            Add-Type -AssemblyName System.Windows.Forms
            Add-Type -AssemblyName System.Drawing
            $icon=[Windows.Forms.NotifyIcon]::new()
            $icon.Icon=[Drawing.SystemIcons]::Information
            $icon.Visible=$true
            $icon.Text='独砺服务器检查'
        }
    }
    $previous=''
    do {
        try {
            $value=Get-ServerCheck
            $state=[string]$value.status
            $issues=@($value.issues)
            if($state -eq 'SKIPPED_LOCKED'){
                $message='服务器正在维护，本次检查稍后重试。'
            } elseif($state -eq 'OK'){
                if($value.certificate -and $value.certificate.expiresAtUtc){
                    $rawExpiry=$value.certificate.expiresAtUtc
                    if($rawExpiry -is [DateTime]){
                        $expiryValue=[DateTimeOffset]::new($rawExpiry.ToUniversalTime())
                    }else{
                        $expiryValue=[DateTimeOffset]::Parse([string]$rawExpiry,[Globalization.CultureInfo]::InvariantCulture,[Globalization.DateTimeStyles]::AssumeUniversal)
                    }
                    $expiry=$expiryValue.ToOffset([TimeSpan]::FromHours(8)).ToString('yyyy-MM-dd HH:mm')
                    $message='服务器与证书正常，证书到期时间 '+$expiry+'（北京时间）。'
                }else{$state='UNKNOWN';$message='服务器已回应，证书维护信息尚未接入，请查看管理面板。'}
            } else {
                $message='服务器有需要处理的维护事项，请打开服务器管理面板查看证书和服务状态。'
            }
        } catch {
            $state='UNREACHABLE'
            $issues=@('SERVER_UNREACHABLE')
            $message='暂时连接不上独砺服务器，请检查网络或服务器运行状态。'
        }
        $record=@{status=$state;message=$message;issues=$issues;checkedAtUtc=[DateTimeOffset]::UtcNow.ToString('o')}
        [IO.File]::WriteAllText((Join-Path $data 'last-check.json'),($record | ConvertTo-Json -Depth 4),[Text.UTF8Encoding]::new($false))
        $signature=$state+'|'+(($issues | Sort-Object)-join ',')
        if($icon -and $state -ne 'SKIPPED_LOCKED' -and $signature -ne $previous){
            if($state -ne 'OK' -or $previous){
                $icon.BalloonTipTitle=if($state -eq 'OK'){'独砺服务器已恢复'}else{'独砺服务器需要留意'}
                $icon.BalloonTipText=$message
                $icon.BalloonTipIcon=if($state -eq 'OK'){[Windows.Forms.ToolTipIcon]::Info}else{[Windows.Forms.ToolTipIcon]::Warning}
                $icon.ShowBalloonTip(10000)
            }
        }
        if($state -ne 'SKIPPED_LOCKED'){$previous=$signature}
        if(-not $Monitor){Write-Host $message;Write-Host ('记录位置 '+(Join-Path $data 'last-check.json'))}
        else{Start-Sleep -Seconds $IntervalSeconds}
    } while($Monitor)
} catch {
    Write-Host '检查未启动。若提醒已在运行，请先使用停止提醒入口。'
    exit 1
} finally {
    if($icon){$icon.Dispose()}
    if($lock){$lock.Dispose()}
}
