"""A C library a checkout builds from its vendored sources the first time a tool needs it; the app ships its own build."""
import hashlib
import os
from pathlib import Path
import subprocess
import sys
import threading

BUILD = Path(__file__).resolve().parents[1] / '.build'


def dev_library(name, native, sources, script, filename):
    """characters/.build/<name>/<first 16 hex of the sha256 over sources>/<filename>, built there first when missing by
    native/<script>.sh or .bat; OSError with the build's output when that fails."""
    sha = hashlib.sha256()
    for source in sources: sha.update((native / source).read_bytes())
    library = BUILD / name / sha.hexdigest()[:16] / filename
    if not library.exists():
        library.parent.mkdir(parents=True, exist_ok=True)
        partial = library.with_name(f'partial-{os.getpid()}-{threading.get_ident()}-{filename}')
        command = ['cmd', '/d', '/c', 'call', str(native / (script + '.bat'))] if sys.platform == 'win32' else ['bash', str(native / (script + '.sh'))]
        try:
            built = subprocess.run([*command, str(partial)], stdin=subprocess.DEVNULL, capture_output=True, encoding='utf-8', errors='replace')
            if built.returncode: raise OSError(f'building {filename} failed: ' + (built.stdout + built.stderr).strip())
            # Another caller may have built it first, and Windows cannot replace a DLL it has loaded.
            if not library.exists():
                try: os.replace(partial, library)
                except OSError:
                    if not library.exists(): raise
        finally:
            partial.unlink(missing_ok=True)
    return library
