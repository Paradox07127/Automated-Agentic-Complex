"""Never fetches and never reads file contents."""
import functools
import os
from pathlib import Path
import shutil
import subprocess

# A checkout's own config can name programs git runs; agentd's read-only calls turn those off.
HARDENED = ("-c", "core.fsmonitor=false", "-c", f"core.hooksPath={os.devnull}", "-c", "core.pager=cat",
            "-c", "log.showSignature=false")


@functools.cache
def _available():
    """/usr/bin/git without the Command Line Tools asks the user to install them on every call."""
    if shutil.which("git") != "/usr/bin/git":
        return shutil.which("git") is not None
    try:
        return subprocess.run(["xcode-select", "-p"], capture_output=True, timeout=5).returncode == 0
    except (OSError, subprocess.SubprocessError):
        return False


def run(cwd, args, timeout, **options):
    """None when git is unavailable."""
    if not _available():
        return None
    env = {key: value for key, value in os.environ.items() if not key.upper().startswith("GIT_")}
    return subprocess.run(["git", "--no-optional-locks", *HARDENED, *args], cwd=cwd, env=env, stdin=subprocess.DEVNULL,
                          capture_output=True, timeout=timeout, **options)


def project_root(cwd):
    probe = Path(cwd)
    while not probe.is_dir() and probe != probe.parent:
        probe = probe.parent
    try:
        found = run(str(probe), ("rev-parse", "--path-format=absolute", "--git-common-dir"), 5,
                    text=True, encoding="utf-8")
    except (OSError, subprocess.SubprocessError):
        return cwd
    if found is None:
        return cwd
    common = found.stdout.strip()
    return os.path.dirname(common) if found.returncode == 0 and os.path.basename(common) == ".git" else cwd
