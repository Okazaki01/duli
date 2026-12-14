param(
    [string]$NativeDll,
    [string]$GuiDll
)
$ErrorActionPreference = 'Stop'
$root = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '../../..')).Path
Set-Location -LiteralPath $root
$task = Join-Path $root 'work/tasks/duli-p1311-r4c'
$probe = Join-Path $task 'tmp/probe/R4cComputeProbe.dll'
$probeObj = (Join-Path $task 'tmp/probe-obj').Replace('\', '/') + '/'
$probeOutput = (Join-Path $task 'tmp/probe').Replace('\', '/') + '/'
$logs = Join-Path $task 'logs'
$evidence = Join-Path $task 'evidence'
New-Item -ItemType Directory -Force -Path $logs, $evidence | Out-Null
if (-not $NativeDll) { $NativeDll = Join-Path $task 'tmp/native/Duli.ProtectedRuntime.dll' }
if (-not $GuiDll) { $GuiDll = Join-Path $task 'cache/gui-proof/bin/Duli.ProtectedRuntime/release/Duli.ProtectedRuntime.dll' }
foreach ($file in @($NativeDll, $GuiDll)) {
    if (-not (Test-Path -LiteralPath $file -PathType Leaf)) { throw "Native build missing: $file" }
}
& dotnet build 'tests/fixtures/r4c-compute-probe/R4cComputeProbe.csproj' -c Release "-p:BaseIntermediateOutputPath=$probeObj" "-p:OutputPath=$probeOutput" 2>&1 | Tee-Object -FilePath (Join-Path $logs 'compute-probe-build.log')
if ($LASTEXITCODE -ne 0) { throw 'Probe build failed' }
& dotnet $probe 2>&1 | Tee-Object -FilePath (Join-Path $logs 'compute-probe-unit.log')
if ($LASTEXITCODE -ne 0) { throw 'Probe unit checks failed' }
$gateFailures = @()
foreach ($case in @(
    @('--job-production', $NativeDll, 'production-start.log'),
    @('--job-apphost', $NativeDll, 'apphost-start.log'),
    @('--job-gui', $GuiDll, 'gui-apphost-start.log')
)) {
    & dotnet $probe $case[0] $case[1] $evidence 2>&1 | Tee-Object -FilePath (Join-Path $logs $case[2])
    if ($LASTEXITCODE -eq 2) { $gateFailures += $case[0] }
    elseif ($LASTEXITCODE -ne 0) { throw "Probe execution failed: $($case[0])" }
}
if ($gateFailures.Count -gt 0) {
    Write-Output ("Strict two-process check failed: " + ($gateFailures -join ', '))
    exit 2
}
