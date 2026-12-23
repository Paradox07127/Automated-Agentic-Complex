"""Remove idle runner actors and disposable native-history indexes under the product's runner directory, never the
user's native profile."""
from contextlib import closing
from dataclasses import dataclass
import os
from pathlib import Path
import re
import shutil
import sqlite3
import time

from infra import paths
from infra.platform import dir_lock_path, lock_dir

SQLITE_NAME = re.compile(r'state_[0-9]+\.sqlite')
RUNNER_BACKENDS = ('codex', 'pi', 'claude', 'acp')
OWNED_RUNNER = (paths.CHARACTER_AGENT, paths.RUNNER)  # the last parts of the product's runner location


def _inside(path, root):
    if not path.is_relative_to(root): return False
    current = path
    while current != root.parent:
        if current.is_symlink() or os.path.isjunction(current): return False
        if current == root: break
        current = current.parent
    return path.resolve().is_relative_to(root.resolve())


@dataclass(frozen=True)
class _ActorLease:
    lock: int
    directory: os.stat_result
    dir_fds: tuple[int, ...] = ()


def lock_runner_actor(actor):
    """Lock a managed job directory until the runner and cleanup both finish."""
    actor = Path(actor).absolute()
    if '..' in actor.parts or actor.parent.name != 'jobs': return None
    runner = actor.parents[2]
    if runner.parts[-2:] != OWNED_RUNNER or actor.parent.parent.name not in RUNNER_BACKENDS:
        return None
    if not _inside(actor, runner) or not _inside(dir_lock_path(actor), runner): return None
    return _ActorLease(*lock_dir(runner, actor))


def release_runner_actor(lease):
    # Closing, rather than LOCK_UN, preserves an inherited runner's lock.
    if lease is not None:
        for descriptor in (*lease.dir_fds, lease.lock): os.close(descriptor)


def remove_runner_actor(actor, lease):
    if lease is None: return
    try:
        if lease.dir_fds:
            parent, _ = lease.dir_fds
            current = os.stat(Path(actor).name, dir_fd=parent, follow_symlinks=False)
            if os.path.samestat(current, lease.directory):
                shutil.rmtree(Path(actor).name, dir_fd=parent)
        else:
            actor = Path(actor).absolute()
            if _inside(actor, actor.parents[2]) and os.path.samestat(actor.lstat(), lease.directory):
                shutil.rmtree(actor)
    except FileNotFoundError:
        pass


def purge_idle_runner_actors(runner, *, stopped=lambda: False):
    runner = Path(runner).absolute()
    if runner.parts[-2:] != OWNED_RUNNER:
        raise ValueError('unowned_native_cache_root')
    for backend in RUNNER_BACKENDS:
        for actor in (runner / backend / 'jobs').glob('*'):
            if stopped(): return
            if not _inside(actor, runner) or not actor.is_dir(): continue
            try:
                # Creating the lock changes mtime; preserve the original age.
                original = actor.stat()
                if time.time() - original.st_mtime <= 10 * 60: continue
                lease = lock_runner_actor(actor)
            except (BlockingIOError, FileNotFoundError): continue
            try:
                if lease is not None and os.path.samestat(original, lease.directory):
                    remove_runner_actor(actor, lease)
            finally: release_runner_actor(lease)


def purge_runner_indexes(runner):
    """Unlinks Codex's thread indexes under runner, disposable copies of the user's own session list."""
    runner = Path(runner).absolute()
    if runner.parts[-2:] != OWNED_RUNNER:
        raise ValueError('unowned_native_cache_root')
    # isolated-state-v1/sqlite is the runner's Codex sqlite_home (codex_runner.policy_settings).
    for directory in (runner / 'codex/isolated-state-v1/sqlite', *runner.glob('codex/jobs/*/isolated-state-v1/sqlite')):
        if not _inside(directory, runner) or not directory.is_dir(): continue
        lease, actor = None, directory.parents[1]
        try:
            if actor.parent.name == 'jobs':
                try: lease = lock_runner_actor(actor)
                except (BlockingIOError, FileNotFoundError): continue
                if lease is None: continue
            for path in directory.glob('state_*.sqlite'):
                if not SQLITE_NAME.fullmatch(path.name) or not _inside(path, runner): continue
                files = [path.with_name(path.name + suffix) for suffix in ('', '-wal', '-shm')]
                if any(file.is_symlink() or file.exists() and file.stat().st_nlink != 1 for file in files):
                    raise ValueError('native_cache_hardlink_refused')
                try:
                    with closing(sqlite3.connect(path.as_uri() + '?mode=ro', uri=True, timeout=1)) as db:
                        fields = {row[1] for row in db.execute('PRAGMA table_info(threads)')}
                except sqlite3.DatabaseError: continue  # not known to be Codex's index, so it stays
                if {'id', 'rollout_path', 'cwd', 'source'} <= fields:
                    for file in files: file.unlink(missing_ok=True)
        finally: release_runner_actor(lease)
