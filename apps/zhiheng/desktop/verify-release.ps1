param([string]$Directory = $PSScriptRoot)
$ErrorActionPreference = 'Stop'
try {
    $releaseRoot = (Resolve-Path -LiteralPath $Directory).ProviderPath
    $manifestPath = Join-Path $releaseRoot 'release-files.json'
    $manifestFile = Get-Item -LiteralPath $manifestPath
    if ($manifestFile.Length -gt 1048576) { throw '校验清单超过支持大小。' }
    $manifest = Get-Content -LiteralPath $manifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($manifest.schemaVersion -ne 1 -or $manifest.channel -ne 'internal-preview') { throw '校验清单格式不受支持。' }
    if (!$manifest.files -or $manifest.files.Count -gt 50) { throw '校验清单的文件数量不正确。' }
    $seen = @{}
    foreach ($entry in $manifest.files) {
        $name = [string]$entry.path
        if ($name -notmatch '^[^\\/:]+$' -or $name -in @('.', '..') -or $name -match '[. ]$') { throw '校验清单包含不支持的路径。' }
        if ($seen.ContainsKey($name)) { throw '校验清单包含重复文件。' }
        $seen[$name] = $true
        if ([string]$entry.sha256 -notmatch '^[a-fA-F0-9]{64}$') { throw '校验清单包含无效摘要。' }
        $file = Get-Item -LiteralPath (Join-Path $releaseRoot $name)
        if ($file.PSIsContainer -or ($file.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw '请使用发行目录中的原始文件进行校验。' }
        $stream = [IO.File]::Open($file.FullName, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read)
        $hasher = [Security.Cryptography.SHA256]::Create()
        try {
            if ($stream.Length -ne $entry.bytes) { throw ('文件大小不一致，请重新取得完整发行包。文件为 ' + $name) }
            $actualHash = [BitConverter]::ToString($hasher.ComputeHash($stream)).Replace('-', '')
            if ($actualHash -ne $entry.sha256) { throw ('文件校验失败，请重新取得完整发行包。文件为 ' + $name) }
        } finally { $hasher.Dispose(); $stream.Dispose() }
        Write-Host ('通过  ' + $name)
    }
    Write-Host ('独砺 ' + $manifest.version + ' 文件完整性校验通过。')
    Write-Host '请从你确认的来源取得程序和清单。发布者身份签名由正式发行流程提供。'
    exit 0
} catch {
    Write-Host ('校验未通过。' + $_.Exception.Message) -ForegroundColor Red
    exit 1
}
