"""A recording longer than a minute on ac-helper.exe, with a WAV as the microphone (AC_HELPER_MIC_WAV).

Usage: python -I app/helpers/windows/tests/voice_long.py   (after build.bat)

Windows' SAPI voices speak a Chinese sentence at the WAV's start and an English one past its first 60 s; without a voice
of either language nothing is recorded. replay.py's MODELS is filled when the model is missing. Ends with
`VOICE-LONG: <n> checks, <k> skipped, <m> failed`; exits 1 when one failed.
"""
from array import array
import importlib.util
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import wave

spec = importlib.util.spec_from_file_location('helper_replay', Path(__file__).resolve().parent / 'replay.py')
replay = importlib.util.module_from_spec(spec)
spec.loader.exec_module(replay)

RATE, SECONDS = 16000, 75
LOUD = 0.01  # a mic.level rms this loud is speech
# (SAPI culture, sentence, words the recognizer must return)
FIRST = ('zh-CN', '今天天气很好，我们去公园散步。', ('天气', '公园'))
SOFT = ('zh-CN', '明天会下雨。', ('明天',))
LAST = ('en-US', 'Please open the settings window and check the microphone.', ('settings', 'microphone'))
TTS = r'''
Add-Type -AssemblyName System.Speech
$s = New-Object System.Speech.Synthesis.SpeechSynthesizer
$voice = $s.GetInstalledVoices() | Where-Object { $_.Enabled -and $_.VoiceInfo.Culture.Name -eq $env:C12_TTS_CULTURE } |
    Select-Object -First 1
if (-not $voice) { exit 3 }
$s.SelectVoice($voice.VoiceInfo.Name)
$format = New-Object System.Speech.AudioFormat.SpeechAudioFormatInfo(16000,
    [System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen, [System.Speech.AudioFormat.AudioChannel]::Mono)
$s.SetOutputToWaveFile($env:C12_TTS_WAV, $format)
$s.Speak($env:C12_TTS_TEXT)
$s.Dispose()
'''


def spoken(checks, culture, sentence, path):
    """The 16-bit samples of sentence spoken by a SAPI voice of culture, or None when there is none."""
    run = subprocess.run(['powershell.exe', '-NoProfile', '-NonInteractive', '-Command', TTS], timeout=120,
                         capture_output=True, env=dict(os.environ, C12_TTS_CULTURE=culture, C12_TTS_WAV=str(path),
                                                       C12_TTS_TEXT=sentence))
    if run.returncode == 3:
        checks.skip(f'no SAPI voice speaks {culture}, so nothing is recorded')
        return None
    with wave.open(str(path), 'rb') as got:
        return got.readframes(got.getnframes())


def long_recording(checks, wav):
    checks.expect((got := replay.fill_models()).state == 'ready', 'MODELS holds the speech model', got)
    with replay.session(checks, 'long recording', AC_HELPER_MODELS_DIR=str(replay.MODELS), AC_HELPER_MIC_WAV=wav) as helper:
        helper.ask('mic.start', session='long', locale='zh-CN', level_events=True, end_silence_ms=1500, live_preview=True)
        loud = [time.monotonic()]  # when a loud mic.level came

        def heard_last():
            if helper.events and helper.events[-1]['event'] == 'mic.level' and helper.events[-1]['data']['rms'] > LOUD:
                loud.append(time.monotonic())
            return any(e['event'] == 'speech.partial' and all(word in e['data']['text'].lower() for word in LAST[2])
                       for e in helper.events[-1:])

        checks.expect(helper.pump(heard_last, SECONDS * 1.3 + 10), f'a speech.partial past 60 s holds {LAST[2]}',
                      [e['data'] for e in helper.events if e['event'] == 'speech.partial'][-3:])
        checks.expect(max(b - a for a, b in zip(loud, loud[1:])) > 40, 'mic.level is loud again after the silence', len(loud))
        ends = [e['data'] for e in helper.events if e['event'] == 'mic.silence']
        checks.expect(ends == [{'session': 'long', 'heard': True}], 'one mic.silence tells the end of the first sentence', ends)
        text = helper.ask('mic.stop', session='long').get('text', '').lower()
        checks.expect(all(word in text for word in FIRST[2] + LAST[2]), 'mic.stop answers both sentences', ascii(text))


def without_preview(checks, wav):
    with replay.session(checks, 'no live_preview', AC_HELPER_MODELS_DIR=str(replay.MODELS), AC_HELPER_MIC_WAV=wav) as helper:
        asked = time.time()
        helper.ask('mic.start', session='chat', locale='zh-CN', end_silence_ms=1500)
        answered = time.time()
        ended = helper.event('mic.silence', 15)
        text = helper.ask('mic.stop', session='chat').get('text', '')
        partials = [e for e in helper.events if e['event'] == 'speech.partial']
        checks.expect(ended == {'session': 'chat', 'heard': True} and all(word in text for word in FIRST[2]) and not partials,
                      'without live_preview mic.stop answers the sentence and no speech.partial comes', f'{ascii(text)}, {len(partials)} partials')
        started = [e['data'] for e in helper.events if e['event'] == 'speech.started']
        checks.expect([e['session'] for e in started] == ['chat'] and asked <= started[0]['began_at'] <= answered + 1,
                      'one speech.started tells the first speech, by when it began', f'{started}, asked {asked}, answered {answered}')


def soft_words(checks, wav):
    """The VAD takes such soft words for silence."""
    with replay.session(checks, 'soft words', AC_HELPER_MODELS_DIR=str(replay.MODELS), AC_HELPER_MIC_WAV=wav) as helper:
        helper.ask('mic.start', session='soft', locale='zh-CN')
        helper.pump(lambda: False, 9)
        text = helper.ask('mic.stop', session='soft').get('text', '')
        checks.expect(all(word in text for word in FIRST[2] + SOFT[2]), 'words said softly after a pause are heard', ascii(text))


def record(path, samples):
    with wave.open(str(path), 'wb') as out:
        out.setnchannels(1)
        out.setsampwidth(2)
        out.setframerate(RATE)
        out.writeframes(samples)


def main():
    checks = replay.Checks()
    with tempfile.TemporaryDirectory() as scratch:
        wav = Path(scratch) / 'long.wav'
        first, last, soft = (spoken(checks, culture, sentence, wav) for culture, sentence, _ in (FIRST, LAST, SOFT))
        if first and last:
            before_last = SECONDS * RATE * 2 - len(last) - 2 * RATE * 2  # 2 s of silence end the WAV
            checks.expect(before_last > 60 * RATE * 2, 'the last sentence starts past 60 s', before_last / RATE / 2)
            record(wav, (b'\0' * RATE + first).ljust(before_last, b'\0') + last + b'\0' * 2 * RATE * 2)
            long_recording(checks, str(wav))
            without_preview(checks, str(wav))
            low = array('h', (int(v * .03) for v in array('h', soft))).tobytes()
            record(wav, first + b'\0' * int(1.6 * RATE) + low + b'\0' * 2 * RATE * 2)
            soft_words(checks, str(wav))
    print(f'VOICE-LONG: {checks.total} checks, {checks.skipped} skipped, {checks.failed} failed')
    return 1 if checks.failed else 0


if __name__ == '__main__':
    sys.exit(main())
