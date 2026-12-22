"""A recording longer than a minute on ac-helper.exe (Windows), with a WAV as the microphone.

Usage: python -I app/helpers/windows/tests/voice_long.py [--exe PATH] [--seconds S]   (after build.bat)

replay.py's Chinese and English sentences, spoken by Windows' SAPI voices (System.Speech) at 16 kHz, make a WAV of S
seconds (default 75): the Chinese one at its start, the English one ending 2 s before its end, silence between, so the
English one lies past the first 60 s. Played as the microphone (AC_HELPER_MIC_WAV) to mic.start zh-CN with
level_events: mic.level is loud again after the silence, a speech.partial holds the English words, and mic.stop's text
holds both sentences' words. After the first 30 s the helper's private bytes grow by at most GROWTH, and the VAD's
buffer never. The model is replay.py's MODELS, which speech.fetch fills when it is missing. Without a SAPI voice of
either language nothing is recorded. Ends with `VOICE-LONG: <n> checks, <k> skipped, <m> failed`; exits 1 when one
failed.
"""
import argparse
import ctypes
import importlib.util
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import wave

HERE = Path(__file__).resolve().parent
LEAD_S, TAIL_S = 0.5, 2.0  # silence before the first sentence and after the last
LOUD = 0.01  # a mic.level rms this loud is speech
GROWTH = 2 << 20


def load_replay():
    spec = importlib.util.spec_from_file_location('helper_replay', HERE / 'replay.py')
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


replay = load_replay()


def private_bytes(pid):
    """The process's private bytes (PROCESS_MEMORY_COUNTERS_EX.PrivateUsage), or None when it does not read."""
    class Counters(ctypes.Structure):
        _fields_ = [('cb', ctypes.c_uint32), ('PageFaultCount', ctypes.c_uint32)] + [
            (name, ctypes.c_size_t) for name in (
                'PeakWorkingSetSize', 'WorkingSetSize', 'QuotaPeakPagedPoolUsage', 'QuotaPagedPoolUsage',
                'QuotaPeakNonPagedPoolUsage', 'QuotaNonPagedPoolUsage', 'PagefileUsage', 'PeakPagefileUsage',
                'PrivateUsage')]

    kernel = ctypes.WinDLL('kernel32', use_last_error=True)
    kernel.OpenProcess.restype = ctypes.c_void_p
    kernel.CloseHandle.argtypes = [ctypes.c_void_p]
    kernel.K32GetProcessMemoryInfo.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ctypes.c_uint32]
    handle = kernel.OpenProcess(0x1000, False, pid)  # PROCESS_QUERY_LIMITED_INFORMATION
    if not handle:
        return None
    try:
        counters = Counters(cb=ctypes.sizeof(Counters))
        ok = kernel.K32GetProcessMemoryInfo(handle, ctypes.byref(counters), counters.cb)
        return counters.PrivateUsage if ok else None
    finally:
        kernel.CloseHandle(handle)


def spoken(checks, culture, sentence, path):
    """sentence spoken by a SAPI voice of culture to path; its 16-bit samples, or None when none speaks."""
    run = subprocess.run(['powershell.exe', '-NoProfile', '-NonInteractive', '-Command', replay.TTS], timeout=120,
                         capture_output=True, text=True, encoding='utf-8', errors='replace',
                         env=dict(os.environ, C12_TTS_CULTURE=culture, C12_TTS_WAV=str(path), C12_TTS_TEXT=sentence))
    if run.returncode == 3:  # TTS found no voice of culture
        checks.skip(f'no SAPI voice speaks {culture}, so no long recording: {run.stderr.strip()[:300]}')
        return None
    if not checks.expect(run.returncode == 0 and path.is_file(), f'a SAPI voice speaks {culture}',
                         f'exit {run.returncode}, {run.stderr.strip()[:300]}'):
        return None
    with wave.open(str(path), 'rb') as got:
        return got.readframes(got.getnframes())


def long_wav(checks, scratch, seconds):
    """The WAV of the first SPEECH sentence, silence, and the last one ending TAIL_S before seconds; None when it
    cannot be made."""
    (first_culture, first, _), (last_culture, last, _) = replay.SPEECH[0], replay.SPEECH[-1]
    head = spoken(checks, first_culture, first, scratch / 'first.wav')
    tail = spoken(checks, last_culture, last, scratch / 'last.wav')
    if head is None or tail is None:
        return None
    rate = 16000
    lead, end = b'\0\0' * int(LEAD_S * rate), b'\0\0' * int(TAIL_S * rate)
    gap = seconds * rate * 2 - len(lead) - len(head) - len(tail) - len(end)
    starts = (seconds * rate * 2 - len(end) - len(tail)) / 2 / rate
    if not checks.expect(gap > 0 and starts > 60, f'the last sentence starts past 60 s of {seconds} s',
                         f'it starts at {starts:.1f} s'):
        return None
    path = scratch / 'long.wav'
    with wave.open(str(path), 'wb') as out:
        out.setnchannels(1)
        out.setsampwidth(2)
        out.setframerate(rate)
        out.writeframes(lead + head + b'\0' * (gap - gap % 2) + tail + end)
    print(f'note: {path.name} is {seconds} s, the last sentence from {starts:.1f} s', flush=True)
    return path


