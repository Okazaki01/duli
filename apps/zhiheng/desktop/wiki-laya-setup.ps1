# Prepare a private, reusable CPU runtime and the fixed public Laya checkpoint.
$ErrorActionPreference = 'Stop'
$profileDir = [Environment]::GetFolderPath('UserProfile')
$runtime = Join-Path $profileDir '.duli\runtimes\wiki-laya'
$model = Join-Path $profileDir '.duli\models\laya-multilingual\7888aeecb5e80bfde9952292c18de28e974eabc4'
$python = Join-Path $runtime 'Scripts\python.exe'
$base = Join-Path $runtime 'python-base'
$temp = Join-Path $runtime 'tmp'
$repoRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..\..'))
$pilot = Join-Path $repoRoot 'work\tasks\duli-jev-pilot-20261122\laya-local'
$pilotModel = Join-Path $pilot 'cache'
$pilotDeps = Join-Path $pilot 'deps'

function Require-Success([string]$message) {
    if ($LASTEXITCODE -ne 0) { throw $message }
}

function Test-Runtime {
    if (!(Test-Path -LiteralPath $python)) { return $false }
    $check = @'
import laya, torch, transformers, tokenizers, safetensors, huggingface_hub
assert laya.__version__ == '0.5.2'
assert transformers.__version__ == '5.17.0'
assert tokenizers.__version__ == '0.23.1'
assert safetensors.__version__ == '0.8.0'
assert huggingface_hub.__version__ == '1.7.1'
assert torch.__version__.split('+')[0] == '2.12.0' and torch.version.cuda is None
import transformers.utils, transformers.utils.import_utils
transformers.utils.is_torchaudio_available = lambda: False
transformers.utils.import_utils.is_torchaudio_available = lambda: False
from transformers.models.modernbert.modeling_modernbert import ModernBertModel
from laya.common import build_sequence
print('Local Laya runtime ready')
'@
    $check | & $python -I - | Out-Host
    return $LASTEXITCODE -eq 0
}

