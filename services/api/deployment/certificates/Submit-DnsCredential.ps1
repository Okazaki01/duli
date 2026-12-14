$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
Write-Host '此脚本将专用 DNS 续期身份安全提交到独砺服务器。输入内容会隐藏。'
Write-Host '请只粘贴 SecretId 和 SecretKey 的字段值，不含引号。'
$secretId = $null
$secretKey = $null
$payload = $null
try {
    $idSecure = Read-Host 'SecretId' -AsSecureString
    $keySecure = Read-Host 'SecretKey' -AsSecureString
    $secretId = [Net.NetworkCredential]::new('', $idSecure).Password.Trim()
    $secretKey = [Net.NetworkCredential]::new('', $keySecure).Password.Trim()
    if ($secretId -notmatch '^AKID[A-Za-z0-9_-]{16,100}$' -or $secretKey.Length -lt 16 -or $secretKey.Length -gt 512) { throw 'INPUT_INVALID' }
    $payload = @{ secretId = $secretId; secretKey = $secretKey } | ConvertTo-Json -Compress
    $info = [Diagnostics.ProcessStartInfo]::new()
    $info.FileName = Join-Path $env:WINDIR 'System32\OpenSSH\ssh.exe'
    $info.Arguments = '-T -o BatchMode=yes -o StrictHostKeyChecking=yes -o ConnectTimeout=15 duli "sudo -n /opt/duli-cert/venv/bin/python /opt/duli-cert/receive_credential.py"'
    $info.UseShellExecute = $false
    $info.CreateNoWindow = $true
    $info.RedirectStandardInput = $true
    $info.RedirectStandardOutput = $true
    $info.RedirectStandardError = $true
    $info.StandardInputEncoding = [Text.UTF8Encoding]::new($false)
    $info.StandardOutputEncoding = [Text.UTF8Encoding]::new($false)
    $process = [Diagnostics.Process]::Start($info)
    $outputTask = $process.StandardOutput.ReadToEndAsync()
    $errorTask = $process.StandardError.ReadToEndAsync()
    $process.StandardInput.Write($payload)
    $process.StandardInput.Close()
    if (-not $process.WaitForExit(60000)) { $process.Kill(); throw 'SUBMISSION_TIMEOUT' }
    $output = $outputTask.GetAwaiter().GetResult()
    [void]$errorTask.GetAwaiter().GetResult()
    $line = @($output -split '\r?\n' | Where-Object { $_.StartsWith('DULI_RESULT=') } | Select-Object -Last 1)
    if ($line.Count -ne 1) { throw 'SUBMISSION_UNCONFIRMED' }
    $result = $line[0].Substring(12) | ConvertFrom-Json
    if ($result.status -eq 'READY') { Write-Host 'READY，服务器已核验专用授权。' }
    elseif ($result.privatePendingRetained) { Write-Host '授权已安全留在服务器等待权限核对，无需发送到聊天。'; exit 1 }
    else { throw ('SUBMISSION_FAILED_' + $result.code) }
} catch {
    Write-Host '本次提交未完成，请检查网络、输入字段及专用账号权限后重试。'
    exit 1
} finally {
    $secretId = $null; $secretKey = $null; $payload = $null; $idSecure = $null; $keySecure = $null; $output = $null
}
