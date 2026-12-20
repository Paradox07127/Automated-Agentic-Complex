# Installs the voice service natively on Windows (NVIDIA GPU) under -Root; run it again to update the service files.
# Needs uv, git and the Visual Studio C++ build tools (pyopenjtalk, jieba_fast and opencc compile from source).
param([Parameter(Mandatory = $true)][string]$Root)
$ErrorActionPreference = 'Stop'
$service = (Resolve-Path "$PSScriptRoot\..\..").Path
$repo = (Resolve-Path "$service\..\..").Path
$commit = '1b47ca07ef43a284e0b8bd7f29d3e1e3ff76082a'
function Run { & $args[0] $args[1..($args.Count - 1)]; if ($LASTEXITCODE) { throw "$($args[0]) exited with $LASTEXITCODE" } }

foreach ($dir in 'state', 'voices', 'output', 'models', 'service') { New-Item -ItemType Directory -Force "$Root\$dir" | Out-Null }
$Root = (Resolve-Path $Root).Path

if (-not (Test-Path "$Root\GPT-SoVITS\.git")) { Run git clone https://github.com/RVC-Boss/GPT-SoVITS.git "$Root\GPT-SoVITS" }
Run git -C "$Root\GPT-SoVITS" checkout --detach $commit

$env:UV_PYTHON_INSTALL_DIR = "$Root\python"
if (-not (Test-Path "$Root\venv\Scripts\python.exe")) { Run uv venv --python 3.10 --managed-python "$Root\venv" }
Run uv pip install --python "$Root\venv\Scripts\python.exe" --require-hashes --no-deps --no-binary opencc `
    --index-strategy unsafe-best-match --extra-index-url https://download.pytorch.org/whl/cu128 `
    -r "$service\requirements-tts-windows.lock"
# pyopenjtalk downloads its dictionary on first import into a temporary directory Python makes owner-only, then moves it into the venv with that ACL;
# a service started without elevation (a scheduled task) could not open it. Download it now and give the venv its folder's inherited ACL.
Run "$Root\venv\Scripts\python.exe" -c "import pyopenjtalk; pyopenjtalk.g2p('a')"
Run icacls "$Root\venv" /reset /T /Q

$files = 'serve_tts.py', 'tts_runtime.py', 'auth.py', 'model_residency.py', 'segment_meta.py', 'cues.py', 'gsv_shared.py', 'postprocess.py', 'voice_packs.py', 'mfa_worker.py'
foreach ($f in $files) { Copy-Item "$service\$f" "$Root\service\" -Force }
Copy-Item "$repo\protocol\C2-speech-stream\phone-vowel-map.json" "$Root\service\" -Force
Copy-Item "$PSScriptRoot\start.ps1" "$Root\" -Force

$token = "$Root\state\tts-token"
if (-not (Test-Path $token)) {
    & "$Root\venv\Scripts\python.exe" -c "import secrets,sys;open(sys.argv[1],'x').write(secrets.token_urlsafe(32)+'\n')" $token
    # The service cannot check owner or mode bits on Windows; only the installing user may read the token.
    Run icacls $token /inheritance:r /grant:r "$($env:USERNAME):(R,W)"
}
"Token file: $token"
"Put the base models under $Root\GPT-SoVITS\GPT_SoVITS\pretrained_models and text\G2PWModel, and nltk_data under $Root\models; then run start.ps1."