$runtimeExists = Test-Path -LiteralPath $runtime
if ($runtimeExists -and !(Test-Path -LiteralPath $python)) {
    throw 'The dedicated wiki-laya runtime exists but is incomplete; inspect it before retrying.'
}
if (!$runtimeExists) {
    New-Item -ItemType Directory -Force -Path $runtime,$temp | Out-Null
    $sourcePython = $null
    $py = Get-Command py.exe -ErrorAction SilentlyContinue
    if ($py) {
        $candidate = @(& $py.Source -3.10 -c 'import sys; print(sys.executable)' 2>$null)
        if ($LASTEXITCODE -eq 0 -and $candidate) { $sourcePython = [string]$candidate[-1] }
    }
    if ($sourcePython) {
        # A venv ordinarily points back to the system Python. Copy its standard
        # runtime first so this environment continues to work independently.
        $prefix = @(& $sourcePython -I -c 'import sys; print(sys.base_prefix)')
        Require-Success 'Cannot locate the existing Python runtime.'
        $prefix = [string]$prefix[-1]
        New-Item -ItemType Directory -Force -Path $base,(Join-Path $base 'Lib') | Out-Null
        Get-ChildItem -LiteralPath $prefix -File | Where-Object {
            $_.Name -in @('python.exe','pythonw.exe','python3.dll','python310.dll','vcruntime140.dll','vcruntime140_1.dll')
        } | Copy-Item -Destination $base
        Copy-Item -LiteralPath (Join-Path $prefix 'DLLs') -Destination $base -Recurse
        Get-ChildItem -LiteralPath (Join-Path $prefix 'Lib') -Force | Where-Object {
            $_.Name -ne 'site-packages' -and $_.Name -ne '__pycache__'
        } | Copy-Item -Destination (Join-Path $base 'Lib') -Recurse
        & (Join-Path $base 'python.exe') -m venv $runtime
        Require-Success 'Cannot create the dedicated Python environment.'
    } else {
        # If no suitable Python exists, bootstrap an official pinned uv binary
        # inside this runtime, then keep its managed Python here as well.
        $bootstrap = Join-Path $runtime 'bootstrap'
        New-Item -ItemType Directory -Force -Path $bootstrap | Out-Null
        $uv = Get-Command uv.exe -ErrorAction SilentlyContinue
        if ($uv) { $uvPath = $uv.Source } else {
            $archive = Join-Path $bootstrap 'uv.zip'
            Invoke-WebRequest -UseBasicParsing -Uri 'https://github.com/astral-sh/uv/releases/download/0.13.9/uv-x86_64-pc-windows-msvc.zip' -OutFile $archive
            if ((Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash.ToLowerInvariant() -ne 'edd61f7f5728a56cc62455386661860bdfc7bab65872f39b0c25bdcc1d8e1beb') {
                throw 'The downloaded uv bootstrap failed SHA-256 verification.'
            }
            Expand-Archive -LiteralPath $archive -DestinationPath $bootstrap
            $uvFile = Get-ChildItem -LiteralPath $bootstrap -Filter 'uv.exe' -File -Recurse | Select-Object -First 1
            if (!$uvFile) { throw 'The uv bootstrap archive does not contain uv.exe.' }
            $uvPath = $uvFile.FullName
        }
        $env:UV_CACHE_DIR = Join-Path $runtime 'uv-cache'
        $env:UV_PYTHON_INSTALL_DIR = $base
        & $uvPath venv --python 3.10 --seed --allow-existing $runtime
        Require-Success 'Cannot prepare the dedicated Python environment.'
    }

    $env:TEMP = $temp
    $env:TMP = $temp
    $env:PIP_DISABLE_PIP_VERSION_CHECK = '1'
    $env:USE_TF = '0'
    if ($sourcePython -and (Test-Path -LiteralPath (Join-Path $pilotDeps 'laya'))) {
        # Reuse the exact verified pilot packages and selected installed CPU
        # dependencies by copying them; no site-packages path points to work.
        $copy = @'
import importlib.metadata as metadata
from pathlib import Path
import shutil, sys
target = Path(sys.argv[1])
pilot = Path(sys.argv[2])
target.mkdir(parents=True, exist_ok=True)
for item in pilot.iterdir():
    if item.name == 'bin':
        continue
    dest = target / item.name
    if dest.exists():
        raise RuntimeError('destination already exists: ' + item.name)
    if item.is_dir():
        shutil.copytree(item, dest)
    else:
        shutil.copy2(item, dest)
names = ['torch', 'numpy', 'packaging', 'PyYAML', 'httpx', 'httpcore', 'anyio',
         'certifi', 'h11', 'idna', 'sniffio', 'exceptiongroup', 'fsspec', 'filelock',
         'typing_extensions', 'sympy', 'mpmath', 'networkx', 'jinja2', 'MarkupSafe',
         'tqdm', 'colorama', 'cryptography', 'cffi', 'pycparser', 'pydantic',
         'pydantic_core', 'annotated_types', 'typing_inspection']
copied = set()
for name in names:
    try:
        dist = metadata.distribution(name)
    except metadata.PackageNotFoundError:
        continue
    for part in sorted({str(f).replace('\\', '/').split('/')[0] for f in dist.files or []}):
        if part in ('', '.', '..', 'Scripts', 'bin', '__pycache__') or part in copied:
            continue
        src = Path(dist.locate_file(part))
        dest = target / part
        if not src.exists() or dest.exists():
            continue
        if src.is_dir():
            shutil.copytree(src, dest, ignore=shutil.ignore_patterns('__pycache__', '*.pyc'))
        else:
            shutil.copy2(src, dest)
        copied.add(part)
print('Reused the existing local CPU packages')
'@
        $site = Join-Path $runtime 'Lib\site-packages'
        $copy | & $sourcePython -I - $site $pilotDeps
        Require-Success 'Could not copy the existing local CPU packages.'
    }
    if (!(Test-Runtime)) {
        # On another machine, install only the classic text path; vegaml and
        # accelerator packages are not needed by this CPU-only bridge.
        & $python -I -m pip install --disable-pip-version-check --no-cache-dir --index-url https://download.pytorch.org/whl/cpu 'torch==2.12.0'
        Require-Success 'CPU PyTorch installation failed.'
        & $python -I -m pip install --disable-pip-version-check --no-cache-dir --index-url https://pypi.org/simple 'transformers==5.17.0' 'tokenizers==0.23.1' 'safetensors==0.8.0' 'huggingface_hub==1.7.1' 'cryptography>=41,<50'
        Require-Success 'Laya runtime dependencies could not be installed.'
        & $python -I -m pip install --disable-pip-version-check --no-cache-dir --no-deps --index-url https://pypi.org/simple 'laya==0.5.2'
        Require-Success 'The Laya package could not be installed.'
        if (!(Test-Runtime)) { throw 'The dedicated Laya runtime failed its import check.' }
    }
} elseif (!(Test-Runtime)) {
    throw 'The existing dedicated Laya runtime is invalid; no installed files were overwritten.'
}

$env:TEMP = $temp
$env:TMP = $temp
$env:HF_HOME = Join-Path $runtime 'hf-cache'
$env:HF_HUB_DISABLE_IMPLICIT_TOKEN = '1'
$env:HF_HUB_DISABLE_TELEMETRY = '1'

# Copy the verified pilot checkpoint when present; otherwise download only its
# six required publisher files. Existing mismatched files are never replaced.
$prepare = @'
import hashlib, os, pathlib, shutil, sys, time, urllib.request
model = pathlib.Path(sys.argv[1])
pilot = pathlib.Path(sys.argv[2])
revision = '7888aeecb5e80bfde9952292c18de28e974eabc4'
files = {
 'config.json': ('7add7c041b53f7091e65908553af79ab3f077946e5f2312d510ae13b17c7c134', 160),
 'encoder/config.json': ('83f6916d13ef0f556ac461f28308dc2bffa7ebeadee8ec9e2db5812020ea5bb4', 1938),
 'rl_agent_config.json': ('25061739243b617ad88d1219ba6f8a9c86c5881ca28df024fa2d9b3b2fcc30c6', 472),
 'tokenizer/tokenizer_config.json': ('424b69444bf7b5809dc2cd2e36d0bd71b8055124dd24274d6db3c655d38205e7', 502),
 'tokenizer/tokenizer.json': ('609d8f4c067cd3950f88594c5a802616cea245823836ef5848ee4fc40aab5b6f', 34363188),
 'model.safetensors': ('9d628fd971b700382ac6f65920a86f149777b2e748e0c955fb3b19695aa8f204', 643835514),
}
normalized = '2c0c4d82d4b4bc6b4ac40b2375e067a1645f78b381a9774248d47915f33d751f'
def sha(path):
    h = hashlib.sha256()
    with path.open('rb') as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b''):
            h.update(block)
    return h.hexdigest()
