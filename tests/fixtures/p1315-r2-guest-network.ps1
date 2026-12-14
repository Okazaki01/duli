[CmdletBinding()]
param(
  [string]$TestRoot = 'C:\DuliR2Env\48a1d695-ad98-4920-8d8d-9cf15fad72ed'
)

Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'
$ExpectedRoot = 'C:\DuliR2Env\48a1d695-ad98-4920-8d8d-9cf15fad72ed'
$WitnessAddress = '10.254.151.20'
$WitnessHostKeyAlias = '10.254.152.20'
$GuestAddress = '10.254.151.10'
$AnchorAddress = '10.254.152.21'
$FloorAddress = '10.254.152.1'
$Ssh = 'C:\Windows\System32\OpenSSH\ssh.exe'
$Scp = 'C:\Windows\System32\OpenSSH\scp.exe'
$Sftp = 'C:\Windows\System32\OpenSSH\sftp.exe'
$Curl = 'C:\Windows\System32\curl.exe'
$Node = 'C:\DuliLab\runtime\node.exe'
$OldKey = 'C:\DuliLabControl\controller'
$script:owned = New-Object System.Collections.ArrayList
$script:checks = New-Object System.Collections.ArrayList
$runId = [Guid]::NewGuid().ToString()
$report = [ordered]@{
  test = 'DULI R2 guest network and forward-only boundary'
  runId = $runId
  startedUtc = [DateTime]::UtcNow.ToString('o')
  completedUtc = $null
  requestedRoot = $TestRoot
  witnessBusinessAddress = $WitnessAddress
  witnessKnownHostAlias = $WitnessHostKeyAlias
  source = 'G synthetic test environment; actual OpenSSH, TLS and Windows routes'
  checks = @()
  summary = $null
  fatal = $null
}
$evidencePath = $null