def long_session(exe, checks, wav, seconds):
    _, _, first_words = replay.SPEECH[0]
    _, _, last_words = replay.SPEECH[-1]
    helper = replay.Helper(exe, env=dict(os.environ, AC_HELPER_MODELS_DIR=str(replay.MODELS), AC_HELPER_MIC_WAV=str(wav)))
    ids = iter(range(2, 1000))

    def ask(op, **params):
        return helper.request({'v': replay.PROTOCOL, 'id': next(ids), 'op': op, 'params': params}) or {}

    def has(text, words):
        return all(w.lower() in (text or '').lower() for w in words)

    helper.request(replay.HELLO)
    if (ask('speech.model', locale='zh-CN').get('result') or {}).get('state') != 'ready':
        got = ask('speech.fetch', session='long-fetch', locale='zh-CN')
        checks.expect(got.get('result') == {'session': 'long-fetch'}, 'speech.fetch fills MODELS', f'answer {got!a:.300}')
    sent = time.monotonic()
    got = ask('mic.start', session='long-1', locale='zh-CN', level_events=True)
    answered = time.monotonic()
    if checks.expect((got.get('result') or {}).get('session') == 'long-1', 'mic.start records the WAV',
                     f'answer {got!a:.300}'):
        arrived = {}  # id of an event: seconds after mic.start was sent
        memory = []  # (seconds after mic.start was sent, private bytes)
        # The WAV plays in 50 ms waits, each up to a timer tick longer.
        deadline = sent + seconds * 1.3 + 10
        heard_last = None
        while time.monotonic() < deadline:
            now = time.monotonic() - sent
            if not memory or now - memory[-1][0] >= 30:
                memory.append((now, private_bytes(helper.proc.pid)))
            found = helper.wait_event(lambda e: e['event'] == 'speech.partial' and has(e['data']['text'], last_words),
                                      1)
            for e in helper.events:
                arrived.setdefault(id(e), time.monotonic() - sent)
            if found and heard_last is None:
                heard_last = time.monotonic()
            if heard_last is not None and time.monotonic() - heard_last > TAIL_S + 1:
                break
        memory.append((time.monotonic() - sent, private_bytes(helper.proc.pid)))
        stop = ask('mic.stop', session='long-1')
        for e in helper.events:
            arrived.setdefault(id(e), time.monotonic() - sent)
        text = (stop.get('result') or {}).get('text')
        levels = [(arrived[id(e)], e['data']['rms']) for e in helper.events if e['event'] == 'mic.level']
        partials = [e['data']['text'] for e in helper.events if e['event'] == 'speech.partial']
        loud = [at for at, rms in levels if rms > LOUD]
        gaps = [b - a for a, b in zip(loud, loud[1:])]
        print(f'note: mic.start took {answered - sent:.1f} s; {len(levels)} mic.level, loud from {loud[:1]} to '
              f'{loud[-1:]}, longest quiet {max(gaps, default=0):.1f} s; {len(partials)} partials, last '
              f'{partials[-1:]!a:.200}; mic.stop {stop!a:.300}', flush=True)
        print('note: private bytes ' + ', '.join(f'{at:.0f} s {b / 2**20:.1f} MiB' if b else f'{at:.0f} s ?'
                                                 for at, b in memory), flush=True)
        # The first sample is of a model that has not decoded anything yet.
        used = [b for _, b in memory[1:]]
        checks.expect(all(used) and max(used) - used[0] <= GROWTH, 'the helper\'s memory does not grow with the recording',
                      f'private bytes {used}')
        checks.expect(max(gaps, default=0) > 40, 'mic.level is loud again after the silence, past 60 s of input',
                      f'loud levels at {[round(at, 1) for at in loud]!r:.300}')
        checks.expect(any(has(p, last_words) for p in partials), f'a speech.partial past 60 s holds {last_words}',
                      f'partials {partials!a:.300}')
        checks.expect(has(text, first_words) and has(text, last_words),
                      f'mic.stop answers both sentences: {first_words} and {last_words}', f'answer {stop!a:.300}')
    checks.expect(helper.exit_code() == 0, 'long session exit', '')
    overflow = [line for line in helper.stderr if b'Overflow' in line]
    checks.expect(not overflow, 'the VAD\'s buffer never grows', f'{len(overflow)} times {overflow[:1]}')
    problem = replay.validate.check(helper.transcript, replay.SPEC)
    checks.expect(problem is None, 'long session validate.check', problem)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--exe', type=Path, default=replay.EXE)
    parser.add_argument('--seconds', type=int, default=75)
    args = parser.parse_args(argv)
    if not args.exe.is_file():
        print(f'VOICE-LONG: FAIL no helper at {args.exe}; run build.bat')
        return 1
    checks = replay.Checks()
    with tempfile.TemporaryDirectory() as scratch:
        wav = long_wav(checks, Path(scratch), args.seconds)
        if wav:
            long_session(args.exe, checks, wav, args.seconds)
    print(f'VOICE-LONG: {checks.total} checks, {checks.skipped} skipped, {checks.failed} failed')
    return 1 if checks.failed else 0


if __name__ == '__main__':
    sys.exit(main())
