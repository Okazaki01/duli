param(
    [ValidateSet('backup','verify','drill','key-setup','portable','import','import-drill')][string]$Action = 'backup',
    [string]$WorkspaceRoot, [string]$BackupRoot, [string]$KeyDirectory,
    [string]$KeyFile, [string]$SourceDirectory, [string]$DestinationDirectory
)
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$lock = $null
function Select-RecoveryFolder([string]$Description, [string]$InitialPath) {
    Add-Type -AssemblyName System.Windows.Forms
    $dialog = [System.Windows.Forms.FolderBrowserDialog]::new()
    $dialog.Description = $Description
    $dialog.ShowNewFolderButton = $true
    if ($InitialPath) { $dialog.SelectedPath = $InitialPath }
    try {
        if ($dialog.ShowDialog() -ne [System.Windows.Forms.DialogResult]::OK) { throw 'USER_CANCELLED' }
        return $dialog.SelectedPath
    } finally { $dialog.Dispose() }
}
function Select-RecoveryKey {
    Add-Type -AssemblyName System.Windows.Forms
    $dialog = [System.Windows.Forms.OpenFileDialog]::new()
    $dialog.Title = '选择你独立保管的独砺恢复密钥'
    $dialog.Filter = '独砺恢复密钥 (*.duli-key)|*.duli-key'
    $dialog.CheckFileExists = $true
    try {
        if ($dialog.ShowDialog() -ne [System.Windows.Forms.DialogResult]::OK) { throw 'USER_CANCELLED' }
        return $dialog.FileName
    } finally { $dialog.Dispose() }
}
try {
    if (-not $WorkspaceRoot) {
        $candidate = $PSScriptRoot
        while ($candidate) {
            if (Test-Path -LiteralPath (Join-Path $candidate '软件本体（成品）') -PathType Container) { $WorkspaceRoot = $candidate; break }
            $parent = Split-Path $candidate -Parent
            if ($parent -eq $candidate) { break }
            $candidate = $parent
        }
    }
    $bundledRuntime = Join-Path $PSScriptRoot 'runtime\node.exe'
    $electronRuntime = $false
    if (Test-Path -LiteralPath $bundledRuntime -PathType Leaf) {
        $runtimeLock = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'node-runtime.lock.json') -Raw | ConvertFrom-Json
        $actualHash = (Get-FileHash -LiteralPath $bundledRuntime -Algorithm SHA256).Hash.ToLowerInvariant()
        if ($actualHash -ne $runtimeLock.sha256) { throw 'RUNTIME_HASH_MISMATCH' }
        $runtime = $bundledRuntime
    } elseif ($WorkspaceRoot) {
        $runtime = Join-Path $WorkspaceRoot '软件本体（成品）\独砺-0.45.0-易用性优化\win-unpacked\独砺.exe'
        if (-not (Test-Path -LiteralPath $runtime -PathType Leaf)) { throw 'RUNTIME_MISSING' }
        $electronRuntime = $true
    } else { throw 'RUNTIME_MISSING' }

    if ($WorkspaceRoot) {
        if (-not $BackupRoot) { $BackupRoot = Join-Path $WorkspaceRoot '文件备份区\服务器恢复包' }
        $workRoot = Join-Path $WorkspaceRoot 'work\tasks\duli-server-recovery\tmp'
    } else {
        $userRoot = Join-Path $env:LOCALAPPDATA 'DuliRecovery'
        if (-not $BackupRoot) { $BackupRoot = Join-Path $userRoot 'backups' }
        $workRoot = Join-Path $userRoot 'work'
    }
    if ($Action -eq 'key-setup' -and -not $KeyDirectory) {
        $KeyDirectory = Select-RecoveryFolder '选择恢复密钥保管文件夹，建议使用独立数据盘或 U 盘。' ''
    }
    if ($Action -in @('import','import-drill')) {
        if (-not $KeyFile) { $KeyFile = Select-RecoveryKey }
        if (-not $SourceDirectory) { $SourceDirectory = Select-RecoveryFolder '选择完整的独砺备份文件夹，文件夹名称应为备份编号。' '' }
        if (-not $DestinationDirectory) { $DestinationDirectory = Select-RecoveryFolder '选择存放导入副本的位置，工具将在其中创建独砺导入备份文件夹。' $BackupRoot }
        $operationRoot = $BackupRoot
    } else { $operationRoot = $BackupRoot }

    if ($Action -notin @('import','import-drill')) { New-Item -ItemType Directory -Path $operationRoot -Force | Out-Null }
    New-Item -ItemType Directory -Path $workRoot -Force | Out-Null
    if ($WorkspaceRoot) {
        $taskMetadata = Join-Path (Split-Path $workRoot -Parent) '.task.json'
        if (-not (Test-Path -LiteralPath $taskMetadata)) {
            $metadata = @{ schema_version = 1; id = 'duli-server-recovery'; status = 'active'; created_at = [DateTimeOffset]::UtcNow.ToString('o'); purpose = '服务器恢复工具运行记录' } | ConvertTo-Json
            [System.IO.File]::WriteAllText($taskMetadata,$metadata,[System.Text.UTF8Encoding]::new($false))
        }
    }
    if ($Action -in @('import','import-drill')) {
        $hashAlgorithm = [Security.Cryptography.SHA256]::Create()
        try { $lockHash = [BitConverter]::ToString($hashAlgorithm.ComputeHash([Text.Encoding]::UTF8.GetBytes([IO.Path]::GetFullPath($DestinationDirectory).ToLowerInvariant()))).Replace('-','') }
        finally { $hashAlgorithm.Dispose() }
        $lockPath = Join-Path $workRoot ('import-'+$lockHash+'.lock')
    } else { $lockPath = Join-Path $operationRoot 'operation.lock' }
    $lock = [System.IO.File]::Open($lockPath,[System.IO.FileMode]::OpenOrCreate,[System.IO.FileAccess]::ReadWrite,[System.IO.FileShare]::None)
    $options = @{ keyDirectory = $KeyDirectory; keyFile = $KeyFile; sourceDirectory = $SourceDirectory; destinationDirectory = $DestinationDirectory } | ConvertTo-Json -Compress
    $encodedOptions = [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($options))
    $start = [System.Diagnostics.ProcessStartInfo]::new()
    $start.FileName = $runtime
    $start.Arguments = '"{0}" "{1}" "{2}" "{3}" "{4}"' -f (Join-Path $PSScriptRoot 'cli.mjs'),$Action,$operationRoot,$workRoot,$encodedOptions
    $start.UseShellExecute = $false
    $start.CreateNoWindow = $true
    $start.RedirectStandardOutput = $true
    $start.RedirectStandardError = $true
    $start.StandardOutputEncoding = [System.Text.UTF8Encoding]::new($false)
    $start.StandardErrorEncoding = [System.Text.UTF8Encoding]::new($false)
    if ($electronRuntime) { $start.EnvironmentVariables['ELECTRON_RUN_AS_NODE'] = '1' }
    $child = [System.Diagnostics.Process]::Start($start)
    $errorTask = $child.StandardError.ReadToEndAsync()
    while ($null -ne ($line = $child.StandardOutput.ReadLine())) { Write-Host $line }
    $child.WaitForExit()
    $errorText = $errorTask.GetAwaiter().GetResult()
    if ($errorText) { Write-Host $errorText }
    if ($child.ExitCode -ne 0) { throw 'RECOVERY_FAILED' }
} catch {
    if ($_.Exception.Message -eq 'USER_CANCELLED') { Write-Host '已取消，当前备份保留。'; exit 0 }
    if ($_.Exception.Message -eq 'RUNTIME_MISSING') { Write-Host '工具包缺少运行文件，请完整复制整个服务器恢复工具文件夹。'; exit 1 }
    if ($_.Exception.Message -eq 'RUNTIME_HASH_MISMATCH') { Write-Host '运行文件校验未通过，请重新复制完整工具包。'; exit 1 }
    Write-Host '本次操作未完成。请查看上方提示；若另一个备份或演练窗口正在运行，请等待它结束。'
    exit 1
} finally { if ($lock) { $lock.Dispose() } }
