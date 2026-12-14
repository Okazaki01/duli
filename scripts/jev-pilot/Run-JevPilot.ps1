# Windows PowerShell 5.1 and PowerShell 7. Local scoring is the default.
[CmdletBinding()]
param([switch]$Live, [ValidatePattern('^c[0-9]{2}$')][string]$RetryCase)
$ErrorActionPreference = 'Stop'
$pilotRoot = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..\..')).Path
$pilotEntry = Join-Path $PSScriptRoot 'run.mts'
$pilotOwnKey = $false
Push-Location -LiteralPath $pilotRoot
try {
    if ($RetryCase -and !$Live) { throw 'RetryCase is only available with Live.' }
    if ($Live -and [string]::IsNullOrWhiteSpace($env:TYPESAFE_API_KEY)) {
        $protected = Read-Host 'TypeSafe API key (hidden, used for this pilot only)' -AsSecureString
        $ptr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($protected)
        try {
            $env:TYPESAFE_API_KEY = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr)
            $pilotOwnKey = $true
        } finally {
            [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr)
            $protected.Dispose()
        }
    }
    $pilotArgs = @()
    if ($Live) { $pilotArgs += '--live' }
    if ($RetryCase) { $pilotArgs += @('--retry-case', $RetryCase) }
    & node --import tsx $pilotEntry @pilotArgs
    if ($LASTEXITCODE -ne 0) { throw "Pilot stopped. See the roadmap for the recorded status (exit $LASTEXITCODE)." }
} finally {
    if ($pilotOwnKey) { [Environment]::SetEnvironmentVariable('TYPESAFE_API_KEY', $null, 'Process') }
    Pop-Location
}