model.mkdir(parents=True, exist_ok=True)
for name, (expected, size) in files.items():
    dest = model / name
    dest.parent.mkdir(parents=True, exist_ok=True)
    if dest.exists():
        permitted = {expected, normalized} if name == 'tokenizer/tokenizer_config.json' else {expected}
        if sha(dest) not in permitted:
            raise RuntimeError('Existing model component does not match: ' + name)
        continue
    src = pilot / name
    part = dest.with_name(dest.name + '.part')
    if src.is_file() and sha(src) == expected:
        if part.exists():
            raise RuntimeError('An incomplete model component already exists: ' + name)
        shutil.copyfile(src, part)
    else:
        if part.exists() and part.stat().st_size > size:
            raise RuntimeError('Invalid partial model component: ' + name)
        with part.open('ab') as stream:
            while stream.tell() < size:
                start = stream.tell()
                end = min(size, start + 8 * 1024 * 1024) - 1
                for attempt in range(5):
                    try:
                        url = ('https://huggingface.co/convaiinnovations/laya-multilingual/resolve/' + revision + '/' + name + '?download=true&nonce=' + str(time.time_ns()))
                        request = urllib.request.Request(url, headers={'Range': f'bytes={start}-{end}'})
                        with urllib.request.urlopen(request, timeout=90) as response:
                            data = response.read()
                            header = response.headers.get('Content-Range')
                            if response.status == 206:
                                if header != f'bytes {start}-{end}/{size}' or len(data) != end - start + 1:
                                    raise RuntimeError('unexpected download range')
                            elif start != 0 or len(data) != size:
                                raise RuntimeError('server did not provide the requested range')
                            stream.write(data)
                            break
                    except Exception:
                        if attempt == 4:
                            raise RuntimeError('Model download failed: ' + name) from None
                        time.sleep(2 * (attempt + 1))
                print('Preparing', name, stream.tell(), '/', size, flush=True)
    if part.stat().st_size != size or sha(part) != expected:
        raise RuntimeError('Model component failed SHA-256 verification: ' + name)
    part.replace(dest)
print('Verified the pinned multilingual Laya checkpoint')
'@
$prepare | & $python -I - $model $pilotModel
Require-Success 'The Laya model could not be prepared.'
Write-Output ('Laya CPU runtime: ' + $python)
Write-Output ('Laya model: ' + $model)
