"""Compare three ways to choose when to look at a recording: a fixed interval, a settled picture change, and sound going silent.

Usage: agent/.venv/bin/python3 -I tools/dev/live_e2e/watch_trial.py RECORDING [--marks MARKS.json] [--frames DIR]
           [--budget SECONDS] [--every SECONDS]
MARKS.json is [{"start": seconds, "end": seconds, "kind": "good"|"quiet", "what": "..."}]. No model is called.
"""
import argparse
from itertools import chain, repeat
import json
from pathlib import Path
import subprocess
import sys

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / 'agent/agentd'))
from observation.watch_moments import WatchMoments  # noqa: E402

WIDTH, HEIGHT = 128, 72  # pixels
AUDIO_RATE = 8000  # samples per second
SILENCE = .003  # RMS as a share of full scale, about -50 dBFS
SILENT_S = 1  # seconds
METHODS = 'fixed', 'picture', 'sound'


def sampling(every):
    # round=up: each sample is the newest frame at that time, never a later one.
    return f'fps={1 / every}:start_time=0:round=up'


def decoded(recording, options, size):
    command = ['ffmpeg', '-v', 'error', '-nostdin', '-i', recording, *options, '-']
    with subprocess.Popen(command, stdout=subprocess.PIPE) as process:
        while chunk := process.stdout.read(size):
            yield chunk
    if process.returncode:
        raise subprocess.CalledProcessError(process.returncode, command)


def pictures(recording, every):
    options = ['-an', '-vf', f'{sampling(every)},scale={WIDTH}:{HEIGHT}', '-pix_fmt', 'gray', '-f', 'rawvideo']
    for chunk in decoded(recording, options, WIDTH * HEIGHT):
        yield np.frombuffer(chunk, dtype=np.uint8).reshape(HEIGHT, WIDTH)


def loudness(recording, every):
    streams = subprocess.run(['ffprobe', '-v', 'error', '-select_streams', 'a', '-show_entries', 'stream=index', '-of', 'csv=p=0',
                              recording], check=True, capture_output=True, encoding='utf-8').stdout
    if not streams.strip():
        return []
    options = ['-vn', '-af', 'aresample=async=1:first_pts=0', '-ac', '1', '-ar', str(AUDIO_RATE), '-f', 's16le']
    return [float(np.sqrt(np.mean((np.frombuffer(chunk, dtype='<i2') / 32768) ** 2)))
            for chunk in decoded(recording, options, 2 * round(AUDIO_RATE * every))]


def replay(recording, every, budget):
    """Return the picked sample numbers of each method, and the number of samples."""
    picks = {method: [] for method in METHODS}
    watch = WatchMoments()
    loud_at = None
    count = 0
    # The volume at a sample is that of the interval before it.
    for index, (picture, volume) in enumerate(zip(pictures(recording, every),
                                                 chain([0], loudness(recording, every), repeat(0)))):
        now = index * every
        silent = False
        if volume > SILENCE:
            loud_at = now
        elif loud_at is not None and now - loud_at >= SILENT_S:
            silent, loud_at = True, None
        wanted = {'fixed': now >= budget, 'picture': watch.see(picture, now), 'sound': silent}
        for method, chosen in picks.items():
            if wanted[method] and (not chosen or now // budget > chosen[-1] * every // budget):
                chosen.append(index)
        count = index + 1
    return picks, count


def save_frames(recording, every, picks, folder):
    folder.mkdir(parents=True, exist_ok=True)
    for method, chosen in picks.items():
        if chosen:
            select = '+'.join(f'eq(n,{index})' for index in chosen)
            names = [folder / f'{method}-{number:04d}.png' for number in range(1, len(chosen) + 1)]
            subprocess.run(['ffmpeg', '-v', 'error', '-nostdin', '-y', '-i', recording, '-an',
                            '-vf', f"{sampling(every)},select='{select}'", '-fps_mode', 'passthrough',
                            str(folder / f'{method}-%04d.png')], check=True)
            for name, index in zip(names, chosen, strict=True):
                name.replace(folder / f'{method}-{index * every:07.1f}s.png')


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('recording')
    parser.add_argument('--marks', type=Path)
    parser.add_argument('--frames', type=Path)
    parser.add_argument('--budget', type=float, default=300, help='seconds; at most one picture in each window, and the fixed interval')
    parser.add_argument('--every', type=float, default=.5, help='seconds between two samples of the recording')
    args = parser.parse_args()

    marks = {'good': [], 'quiet': []}
    if args.marks:
        for mark in json.loads(args.marks.read_text(encoding='utf-8')):
            marks[mark['kind']].append(mark)
    picks, count = replay(args.recording, args.every, args.budget)
    length = count * args.every
    print(f'{length:.1f} s, one sample each {args.every:g} s, at most one picture each {args.budget:g} s')
    for method, chosen in picks.items():
        times = [index * args.every for index in chosen]
        print(f'\n{method}: {len(times)} pictures, {len(times) * 3600 / length:.1f} per hour')
        print('  at', ', '.join(f'{time:.1f}' for time in times) or '-')
        if args.marks:
            missed = [mark for mark in marks['good'] if not any(mark['start'] <= time <= mark['end'] for time in times)]
            quiet = sum(any(mark['start'] <= time <= mark['end'] for mark in marks['quiet']) for time in times)
            print(f'  good: {len(marks["good"]) - len(missed)} hit, {len(missed)} missed; in quiet: {quiet}')
            for mark in missed:
                print(f'  missed {mark["start"]:g}-{mark["end"]:g} {mark["what"]}')
    if args.frames:
        save_frames(args.recording, args.every, picks, args.frames)


if __name__ == '__main__':
    main()
