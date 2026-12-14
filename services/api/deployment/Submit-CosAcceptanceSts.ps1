$ErrorActionPreference = 'Stop'
$process = $null
$responseText = $null
try {
    Write-Host 'Copy the complete GetFederationToken JSON response in your browser.'
    [void](Read-Host 'Press Enter after copying. Values will be handled privately')
    $responseText = Get-Clipboard -Raw
    if (!$responseText -or [Text.Encoding]::UTF8.GetByteCount($responseText) -gt 65536) { throw 'STS_RESPONSE_SIZE_INVALID' }
    try {
        $response = $responseText | ConvertFrom-Json -ErrorAction Stop
        if (!$response.Response.Credentials.TmpSecretId -or !$response.Response.Credentials.TmpSecretKey -or !$response.Response.Credentials.Token) { throw 'INVALID' }
    } catch { throw 'COPY_THE_COMPLETE_JSON_RESPONSE' }
    $settings = New-Object Diagnostics.ProcessStartInfo
    $settings.FileName = 'ssh'
    $settings.Arguments = '-T -o BatchMode=yes -o ConnectTimeout=15 -o ConnectionAttempts=1 duli "sudo -n python3 /srv/duli/control/cos-acceptance/s41/receive-cos-acceptance-sts.py"'
    $settings.UseShellExecute = $false
    $settings.CreateNoWindow = $true
    $settings.RedirectStandardInput = $true
    $settings.RedirectStandardOutput = $true
    $settings.RedirectStandardError = $true
    $process = New-Object Diagnostics.Process
    $process.StartInfo = $settings
    [void]$process.Start()
    $output = $process.StandardOutput.ReadToEndAsync()
    $errors = $process.StandardError.ReadToEndAsync()
    $process.StandardInput.Write($responseText)
    $process.StandardInput.Close()
    if (!$process.WaitForExit(30000)) { $process.Kill(); throw 'SSH_SUBMISSION_TIMEOUT' }
    $process.WaitForExit()
    $text = $output.GetAwaiter().GetResult()
    [void]$errors.GetAwaiter().GetResult()
    $line = $text -split "`r?`n" | Where-Object { $_ -match '^\{"status":' } | Select-Object -Last 1
    if (!$line) { throw 'SSH_RECEIVER_STATUS_MISSING' }
    $result = $line | ConvertFrom-Json
    if ($process.ExitCode -ne 0 -or $result.status -ne 'READY') { throw ('STS_REJECTED_' + $result.code) }
    Write-Host ('READY. Expires at UTC ' + $result.expiresAtUtc)
    Write-Host 'Return to the chat and say that the temporary authorization is ready.'
} finally {
    if ($responseText) {
        try { if ((Get-Clipboard -Raw) -eq $responseText) { Set-Clipboard -Value '' } } catch {}
    }
    $responseText = $null
    $response = $null
    if ($process) {
        try { if (!$process.HasExited) { $process.Kill() } } catch {}
        $process.Dispose()
    }
}
