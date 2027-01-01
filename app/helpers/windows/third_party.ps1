# Fetches the speech runtime ac-helper.exe loads (ops_voice.cpp) into <Out>\third_party\, checks its sha256 before use,
# unpacks it afresh and puts its two DLLs and the Silero VAD model beside ac-helper.exe in <Out>. Nothing of it is
# committed. build.bat calls it.
#
# sherpa-onnx v2.0.2, the Windows x64 shared-library release with a static CRT and without TTS:
#   https://github.com/k2-fsa/sherpa-onnx/releases/download/v2.0.2/sherpa-onnx-v2.0.2-win-x64-shared-MT-Release-no-tts.tar.bz2
#   sha256 6a71d5ef016e544026d6505486d9fa42177ad989238adc6e4bd2eebfb6947416
# Used: include\sherpa-onnx\c-api\c-api.h, lib\sherpa-onnx-c-api.dll (sherpa-onnx, Apache-2.0) and lib\onnxruntime.dll
# (ONNX Runtime, MIT), as NOTICE lists them.
#
# Silero VAD (MIT), which splits speech into segments:
#   https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/silero_vad.onnx
#   sha256 9e2449e1087496d8d4caba907f23e0bd3f78d91fa552479bb9c23ac09cbb1fd6
param([Parameter(Mandatory = $true)][string]$Out)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$name = 'sherpa-onnx-v2.0.2-win-x64-shared-MT-Release-no-tts'
$releases = 'https://github.com/k2-fsa/sherpa-onnx/releases/download'

$dir = Join-Path $Out 'third_party'
New-Item -ItemType Directory -Force -Path $dir | Out-Null

# Downloads $url to $file unless it is there; removes a file whose sha256 is another.
function Get-Pinned([string]$url, [string]$file, [string]$sha256) {
    if (-not (Test-Path -LiteralPath $file)) {
        $part = "$file.part"
        & curl.exe --fail --silent --show-error --location --retry 3 --connect-timeout 30 --speed-limit 1024 --speed-time 60 --output $part $url
        if ($LASTEXITCODE -ne 0) { throw "third_party.ps1: downloading $url failed ($LASTEXITCODE)" }
        Move-Item -LiteralPath $part -Destination $file -Force
    }
    $got = (Get-FileHash -Algorithm SHA256 -LiteralPath $file).Hash.ToLowerInvariant()
    if ($got -ne $sha256) {
        Remove-Item -LiteralPath $file -Force
        throw "third_party.ps1: $file has sha256 $got, not $sha256; removed"
    }
}

$archive = Join-Path $dir "$name.tar.bz2"
Get-Pinned "$releases/v2.0.2/$name.tar.bz2" $archive '6a71d5ef016e544026d6505486d9fa42177ad989238adc6e4bd2eebfb6947416'
Get-Pinned "$releases/asr-models/silero_vad.onnx" (Join-Path $Out 'silero_vad.onnx') '9e2449e1087496d8d4caba907f23e0bd3f78d91fa552479bb9c23ac09cbb1fd6'
$unpacked = Join-Path $dir $name
if (Test-Path -LiteralPath $unpacked) { Remove-Item -LiteralPath $unpacked -Recurse -Force }
# Windows' own bsdtar: a GNU tar first on PATH, as in Git Bash, takes the drive letter for a remote host.
& "$env:SystemRoot\System32\tar.exe" -xjf $archive -C $dir
if ($LASTEXITCODE -ne 0) { throw "third_party.ps1: unpacking $archive failed ($LASTEXITCODE)" }
foreach ($dll in 'sherpa-onnx-c-api.dll', 'onnxruntime.dll') {
    Copy-Item -LiteralPath (Join-Path $unpacked "lib\$dll") -Destination (Join-Path $Out $dll) -Force
}
