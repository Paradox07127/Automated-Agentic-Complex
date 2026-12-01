# Runs the voice service installed by install.ps1 in the foreground. -Bind other than 127.0.0.1 accepts any Host header.
param([int]$Port = 9888, [string]$Bind = '127.0.0.1')
$ErrorActionPreference = 'Stop'
$env:AAC_VOICE_ROOT = $PSScriptRoot
$env:AAC_GPT_SOVITS = "$PSScriptRoot\GPT-SoVITS"
$env:AAC_TTS_TOKEN_FILE = "$PSScriptRoot\state\tts-token"
$env:AAC_TTS_REMOTE = if ($Bind -eq '127.0.0.1') { '0' } else { '1' }
# The service reads and writes voice.json, configs and logs without naming an encoding; Windows would use the ANSI code page.
$env:PYTHONUTF8 = '1'
$env:PYTHONUNBUFFERED = '1'
& "$PSScriptRoot\venv\Scripts\python.exe" "$PSScriptRoot\service\serve_tts.py" $Port --listen-address $Bind
exit $LASTEXITCODE
