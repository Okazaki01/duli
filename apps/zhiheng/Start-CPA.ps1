param([switch]$NoBrowser)
$ErrorActionPreference = 'Stop'
$projectDir = $PSScriptRoot
$runtimeNode = Join-Path $env:USERPROFILE '.cache\codex-runtimes\codex-primary-runtime\dependencies\node\bin\node.exe'
$nodeCommand = Get-Command node -ErrorAction SilentlyContinue
$nodePath = if (Test-Path -LiteralPath $runtimeNode) { $runtimeNode } elseif ($nodeCommand) { $nodeCommand.Source } else { throw 'Node.js 24 or newer is required.' }
$entryPath = Join-Path $projectDir 'node_modules\tsx\package.json'
$serverPath = Join-Path $projectDir 'server\index.ts'
if (!(Test-Path -LiteralPath $entryPath) -or !(Test-Path -LiteralPath (Join-Path $projectDir 'dist\index.html'))) { throw 'Install dependencies and build first: pnpm install; pnpm build' }
$localDir = Join-Path $projectDir '.local'
New-Item -ItemType Directory -Force -Path $localDir | Out-Null
$env:CPA_DATA_DIR = $localDir
$env:PORT = '4317'
$url = 'http://127.0.0.1:4317'
$health = $null
try { $health = Invoke-RestMethod -Uri ($url + '/api/health') -TimeoutSec 2 } catch {}
if ($health -and $health.app -eq 'zhiheng-cpa') { if (!$NoBrowser) { Start-Process $url }; exit 0 }
if ($health) { throw 'Port 4317 is in use by another application. Nothing has been stopped.' }
$serverProcess = Start-Process -FilePath $nodePath -ArgumentList @('--import', 'tsx', ('"' + $serverPath + '"')) -WorkingDirectory $projectDir -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $localDir 'server.log') -RedirectStandardError (Join-Path $localDir 'server-error.log')
$serverProcess.Id | Set-Content -LiteralPath (Join-Path $localDir 'server.pid')
for ($attempt = 0; $attempt -lt 30; $attempt++) {
  Start-Sleep -Milliseconds 300
  try { $health = Invoke-RestMethod -Uri ($url + '/api/health') -TimeoutSec 1 } catch { $health = $null }
  if ($health -and $health.app -eq 'zhiheng-cpa') { if (!$NoBrowser) { Start-Process $url }; Write-Output 'CPA learning workspace is running at http://127.0.0.1:4317'; exit 0 }
  if ($serverProcess.HasExited) { throw 'Startup failed. See .local/server-error.log.' }
}
throw 'Startup timed out. See .local/server-error.log.'
