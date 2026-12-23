"""The importers' tools and C libraries: a checkout builds each from its vendored sources the first time it is needed; the app
ships its own builds, which the variables name."""
import functools
import hashlib
import os
from pathlib import Path
import subprocess
import sys
import threading

PACKAGE = Path(__file__).resolve().parent
BUILD = PACKAGE.parent / '.build'
WINDOWS = sys.platform == 'win32'
SCRIPT = PACKAGE / 'motion_import/native' / ('build.bat' if WINDOWS else 'build.sh')
# The build script's target: (the variable that names the app's build, the file's name, the pattern of its sources).
TARGETS = {
    'fbx': ('AAC_FBX_TOOL', 'fbx-tool.exe' if WINDOWS else 'fbx-tool', 'motion_import/native/*fbx*.[ch]'),
    # Windows only: macOS has its own afconvert.
    'music': ('AAC_MUSIC_TOOL', 'music-decode.exe', 'motion_import/native/music_decode.cpp'),
    'lzfse': ('AAC_LZFSE_LIB', 'lzfse-decode.dll' if WINDOWS else 'liblzfse-decode.dylib', 'motion_import/native/lzfse/*.[ch]'),
    'image': ('AAC_IMAGE_LIB', 'image-decode.dll' if WINDOWS else 'libimage-decode.dylib', 'model_import/native/*.[ch]'),
}


def path(target):
    return os.environ.get(TARGETS[target][0]) or str(built(target))


@functools.cache
def built(target):
    """characters/.build/<target>/<first 16 hex of the sha256 over the script and the sources>/<file name>, built there first
    when missing; OSError with the build's output when that fails."""
    _, filename, sources = TARGETS[target]
    sha = hashlib.sha256()
    for source in (SCRIPT, *sorted(PACKAGE.glob(sources))): sha.update(source.read_bytes())
    library = BUILD / target / sha.hexdigest()[:16] / filename
    if not library.exists():
        library.parent.mkdir(parents=True, exist_ok=True)
        partial = library.with_name(f'partial-{os.getpid()}-{threading.get_ident()}-{filename}')
        command = ['cmd', '/d', '/c', 'call'] if WINDOWS else ['bash']
        try:
            run = subprocess.run([*command, str(SCRIPT), target, str(partial)], stdin=subprocess.DEVNULL, capture_output=True, encoding='utf-8', errors='replace')
            if run.returncode: raise OSError(f'building {filename} failed: ' + (run.stdout + run.stderr).strip())
            # Another caller may have built it first, and Windows cannot replace a DLL it has loaded.
            if not library.exists():
                try: os.replace(partial, library)
                except OSError:
                    if not library.exists(): raise
        finally:
            partial.unlink(missing_ok=True)
    return library
