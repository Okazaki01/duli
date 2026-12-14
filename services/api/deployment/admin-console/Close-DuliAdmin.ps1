$ErrorActionPreference = 'Stop'
$taskDir = Join-Path $env:LOCALAPPDATA 'DuliControlAdmin'
$sshExe = Join-Path $env:WINDIR 'System32\OpenSSH\ssh.exe'
if (-not (Test-Path -LiteralPath $taskDir -PathType Container)) { Write-Host '没有由此入口启动的连接。'; return }
$closed = 0; $unknown = 0
foreach ($record in Get-ChildItem -LiteralPath $taskDir -Filter 'session-*.json' -File) {
    try {
        $item = Get-Content -LiteralPath $record.FullName -Raw | ConvertFrom-Json
        $pidValue = [int]$item.pid; $portValue = [int]$item.port; $ticks = [long]$item.startedUtcTicks
        if ($record.Name -ne "session-$pidValue.json" -or $pidValue -le 0 -or $portValue -lt 1 -or $portValue -gt 65535) { $unknown++; continue }
        $process = Get-Process -Id $pidValue -ErrorAction SilentlyContinue
        if (-not $process) { Remove-Item -LiteralPath $record.FullName -Force; continue }
        $null = $process.Handle
        $info = Get-CimInstance Win32_Process -Filter "ProcessId = $pidValue" -ErrorAction Stop
        $forward = "-L 127.0.0.1:${portValue}:127.0.0.1:19090"
        if ($process.StartTime.ToUniversalTime().Ticks -ne $ticks -or $info.ExecutablePath -ine $sshExe -or
            -not $info.CommandLine.Contains($forward) -or $info.CommandLine -notmatch '(^|\s)-N(\s|$)' -or $info.CommandLine -notmatch '\sduli\s*$') {
            $unknown++; continue
        }
        $process.Kill()
        Remove-Item -LiteralPath $record.FullName -Force
        $closed++
    } catch { $unknown++ }
}
Write-Host ("已关闭 {0} 个本入口连接。" -f $closed)
if ($unknown) { Write-Warning ("有 {0} 条记录无法确认归属，已保留且未停止对应进程。" -f $unknown) }