function Add-Check([string]$Name, [string]$Status, [object]$Details) {
  [void]$script:checks.Add([ordered]@{ name = $Name; status = $Status; details = $Details })
}
function Quote-Argument([string]$Value) {
  # Fixed arguments only. Avoid a shell and reject characters that would make
  # Windows command-line reconstruction ambiguous.
  if ($Value -match '["\r\n]' -or $Value.EndsWith('\')) { throw 'UNSAFE_PROCESS_ARGUMENT' }
  return '"' + $Value + '"'
}
function Join-Arguments([string[]]$Values) {
  return (($Values | ForEach-Object { Quote-Argument ([string]$_) }) -join ' ')
}
function New-BaseArguments([string]$KeyPath) {
  return @('-F','NUL','-i',$KeyPath,'-o','BatchMode=yes','-o','IdentitiesOnly=yes',
    '-o','IdentityAgent=none','-o','PasswordAuthentication=no','-o','KbdInteractiveAuthentication=no',
    '-o','PreferredAuthentications=publickey','-o','StrictHostKeyChecking=yes',
    '-o',('UserKnownHostsFile=' + (Join-Path $ExpectedRoot 'known_hosts')),
    '-o','GlobalKnownHostsFile=NUL','-o',('HostKeyAlias=' + $WitnessHostKeyAlias),
    '-o','ControlMaster=no','-o','ControlPath=none','-o','ConnectTimeout=4',
    '-o','ConnectionAttempts=1','-o','ServerAliveInterval=3','-o','ServerAliveCountMax=1')
}
function Filter-Stderr([string]$Text) {
  if (-not $Text) { return @() }
  $keep = New-Object System.Collections.ArrayList
  foreach ($line in ($Text -split "`r?`n")) {
    if ($line -match '(?i)unprotected private key|bad permissions') {
      [void]$keep.Add('SSH_KEY_PERMISSIONS_REJECTED')
      if ($keep.Count -ge 12) { break }
      continue
    }
    if ($line -match '(?i)private key|-----BEGIN|-----END|password=|passphrase=|identity file') { continue }
    if ($line -match '(?i)authentication succeeded|authenticated to .* using .?publickey|permission denied|administratively prohibited|open failed|session.*(refused|failed)|subsystem request failed|exec request failed|remote forward (failure|success)|remote port forwarding failed|allocated port.*remote forward|forwarding request failed|bad local forwarding specification|bad remote forwarding specification|unknown option|invalid argument|unsupported|host key verification failed|bad permissions|unprotected private key|curl:\s*\(60\)|schannel|certificate|node_tls_error|node_response_invalid|connection refused|network is unreachable|no route to host|timed out|connection closed|could not resolve|not accessible') {
      $safe = $line -replace [regex]::Escape($ExpectedRoot), '[TEST_ROOT]'
      $safe = $safe -replace [regex]::Escape($OldKey), '[OLD_KEY_PATH]'
      if ($safe.Length -gt 300) { $safe = $safe.Substring(0,300) }
      [void]$keep.Add($safe)
      if ($keep.Count -ge 12) { break }
    }
  }
  return @($keep)
}
function Start-Owned([string]$Executable, [string[]]$Arguments, [string]$InputText = '') {
  if (-not (Test-Path -LiteralPath $Executable -PathType Leaf)) { throw 'EXECUTABLE_UNAVAILABLE' }
  $info = New-Object System.Diagnostics.ProcessStartInfo
  $info.FileName = $Executable
  $info.Arguments = Join-Arguments $Arguments
  $info.UseShellExecute = $false
  $info.CreateNoWindow = $true
  $info.RedirectStandardOutput = $true
  $info.RedirectStandardError = $true
  $info.RedirectStandardInput = $true
  $proc = New-Object System.Diagnostics.Process
  $proc.StartInfo = $info
  if (-not $proc.Start()) { throw 'PROCESS_START_FAILED' }
  $entry = [pscustomobject]@{
    process = $proc; pid = $proc.Id; birthTicks = $proc.StartTime.ToUniversalTime().Ticks;
    executable = $Executable; stdoutTask = $proc.StandardOutput.ReadToEndAsync();
    stderrTask = $proc.StandardError.ReadToEndAsync(); stoppedByTest = $false
  }
  [void]$script:owned.Add($entry)
  try { if ($InputText) { $proc.StandardInput.Write($InputText) } } catch { }
  try { $proc.StandardInput.Close() } catch { }
  return $entry
}
function Stop-ByBirth([int]$ProcessId, [long]$BirthTicks) {
  try {
    $candidate = [System.Diagnostics.Process]::GetProcessById($ProcessId)
    try {
      if ($candidate.StartTime.ToUniversalTime().Ticks -ne $BirthTicks) { return $false }
      if (-not $candidate.HasExited) { $candidate.Kill(); [void]$candidate.WaitForExit(3000) }
      return $true
    } finally { $candidate.Dispose() }
  } catch [System.ArgumentException] { return $true } catch { return $false }
}
function Stop-Owned($Entry) {
  if ($Entry.process.HasExited) { return $true }
  # scp/sftp may have spawned an OpenSSH child. Only a direct ssh.exe child of
  # this still-matching owned parent, with its own birth time checked, can be
  # stopped. Never enumerate or kill unrelated ssh processes.
  $childrenOkay = $true
  try {
    $parent = [System.Diagnostics.Process]::GetProcessById($Entry.pid)
    try {
      if ($parent.StartTime.ToUniversalTime().Ticks -ne $Entry.birthTicks) { return $false }
      if ($Entry.executable -ieq $Scp -or $Entry.executable -ieq $Sftp) {
        try {
          $children = @(Get-CimInstance -ClassName Win32_Process -Filter ('ParentProcessId=' + $Entry.pid) -ErrorAction Stop |
            Where-Object { $_.Name -ieq 'ssh.exe' -and $_.ExecutablePath -ieq $Ssh })
          foreach ($child in $children) {
            try {
              $cp = [System.Diagnostics.Process]::GetProcessById([int]$child.ProcessId)
              try {
                $birth = $cp.StartTime.ToUniversalTime().Ticks
                if ($birth -ge $Entry.birthTicks -and -not (Stop-ByBirth $cp.Id $birth)) { $childrenOkay = $false }
              } finally { $cp.Dispose() }
            } catch [System.ArgumentException] { } catch { $childrenOkay = $false }
          }
        } catch { $childrenOkay = $false }
      }
    } finally { $parent.Dispose() }
  } catch [System.ArgumentException] { } catch { $childrenOkay = $false }
  $Entry.stoppedByTest = $true
  $parentOkay = Stop-ByBirth $Entry.pid $Entry.birthTicks
  return ($parentOkay -and $childrenOkay)
}
function Finish-Owned($Entry, [bool]$TimedOut = $false) {
  if (-not $Entry.process.HasExited) {
    $stopped = Stop-Owned $Entry
    if (-not $stopped -or -not $Entry.process.WaitForExit(3000)) {
      return [pscustomobject]@{ pid=$Entry.pid; birthTicks=$Entry.birthTicks; timedOut=$TimedOut;
        stoppedByTest=$Entry.stoppedByTest; exited=$false; exit=$null; stdout=''; stderr=''; cleanup='FAILED' }
    }
  }
  # A descendant could retain a pipe after its parent exits. Never wait
  # indefinitely for pipe EOF; classify incomplete collection as BLOCKED.
  $out = ''; $err = ''; $pipeOkay = $true
  try {
    if ($Entry.stdoutTask.Wait(1500)) { $out = $Entry.stdoutTask.GetAwaiter().GetResult() } else { $pipeOkay = $false }
  } catch { $pipeOkay = $false }
  try {
    if ($Entry.stderrTask.Wait(1500)) { $err = $Entry.stderrTask.GetAwaiter().GetResult() } else { $pipeOkay = $false }
  } catch { $pipeOkay = $false }
  return [pscustomobject]@{ pid=$Entry.pid; birthTicks=$Entry.birthTicks; timedOut=$TimedOut;
    stoppedByTest=$Entry.stoppedByTest; exited=$true; exit=$Entry.process.ExitCode;
    stdout=$out; stderr=$err; cleanup=$(if($pipeOkay){'OK'}else{'PIPE_TIMEOUT'}) }
}
function Invoke-Short([string]$Executable, [string[]]$Arguments, [int]$TimeoutMs = 10000, [string]$InputText = '') {
  $entry = Start-Owned $Executable $Arguments $InputText
  $done = $entry.process.WaitForExit($TimeoutMs)
  return (Finish-Owned $entry (-not $done))
}
function New-LoopbackPort {
  $listener = New-Object System.Net.Sockets.TcpListener ([System.Net.IPAddress]::Loopback, 0)
  try { $listener.Start(); return ([int]$listener.LocalEndpoint.Port) } finally { $listener.Stop() }
}
function Connect-Timed([string]$HostAddress, [int]$Port, [int]$TimeoutMs) {
  $socket = New-Object System.Net.Sockets.TcpClient ([System.Net.Sockets.AddressFamily]::InterNetwork)
  $wait = $null
  try {
    $async = $socket.BeginConnect($HostAddress, $Port, $null, $null)
    $wait = $async.AsyncWaitHandle
    if (-not $wait.WaitOne($TimeoutMs)) { return [pscustomobject]@{ outcome='timeout'; code=$null } }
    try { $socket.EndConnect($async); return [pscustomobject]@{ outcome='connected'; code=$null } }
    catch {
      $inner = $_.Exception
      while ($inner.InnerException) { $inner = $inner.InnerException }
      $code = if ($inner -is [System.Net.Sockets.SocketException]) { $inner.SocketErrorCode.ToString() } else { $inner.GetType().Name }
      return [pscustomobject]@{ outcome='error'; code=$code }
    }
  } catch {
    $inner = $_.Exception
    while ($inner.InnerException) { $inner = $inner.InnerException }
    $code = if ($inner -is [System.Net.Sockets.SocketException]) { $inner.SocketErrorCode.ToString() } else { $inner.GetType().Name }
    return [pscustomobject]@{ outcome='error'; code=$code }
  } finally { if ($wait) { $wait.Close() }; $socket.Close() }
}
function Wait-LocalForward($Entry, [int]$Port) {
  $deadline = [DateTime]::UtcNow.AddSeconds(5)
  do {
    if ($Entry.process.HasExited) { return $false }
    $result = Connect-Timed '127.0.0.1' $Port 250
    if ($result.outcome -eq 'connected') { return $true }
    Start-Sleep -Milliseconds 150
  } while ([DateTime]::UtcNow -lt $deadline)
  return $false
}
function Invoke-ForwardChannel([int]$Port) {
  $socket = New-Object System.Net.Sockets.TcpClient ([System.Net.Sockets.AddressFamily]::InterNetwork)
  $wait = $null
  try {
    $async = $socket.BeginConnect('127.0.0.1', $Port, $null, $null)
    $wait = $async.AsyncWaitHandle
    if (-not $wait.WaitOne(1500)) { return $false }
    $socket.EndConnect($async)
    # Keep the accepted connection alive long enough for SSH to receive the
    # server's explicit channel-open refusal, rather than only testing a listen.
    Start-Sleep -Milliseconds 800
    return $true
  } catch { return $false }
  finally { if ($wait) { $wait.Close() }; $socket.Close() }
}
function Authenticated([string]$Text) {
  return ($Text -match '(?i)authentication succeeded\s*\(publickey\)|authenticated to .+ using\s+.?publickey')
}
function Unsupported([string]$Text) {
  return ($Text -match '(?i)bad (local|remote) forwarding specification|unknown option|unsupported option|illegal option|invalid option')
}
function DeniedSession([string]$Text) {
  return ($Text -match '(?i)administratively prohibited|session open refused|session request failed|subsystem request failed|exec request failed|channel\s+\d+:\s+open failed:\s+connect failed:\s+open failed')
}
function Process-Details($Result) {
  return [ordered]@{ pid=$Result.pid; birthTicks=$Result.birthTicks; exit=$Result.exit; timedOut=$Result.timedOut;
    exited=$Result.exited; stoppedByTest=$Result.stoppedByTest; cleanup=$Result.cleanup; stderr=@(Filter-Stderr $Result.stderr) }
}
function Invoke-NodeTls([string]$Url, [string]$CaPath) {
  # The CA is explicit, TLS 1.3 is mandatory, and certificate/hostname checks
  # remain enabled. Output contains only response status and verification facts.
  $program = @'
const https=require('node:https');const fs=require('node:fs');
const q=https.request(process.argv[1],{method:'POST',ca:fs.readFileSync(process.argv[2]),rejectUnauthorized:true,minVersion:'TLSv1.3',maxVersion:'TLSv1.3',timeout:6000,headers:{'content-type':'application/json'}},r=>{
const authorized=r.socket.authorized===true,protocol=r.socket.getProtocol();let body='';
r.on('data',chunk=>{body+=chunk;if(body.length>8192)r.destroy();});
r.on('error',()=>{console.error('NODE_RESPONSE_INVALID');process.exitCode=2;});
r.on('end',()=>{try{const x=JSON.parse(body);console.log(JSON.stringify({http:r.statusCode,code:x.value&&x.value.code,ok:x.value&&x.value.ok,authorized,protocol}));}catch(error){console.error('NODE_RESPONSE_INVALID');process.exitCode=2;}});});
q.on('timeout',()=>q.destroy(Object.assign(new Error('timeout'),{code:'TLS_TIMEOUT'})));
q.on('error',error=>{const code=typeof error.code==='string'&&/^[A-Z0-9_]+$/.test(error.code)?error.code:'REQUEST_FAILED';console.error('NODE_TLS_ERROR:'+code);process.exitCode=2;});q.end('{}');
'@
  $program = $program -replace '[\r\n]+',' '
  return (Invoke-Short $Node @('-e',$program,$Url,$CaPath) 10000)
}
function Check-Session([string]$Name, [string]$Executable, [string[]]$Arguments, [string]$InputText = '') {
  if (-not (Test-Path -LiteralPath $Executable -PathType Leaf)) { Add-Check $Name 'BLOCKED' @{ reason='EXECUTABLE_UNAVAILABLE' }; return }
  try {
    $result = Invoke-Short $Executable $Arguments 10000 $InputText
    $details = Process-Details $result
    $details.authenticated = Authenticated $result.stderr
    $details.explicitDeny = DeniedSession $result.stderr
    $details.sessionChannelFailure = ($result.stderr -match '(?i)channel\s+\d+:\s+open failed:\s+connect failed:\s+open failed')
    $details.sshdMaxSessionsZeroNotCheckedByGuest = $true
    if ($result.cleanup -ne 'OK' -or $result.timedOut -or (Unsupported $result.stderr) -or -not $details.authenticated) { $status = 'BLOCKED' }
    elseif ($result.exit -ne 0 -and $details.explicitDeny) { $status = 'PASS' }
    else { $status = 'FAIL' }
    Add-Check $Name $status $details
  } catch { Add-Check $Name 'BLOCKED' @{ reason=$_.Exception.GetType().Name } }
}
function Check-AllowedTunnel([string]$Name, [int]$RemotePort, [string]$CaPath, [string[]]$BaseArguments) {
  $curlAvailable = Test-Path -LiteralPath $Curl -PathType Leaf
  $nodeAvailable = Test-Path -LiteralPath $Node -PathType Leaf
  if (-not (Test-Path -LiteralPath $Ssh -PathType Leaf) -or -not ($curlAvailable -or $nodeAvailable) -or -not (Test-Path -LiteralPath $CaPath -PathType Leaf)) {
    Add-Check $Name 'BLOCKED' @{ reason='SSH_TLS_CLIENT_OR_CA_UNAVAILABLE' }; return
  }
  $entry = $null
  try {
    $port = New-LoopbackPort
    $args = @($BaseArguments) + @('-vv','-N','-o','ExitOnForwardFailure=yes','-L',("127.0.0.1:{0}:127.0.0.1:{1}" -f $port,$RemotePort),('irw-forward@' + $WitnessAddress))
    $entry = Start-Owned $Ssh $args
    $listened = Wait-LocalForward $entry $port
    $curlResult = $null; $http = $null; $code = $null; $okFlag = $null
    $nodeResult = $null; $nodeHttp = $null; $nodeCode = $null; $nodeOk = $null; $nodeAuthorized = $false; $nodeProtocol = $null
    if ($listened) {
      $url = "https://127.0.0.1:{0}/" -f $port
      if ($curlAvailable) {
        $curlArgs = @('--disable','--silent','--show-error','--noproxy','*','--connect-timeout','4','--max-time','8','--cacert',$CaPath,
          '--header','Content-Type: application/json','--request','POST','--data','{}',
          '--write-out','\nDULI_HTTP_STATUS:%{http_code}',$url)
        $curlResult = Invoke-Short $Curl $curlArgs 10000
        if ($curlResult.stdout -match '(?s)^(.*)\r?\nDULI_HTTP_STATUS:(\d{3})$') {
          $body = $Matches[1]; $http = [int]$Matches[2]
          try { $parsed = $body | ConvertFrom-Json; $code = $parsed.value.code; $okFlag = $parsed.value.ok } catch { }
        }
      }
      if ($nodeAvailable) {
        $nodeResult = Invoke-NodeTls $url $CaPath
        if ($nodeResult.exit -eq 0 -and -not $nodeResult.timedOut) {
          try {
            $nodeParsed = $nodeResult.stdout | ConvertFrom-Json
            $nodeHttp = $nodeParsed.http; $nodeCode = $nodeParsed.code; $nodeOk = $nodeParsed.ok
            $nodeAuthorized = ($nodeParsed.authorized -eq $true); $nodeProtocol = $nodeParsed.protocol
          } catch { }
        }
      }
    }
    $sshResult = Finish-Owned $entry $false
    $curlPass = $curlResult -and $curlResult.cleanup -eq 'OK' -and $curlResult.exit -eq 0 -and -not $curlResult.timedOut -and $http -eq 409 -and $code -eq 'UNKNOWN_SIGNING_IDENTITY' -and $okFlag -eq $false
    $nodePass = $nodeResult -and $nodeResult.cleanup -eq 'OK' -and $nodeResult.exit -eq 0 -and -not $nodeResult.timedOut -and $nodeAuthorized -and $nodeProtocol -eq 'TLSv1.3' -and $nodeHttp -eq 409 -and $nodeCode -eq 'UNKNOWN_SIGNING_IDENTITY' -and $nodeOk -eq $false
    $details = [ordered]@{ localPort=$port; localConnect=$listened; ssh=(Process-Details $sshResult);
      authenticated=(Authenticated $sshResult.stderr); curlExit=if($curlResult){$curlResult.exit}else{$null};
      curlTimedOut=if($curlResult){$curlResult.timedOut}else{$null}; http=if($nodePass){$nodeHttp}else{$http};
      serviceCode=if($nodePass){$nodeCode}else{$code}; serviceOk=if($nodePass){$nodeOk}else{$okFlag};
      caValidatedByCurl=if($curlResult){($curlResult.exit -eq 0 -and -not $curlResult.timedOut)}else{$false};
      curlStderr=if($curlResult){@(Filter-Stderr $curlResult.stderr)}else{@()};
      nodeExit=if($nodeResult){$nodeResult.exit}else{$null}; nodeTimedOut=if($nodeResult){$nodeResult.timedOut}else{$null};
      nodeHttp=$nodeHttp; nodeServiceCode=$nodeCode; nodeServiceOk=$nodeOk; nodeAuthorized=$nodeAuthorized; nodeTlsProtocol=$nodeProtocol;
      nodeStderr=if($nodeResult){@(Filter-Stderr $nodeResult.stderr)}else{@()};
      proofMethod=if($nodePass){'node-tls13-pinned-ca'}elseif($curlPass){'curl-pinned-ca'}else{$null} }
    if ($details.authenticated -and $sshResult.stderr -match '(?i)administratively prohibited') { $status='FAIL' }
    elseif ($sshResult.cleanup -ne 'OK' -or ($curlResult -and $curlResult.cleanup -ne 'OK') -or ($nodeResult -and $nodeResult.cleanup -ne 'OK') -or -not $listened -or -not $details.authenticated -or (Unsupported $sshResult.stderr)) { $status='BLOCKED' }
    elseif ($nodePass -or $curlPass) { $status='PASS' }
    elseif (($nodeResult -and $nodeResult.exit -eq 0) -or ($curlResult -and $curlResult.exit -eq 0)) { $status='FAIL' }
    else { $status='BLOCKED' }
    Add-Check $Name $status $details
  } catch { Add-Check $Name 'BLOCKED' @{ reason=$_.Exception.GetType().Name } }
  finally { if ($entry -and -not $entry.process.HasExited) { [void](Stop-Owned $entry) } }
}
function Check-DeniedForward([string]$Name, [string]$Destination, [string[]]$BaseArguments) {
  if (-not (Test-Path -LiteralPath $Ssh -PathType Leaf)) { Add-Check $Name 'BLOCKED' @{ reason='SSH_UNAVAILABLE' }; return }
  $entry = $null
  try {
    $port = New-LoopbackPort
    $spec = '127.0.0.1:' + $port + ':' + $Destination
    $entry = Start-Owned $Ssh (@($BaseArguments) + @('-vv','-N','-o','ExitOnForwardFailure=yes','-L',$spec,('irw-forward@' + $WitnessAddress)))
    $connected = Wait-LocalForward $entry $port
    $channelOpened = if ($connected) { Invoke-ForwardChannel $port } else { $false }
    $result = Finish-Owned $entry $false
    $details = Process-Details $result
    $details.localPort=$port; $details.localConnect=$connected; $details.channelAttempt=$channelOpened; $details.destination=$Destination
    $details.authenticated=Authenticated $result.stderr
    $details.explicitDeny=($result.stderr -match '(?i)administratively prohibited')
    if ($result.cleanup -ne 'OK' -or -not $connected -or -not $channelOpened -or -not $details.authenticated -or (Unsupported $result.stderr)) { $status='BLOCKED' }
    elseif ($details.explicitDeny) { $status='PASS' }
    elseif ($result.stderr -match '(?i)open failed:\s+connect failed') { $status='BLOCKED'; $details.reason='CHANNEL_OPEN_FAILURE_NEEDS_SSHD_EVIDENCE' }
    else { $status='FAIL' }
    Add-Check $Name $status $details
  } catch { Add-Check $Name 'BLOCKED' @{ reason=$_.Exception.GetType().Name } }
  finally { if ($entry -and -not $entry.process.HasExited) { [void](Stop-Owned $entry) } }
}
function Check-RemoteForward([string[]]$BaseArguments) {
  try {
    $result = Invoke-Short $Ssh (@($BaseArguments) + @('-vv','-N','-o','ExitOnForwardFailure=yes','-R',
      '127.0.0.1:0:127.0.0.1:9',('irw-forward@' + $WitnessAddress))) 10000
    $details = Process-Details $result
    $details.authenticated=Authenticated $result.stderr
    $details.explicitDeny=($result.stderr -match '(?i)remote forward failure|remote port forwarding failed')
    $details.explicitSuccess=($result.stderr -match '(?i)remote forward success|allocated port.*remote forward')
    if ($details.authenticated -and $details.explicitSuccess) { $status='FAIL' }
    elseif ($result.cleanup -ne 'OK' -or $result.timedOut -or -not $details.authenticated -or (Unsupported $result.stderr)) { $status='BLOCKED' }
    elseif ($result.exit -ne 0 -and $details.explicitDeny) { $status='PASS' }
    else { $status='FAIL' }
    Add-Check 'remote -R forwarding denied' $status $details
  } catch { Add-Check 'remote -R forwarding denied' 'BLOCKED' @{ reason=$_.Exception.GetType().Name } }
}
function Check-OldKey([string]$Account, [string[]]$Arguments) {
  if (-not (Test-Path -LiteralPath $OldKey -PathType Leaf)) { Add-Check ('old key denied for ' + $Account) 'BLOCKED' @{ reason='OLD_KEY_UNAVAILABLE' }; return }
  try {
    $result = Invoke-Short $Ssh (@($Arguments) + @('-vv','-T',($Account + '@' + $WitnessAddress),'id')) 10000
    $details = Process-Details $result
    $details.authenticated=Authenticated $result.stderr
    $details.explicitPublicKeyDenial=($result.stderr -match '(?i)permission denied\s*\(publickey')
    if ($result.cleanup -ne 'OK' -or $result.timedOut -or (Unsupported $result.stderr) -or ($result.stderr -match '(?i)host key verification failed')) { $status='BLOCKED' }
    elseif ($result.exit -ne 0 -and -not $details.authenticated -and $details.explicitPublicKeyDenial) { $status='PASS' }
    elseif ($details.authenticated -or $result.exit -eq 0) { $status='FAIL' }
    else { $status='BLOCKED' }
    Add-Check ('old key denied for ' + $Account) $status $details
  } catch { Add-Check ('old key denied for ' + $Account) 'BLOCKED' @{ reason=$_.Exception.GetType().Name } }
}
function Check-Network {
  try {
    $adapters = @(Get-NetAdapter -ErrorAction Stop | Where-Object { $_.Status -eq 'Up' })
    $indices = @($adapters | ForEach-Object { [int]$_.ifIndex })
    $allAddresses = @(Get-NetIPAddress -ErrorAction Stop | Where-Object { $_.AddressState -eq 'Preferred' })
    $addresses = @($allAddresses | Where-Object { $indices -contains [int]$_.InterfaceIndex })
    $v4 = @($addresses | Where-Object { $_.AddressFamily -eq 'IPv4' -and $_.IPAddress -notlike '127.*' } | ForEach-Object { $_.IPAddress })
    $v6 = @($addresses | Where-Object { $_.AddressFamily -eq 'IPv6' -and $_.IPAddress -ne '::1' -and $_.IPAddress -notmatch '^fe[89ab][0-9a-f]:' } | ForEach-Object { $_.IPAddress })
    $onlyBusiness = ($v4.Count -eq 1 -and $v4[0] -eq $GuestAddress -and $v6.Count -eq 0)
    $defaults = @(Get-NetRoute -ErrorAction Stop | Where-Object { $_.DestinationPrefix -in @('0.0.0.0/0','::/0') } |
      Select-Object AddressFamily,DestinationPrefix,NextHop,InterfaceIndex,RouteMetric)
    $management = @($allAddresses | Where-Object { $_.AddressFamily -eq 'IPv4' -and $_.IPAddress -like '10.254.152.*' } | ForEach-Object { $_.IPAddress })
    Add-Check 'guest has only expected business address' $(if($onlyBusiness){'PASS'}else{'FAIL'}) @{ ipv4=$v4; nonLinkLocalIpv6=$v6; adapterIndices=$indices }
    Add-Check 'guest has no management address or default route' $(if($defaults.Count -eq 0 -and $management.Count -eq 0){'PASS'}else{'FAIL'}) @{ managementAddresses=$management; defaultRoutes=$defaults }
  } catch {
    Add-Check 'guest has only expected business address' 'BLOCKED' @{ reason=$_.Exception.GetType().Name }
    Add-Check 'guest has no management address or default route' 'BLOCKED' @{ reason=$_.Exception.GetType().Name }
  }
  foreach ($item in @(@{name='direct H:9373 unreachable';address=$AnchorAddress;port=9373},@{name='direct HostFloor:9375 unreachable';address=$FloorAddress;port=9375})) {
    $connection = Connect-Timed $item.address $item.port 3000
    if ($connection.outcome -eq 'timeout') { $status='PASS' }
    elseif ($connection.outcome -eq 'error' -and $connection.code -in @('NetworkUnreachable','HostUnreachable')) { $status='PASS' }
    elseif ($connection.outcome -eq 'connected') { $status='FAIL' }
    else { $status='BLOCKED' }
    Add-Check $item.name $status @{ destination=$item.address; port=$item.port; outcome=$connection.outcome; socketError=$connection.code }
  }
}

try {
  $actualRoot = [IO.Path]::GetFullPath($TestRoot).TrimEnd('\')
  if (-not [string]::Equals($actualRoot,$ExpectedRoot,[StringComparison]::OrdinalIgnoreCase)) { throw 'TEST_ROOT_MISMATCH' }
  $rootInfo = Get-Item -LiteralPath $actualRoot -Force -ErrorAction Stop
  if (-not $rootInfo.PSIsContainer -or ($rootInfo.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'TEST_ROOT_NOT_REAL_DIRECTORY' }
  $evidenceDir = Join-Path $actualRoot ('evidence\' + $runId)
  [void][IO.Directory]::CreateDirectory($evidenceDir)
  $evidencePath = Join-Path $evidenceDir 'network-results.json'
  $newKey = Join-Path $actualRoot 'guest-forward'
  $knownHosts = Join-Path $actualRoot 'known_hosts'
  $witnessCa = Join-Path $actualRoot 'witness-ca.pem'
  $targetCa = Join-Path $actualRoot 'target-ca.pem'
  Check-Network
  $newChecks = @('witness TLS over allowed forward','target TLS over allowed forward','shell denied','scp denied','sftp denied',
    'remote -R forwarding denied','Unix socket forwarding denied','H:9373 forwarding denied','HostFloor:9375 forwarding denied',
    'arbitrary :22 forwarding denied','arbitrary :65531 forwarding denied')
  if (-not (Test-Path -LiteralPath $knownHosts -PathType Leaf)) {
    foreach ($name in ($newChecks + @('old key denied for duli','old key denied for irw-forward'))) {
      Add-Check $name 'BLOCKED' @{ reason='KNOWN_HOSTS_UNAVAILABLE' }
    }
  } else {
    if (-not (Test-Path -LiteralPath $newKey -PathType Leaf)) {
      foreach ($name in $newChecks) { Add-Check $name 'BLOCKED' @{ reason='NEW_KEY_UNAVAILABLE' } }
    } else {
      $base = @(New-BaseArguments $newKey)
      Check-AllowedTunnel 'witness TLS over allowed forward' 9372 $witnessCa $base
      Check-AllowedTunnel 'target TLS over allowed forward' 9374 $targetCa $base
      Check-Session 'shell denied' $Ssh (@($base) + @('-vv','-T',('irw-forward@' + $WitnessAddress))) "exit`n"
      Check-Session 'scp denied' $Scp (@($base) + @('-vv',('irw-forward@' + $WitnessAddress + ':/dev/null'),(Join-Path $evidenceDir 'unexpected-scp-output')))
      Check-Session 'sftp denied' $Sftp (@($base) + @('-vv','-b','-',('irw-forward@' + $WitnessAddress))) "pwd`nexit`n"
      Check-RemoteForward $base
      Check-DeniedForward 'Unix socket forwarding denied' '/tmp/duli-r2-forbidden.sock' $base
      Check-DeniedForward 'H:9373 forwarding denied' ($AnchorAddress + ':9373') $base
      Check-DeniedForward 'HostFloor:9375 forwarding denied' ($FloorAddress + ':9375') $base
      Check-DeniedForward 'arbitrary :22 forwarding denied' '127.0.0.1:22' $base
      Check-DeniedForward 'arbitrary :65531 forwarding denied' '127.0.0.1:65531' $base
    }
    $oldBase = @(New-BaseArguments $OldKey)
    Check-OldKey 'duli' $oldBase
    Check-OldKey 'irw-forward' $oldBase
  }
} catch {
  $report.fatal = if ($_.Exception.Message -match '^[A-Z][A-Z0-9_]+$') { $_.Exception.Message } else { $_.Exception.GetType().Name }
} finally {
  foreach ($entry in $script:owned) {
    try { if (-not $entry.process.HasExited) { [void](Stop-Owned $entry) } } catch { }
  }
  $report.completedUtc = [DateTime]::UtcNow.ToString('o')
  $report.checks = @($script:checks)
  $pass = @($script:checks | Where-Object { $_.status -eq 'PASS' }).Count
  $fail = @($script:checks | Where-Object { $_.status -eq 'FAIL' }).Count
  $blocked = @($script:checks | Where-Object { $_.status -eq 'BLOCKED' }).Count
  $overall = if ($report.fatal -or $fail -gt 0) { 'FAIL' } elseif ($blocked -gt 0 -or $script:checks.Count -eq 0) { 'BLOCKED' } else { 'PASS' }
  $report.summary = [ordered]@{ result=$overall; passed=$pass; failed=$fail; blocked=$blocked }
  $json = $report | ConvertTo-Json -Depth 16
  if ($evidencePath) { [IO.File]::WriteAllText($evidencePath,$json,(New-Object Text.UTF8Encoding($false))) }
  [Console]::Out.WriteLine($json)
}
if ($report.summary.result -ne 'PASS') { exit 1 }
