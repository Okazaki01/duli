# Install the pinned classroom in the current Windows user's Duli home.
$ErrorActionPreference = 'Stop'
$runtime = Join-Path ([Environment]::GetFolderPath('UserProfile')) '.duli\runtimes\deeptutor-1.7.4'
$python = Join-Path $runtime 'Scripts\python.exe'
$uv = Get-Command uv -ErrorAction SilentlyContinue
if (!$uv) { $uv = Get-Command uv.exe -ErrorAction SilentlyContinue }
if ($uv) {
    if (!(Test-Path -LiteralPath $python)) {
        & $uv.Source venv --python 3.12 $runtime
        if ($LASTEXITCODE -ne 0) { throw 'Python 3.12 environment creation failed.' }
    }
    & $uv.Source pip install --python $python 'deeptutor[server]==1.7.4'
} else {
    if (!(Test-Path -LiteralPath $python)) {
        $py = Get-Command py -ErrorAction SilentlyContinue
        if (!$py) { throw 'Install Python 3.12 with py launcher, or install uv, then run this file again.' }
        & $py.Source -3.12 -m venv $runtime
        if ($LASTEXITCODE -ne 0) { throw 'Python 3.12 environment creation failed.' }
    }
    & $python -m pip install 'deeptutor[server]==1.7.4'
}
if ($LASTEXITCODE -ne 0) { throw 'DeepTutor classroom installation did not finish.' }
& $python -c "from importlib.metadata import version; assert version('deeptutor') == version('deeptutor-server') == '1.7.4'; print('DeepTutor 1.7.4 ready')"
if ($LASTEXITCODE -ne 0) { throw 'DeepTutor version check failed.' }
Write-Output $runtime
