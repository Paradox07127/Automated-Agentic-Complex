#!/usr/bin/env python3
"""Measure push-to-talk release to the renderer's first playback receipt.

    python3 -I tools/dev/speech_start.py --run question.wav

Quit other copies of the app and stop the dev console first. This uses
the dev console build and a temporary support directory. Finish setup, choose a
visible character with a working voice and connect the chat model. Allow
the hotkey and microphone permissions and any recognition model download.
Hold Right Option (Windows: Right Ctrl) for the length of the WAV after
recording starts, then release. Wait for the reply to finish and repeat
as desired. Quit the test app to print the table and remove its data.
Each accepted voice turn counts once and can use paid model services.

Intervals run from release to final transcript, first model text token,
first speakable clause, first synthesized audio and the renderer's start
receipt in agentd. The token interval includes chat setup. The receipt
includes reporting time and cannot measure speaker hardware latency.
"""
import argparse
from contextlib import closing
import json
import os
from pathlib import Path
import sqlite3
import sys
import tempfile
import time

sys.path.insert(0, str(Path(__file__).resolve().parent))
from live_e2e import evidence  # noqa: E402

PARTS = ('Speech recognition', 'First model token', 'First sentence cut',
         'Speech synthesis', 'Renderer playback', 'Release to playback')


def measure(db):
    turns = {}
    for trace, turn, kind, stamp, released, final, cut, speech in db.execute("""
            SELECT trace_id, turn_id, kind, t_wall, json_extract(event, '$.attrs.voice_timing.released_ms'),
                   json_extract(event, '$.attrs.voice_timing.final_ms'), json_extract(event, '$.attrs.first_clause_ms'),
                   json_extract(event, '$.attrs.speech_id')
            FROM trace_events WHERE status = 'ok' AND kind IN
                ('input.received', 'model.first_token', 'line.parsed', 'speech.first_audio', 'playback.started')
            ORDER BY id"""):
        key = trace, turn
        if kind == 'input.received' and released is not None:
            turns[key] = {'release': released / 1000, 'final': final / 1000}
        elif key in turns:
            marks = turns[key]
            if kind == 'model.first_token':
                marks.setdefault('token', evidence.epoch(stamp))
            elif kind == 'line.parsed' and cut is not None:
                marks['cut'] = cut / 1000
            elif kind == 'speech.first_audio':
                marks.setdefault('audio', evidence.epoch(stamp))
                marks.setdefault('speech', speech)
            elif kind == 'playback.started':
                marks.setdefault('play', evidence.epoch(stamp))
                marks.setdefault('played', speech)

    samples = [[] for _ in PARTS]
    for marks in turns.values():
        times = [marks.get(k) for k in ('release', 'final', 'token', 'cut', 'audio', 'play')]
        gaps = [evidence.ms(a, b) for a, b in zip(times, times[1:])]
        if marks.get('speech') != marks.get('played'):
            gaps[-1] = None
        gaps.append(evidence.ms(times[0], times[-1]))
        for values, gap in zip(samples, gaps):
            if gap is not None:
                values.append(gap)
    return len(turns), [(evidence.median(v), max(v, default=None), len(v)) for v in samples]


def run(wav):
    import dev_console as console

    os.environ['AC_HELPER_MIC_WAV'] = str(wav.resolve(strict=True))
    with tempfile.TemporaryDirectory(prefix='speech-start-') as directory:
        root = Path(directory)
        console.SUPPORT_DIR, console.STATE_DIR = root / 'support', root / 'agentd-state'
        console.CONFIG = console.SUPPORT_DIR / 'config.json'
        console.DEV_LIBRARY = root / 'dev-library'
        args = ['--no-attention']
        console.check_isolated(console.SUPPORT_DIR, console.STATE_DIR, args)
        console.CATALOG = console.dev_catalog()
        if console.CATALOG is None:
            sys.exit('Missing character library from the release profile.')
        for name, component in console.COMPONENTS.items():
            component.log = root / f'{name}.log'
        print('Starting the test app. Repeat hold-to-talk with the WAV, then quit the app to see results.', flush=True)
        shell = console.COMPONENTS['shell']
        try:
            console.COMPONENTS['web'].start(str(console.ROOT))
            shell.start(str(console.ROOT), args)
            while shell.snapshot()['phase'] != 'stopped':
                if failure := console.startup_failure(0):
                    sys.exit(failure)
                time.sleep(0.5)
        finally:
            console.stop_all()
        with closing(console.read_only(console.STATE_DIR / 'activity.sqlite')) as db:
            return measure(db)


def self_test():
    with closing(sqlite3.connect(':memory:')) as db:
        db.execute('CREATE TABLE trace_events (id INTEGER PRIMARY KEY, trace_id, turn_id, kind, status, t_wall, event)')

        def event(turn, kind, ms, **attrs):
            stamp = f'1970-01-01T00:00:{ms // 1000:02}.{ms % 1000:03}+00:00'
            db.execute("INSERT INTO trace_events VALUES (NULL, ?, ?, ?, 'ok', ?, ?)",
                       (turn, turn, kind, stamp, json.dumps({'attrs': attrs})))

        for turn, release, final, token, cut, audio, play in (
                ('a', 0, 100, 400, 500, 700, 750), ('b', 1000, 1200, 1600, 1900, 2300, 2400)):
            event(turn, 'input.received', final + 10, source='voice',
                  voice_timing={'released_ms': release, 'final_ms': final})
            event(turn, 'model.first_token', token)
            event(turn, 'speech.first_audio', audio, speech_id='first')
            event('other', 'playback.started', audio + 5, speech_id='other')
            event(turn, 'playback.started', play, speech_id='first')
            event(turn, 'line.parsed', play + 10, first_clause_ms=cut)
            event(turn, 'playback.started', play + 100, speech_id='next')
        event('c', 'input.received', 3160, source='voice', voice_timing={'released_ms': 3000, 'final_ms': 3150})
        result = measure(db)
        assert result == (3, [(150, 200, 3), (350, 400, 2), (200, 300, 2),
                             (300, 400, 2), (75, 100, 2), (1075, 1400, 2)]), result
        return result


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument('--self-test', action='store_true', help='check synthetic events offline')
    mode.add_argument('--run', type=Path, metavar='WAV', help='start the real dev app with a 16 kHz mono PCM WAV as its microphone')
    args = parser.parse_args()
    if args.self_test:
        print('Self-test with synthetic events')
        runs, rows = self_test()
    else:
        runs, rows = run(args.run)
    if not runs:
        print('No push-to-talk turns reached agentd. All stages are unobserved.')
    print('Consecutive intervals and total from key release to the renderer playback start receipt.')
    print(f'{"Part":<22} {"Median ms":>10} {"Slowest ms":>11} {"Runs":>6} {"Missing":>8}')
    for part, (median, slowest, count) in zip(PARTS, rows):
        print(f'{part:<22} {median if count else "-":>10} {slowest if count else "-":>11} {count:>6} {runs - count:>8}')
