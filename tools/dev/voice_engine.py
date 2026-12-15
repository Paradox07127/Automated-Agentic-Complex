#!/usr/bin/env python3
"""The built-in voice engine for a run from source, staged as the packaged app carries it: bin/ holds gsv_server (built by
voice/gsv on the first run, then taken from the release builds' cache) and text-frontend/ its text sidecar.

Usage: python3 -I tools/dev/voice_engine.py <out_dir>   (replaced each time)

An engine that cannot be built leaves out_dir absent and exits 0: the app then says its voice engine is missing."""
from pathlib import Path
import shutil
import subprocess
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'release'))
import build_components  # noqa: E402


def stage(out, platform=sys.platform):
    shutil.rmtree(out, ignore_errors=True)
    if platform == 'win32':
        built, names = build_components.gsv_server_windows(), build_components.GSV_WINDOWS_FILES
    else:
        built, names = build_components.gsv_server_macos().parent, ('gsv_server',)
    (out / 'bin').mkdir(parents=True)
    for name in names:
        shutil.copy2(built / name, out / 'bin' / name)
    build_components.stage_text_frontend(out / 'text-frontend')


if __name__ == '__main__':
    target = Path(sys.argv[1])
    try:
        stage(target)
    except (OSError, ValueError, subprocess.CalledProcessError) as error:
        shutil.rmtree(target, ignore_errors=True)
        print(f'voice engine not staged, the app runs without a voice: {error}', flush=True)
