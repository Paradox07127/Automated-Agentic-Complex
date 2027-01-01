#!/usr/bin/env python3
"""The built-in voice engines for a run from source, staged as the packaged app carries them: bin/ holds gsv_server (built
by voice/gsv on the first run, then taken from the release builds' cache) and text-frontend/ its text sidecar; breeze/
holds breeze-server (built by voice/breeze the same way).

Usage: python3 -I tools/dev/voice_engine.py <out_dir>   (those three folders in it are replaced)

An engine that cannot be built is left out and the script exits 0: the app then says that voice engine is missing."""
from pathlib import Path
import shutil
import subprocess
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'release'))
import build_components  # noqa: E402


def remove(*folders):
    for folder in folders:
        if folder.exists(): shutil.rmtree(folder)


def stage(out, platform=sys.platform):
    if platform == 'win32':
        built, names = build_components.gsv_server_windows(), build_components.GSV_WINDOWS_FILES
    else:
        built, names = build_components.gsv_server_macos().parent, ('gsv_server',)
    (out / 'bin').mkdir(parents=True)
    for name in names:
        shutil.copy2(built / name, out / 'bin' / name)
    build_components.stage_text_frontend(out / 'text-frontend')


def stage_breeze(out, platform=sys.platform):
    built = build_components.breeze_server_windows() if platform == 'win32' else build_components.breeze_server_macos()
    out.mkdir(parents=True)
    shutil.copy2(built, out / built.name)


if __name__ == '__main__':
    target = Path(sys.argv[1])
    engine, breeze = (target / 'bin', target / 'text-frontend'), target / 'breeze'
    remove(*engine, breeze)
    try:
        stage(target)
    except (OSError, ValueError, subprocess.CalledProcessError) as error:
        remove(*engine)
        print(f'voice engine not staged, the app runs without a voice: {error}', flush=True)
    try:
        stage_breeze(breeze)
    except (OSError, ValueError, subprocess.CalledProcessError) as error:
        remove(breeze)
        print(f'breeze-server not staged, the app runs without the Breeze engine: {error}', flush=True)
