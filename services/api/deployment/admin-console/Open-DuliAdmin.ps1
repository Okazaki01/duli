$ErrorActionPreference = 'Stop'
$taskDir = Join-Path $env:LOCALAPPDATA 'DuliControlAdmin'
$sshExe = Join-Path $env:WINDIR 'System32\OpenSSH\ssh.exe'
$tunnel = $null
$record = $null
$opened = $false
try {
    if (-not (Test-Path -LiteralPath $sshExe -PathType Leaf)) { throw 'ssh unavailable' }
    New-Item -ItemType Directory -Force -Path $taskDir | Out-Null
    $listener = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback, 0)
    $listener.Start()
    try { $port = ([System.Net.IPEndPoint]$listener.LocalEndpoint).Port } finally { $listener.Stop() }

    $tunnelInfo = [System.Diagnostics.ProcessStartInfo]::new()
    $tunnelInfo.FileName = $sshExe
    $tunnelInfo.Arguments = "-N -T -q -o BatchMode=yes -o ExitOnForwardFailure=yes -o ConnectTimeout=10 -o ServerAliveInterval=30 -o ServerAliveCountMax=3 -L 127.0.0.1:${port}:127.0.0.1:19090 duli"
    $tunnelInfo.UseShellExecute = $false
    $tunnelInfo.CreateNoWindow = $true
    $tunnel = [System.Diagnostics.Process]::Start($tunnelInfo)
    if (-not $tunnel) { throw 'tunnel unavailable' }
    $record = Join-Path $taskDir ("session-{0}.json" -f $tunnel.Id)
    @{ pid = $tunnel.Id; startedUtcTicks = $tunnel.StartTime.ToUniversalTime().Ticks; port = $port } |
        ConvertTo-Json -Compress | Set-Content -LiteralPath $record -Encoding UTF8

    $ready = $false
    for ($i = 0; $i -lt 120; $i++) {
        if ($tunnel.HasExited) { throw 'tunnel exited' }
        $socket = Get-NetTCPConnection -LocalAddress '127.0.0.1' -LocalPort $port -State Listen -ErrorAction SilentlyContinue
        if ($socket -and @($socket | Where-Object { $_.OwningProcess -eq $tunnel.Id }).Count -gt 0) { $ready = $true; break }
        Start-Sleep -Milliseconds 100
    }
    if (-not $ready) { throw 'forward unavailable' }

    $cliInfo = [System.Diagnostics.ProcessStartInfo]::new()
    $cliInfo.FileName = $sshExe
    $cliInfo.Arguments = '-T -o BatchMode=yes -o ConnectTimeout=10 duli "sudo -n /usr/bin/python3 /opt/duli-control-admin/admin_console.py --bootstrap"'
    $cliInfo.UseShellExecute = $false
    $cliInfo.CreateNoWindow = $true
    $cliInfo.RedirectStandardOutput = $true
    $cliInfo.RedirectStandardError = $true
    $cli = [System.Diagnostics.Process]::Start($cliInfo)
    $outTask = $cli.StandardOutput.ReadToEndAsync()
    $errTask = $cli.StandardError.ReadToEndAsync()
    if (-not $cli.WaitForExit(20000)) { $cli.Kill(); throw 'bootstrap timeout' }
    if ($cli.ExitCode -ne 0) { throw 'bootstrap failed' }
    $output = $outTask.GetAwaiter().GetResult()
    [void]$errTask.GetAwaiter().GetResult()
    $readyMatches = [regex]::Matches($output, '\{[^{}\r\n]*"status"\s*:\s*"READY"[^{}\r\n]*\}')
    if ($readyMatches.Count -lt 1) { throw 'bootstrap response missing' }
    $readyValue = $readyMatches[$readyMatches.Count - 1].Value | ConvertFrom-Json
    $token = [string]$readyValue.bootstrapToken
    if ($token -notmatch '^[A-Za-z0-9_-]{40,100}$') { throw 'invalid bootstrap' }
    $expires = [DateTimeOffset]::Parse([string]$readyValue.expiresAt)
    if ($expires -le [DateTimeOffset]::UtcNow -or $expires -gt [DateTimeOffset]::UtcNow.AddSeconds(65)) { throw 'expired bootstrap' }
    $output = $null; $readyValue = $null; $readyMatches = $null
    $url = "http://duli-admin.localhost:${port}/#bootstrap=$token"
    Start-Process -FilePath $url
    $opened = $true
    $token = $null; $url = $null
    Write-Host '已打开独砺服务器管理面板。'
} catch {
    Write-Error '暂时连接不上服务器管理面板。请检查网络后重新双击打开；仍失败时，请联系维护人员检查服务器连接。'
} finally {
    if (-not $opened -and $tunnel) {
        try { if (-not $tunnel.HasExited) { $tunnel.Kill() } } catch { }
        if ($record -and (Test-Path -LiteralPath $record)) { Remove-Item -LiteralPath $record -Force -ErrorAction SilentlyContinue }
    }
}
