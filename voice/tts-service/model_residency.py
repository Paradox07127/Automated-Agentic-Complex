"""Residency of up to MAX_MODELS runtimes and shared GPU admission, without importing torch."""
import contextlib
import os
from pathlib import Path
import subprocess
import time

MAX_MODELS = 3  # resident runtimes: switching profile or language among them loads nothing
PEAK_MIB = 4923  # measured single-model peak plus 20%
RESERVED_MIB = MAX_MODELS * PEAK_MIB  # the launcher's job reservation; tts_ondemand.sh writes the same
HEADROOM_MIB = 8192  # left free for other jobs on the shared ws GPU (a job file is set)
LOCAL_HEADROOM_MIB = 512  # left free on a GPU no other job registers on, such as the Windows host's own card
MIB = 1 << 20
LOCK_WAIT_SECONDS = 2


class GpuBudgetUnavailable(RuntimeError):
    pass


class InsufficientHeadroom(GpuBudgetUnavailable):
    pass


def process_usage():
    result = subprocess.run(
        ['nvidia-smi', '--query-compute-apps=pid,used_memory', '--format=csv,noheader,nounits'],
        capture_output=True, text=True, check=True, timeout=5)
    usage = {}
    for line in result.stdout.splitlines():
        pid, memory = line.split(',')
        usage[int(pid)] = usage.get(int(pid), 0) + int(memory)
    return usage


def fields(path):
    return dict(line.split('=', 1) for line in path.read_text(encoding='utf-8').splitlines() if '=' in line)


class GpuAdmission:
    def __init__(self, free_bytes, job=None, usage=process_usage, pid=None):
        self.free_bytes, self.job, self.usage = free_bytes, Path(job) if job else None, usage
        self.pid = os.getpid() if pid is None else pid

    def _check(self, loading):
        reserved = 0
        if self.job:
            own = fields(self.job)
            if int(own.get('pid', 0)) != self.pid or int(own.get('peakMiB', 0)) < RESERVED_MIB:
                raise GpuBudgetUnavailable('TTS requires its own registered GPU reservation')
            used = self.usage()
            if not loading and used.get(self.pid, 0) > int(own['peakMiB']):
                raise GpuBudgetUnavailable('TTS exceeded its registered GPU reservation')
            for path in self.job.parent.glob('*.txt'):
                if path == self.job:
                    continue
                entry = fields(path)
                peak = float(entry.get('peakMiB', float(entry.get('peakGiB', 0)) * 1024))
                reserved += max(0, peak - used.get(int(entry.get('pid', 0)), 0))
        needed = (HEADROOM_MIB if self.job else LOCAL_HEADROOM_MIB) + (PEAK_MIB if loading else 0)
        if self.free_bytes() / MIB - reserved < needed:
            raise InsufficientHeadroom('Insufficient shared GPU headroom for TTS')

    @contextlib.contextmanager
    def load(self):
        # Serialize the admission check and allocation with other shared GPU jobs.
        # Wait briefly for the lock, then fail closed; a request must not wait indefinitely.
        with contextlib.ExitStack() as stack:
            with unavailable():
                if self.job:
                    import fcntl  # only the ws launcher sets a job file; Windows has no fcntl
                    lock = stack.enter_context((self.job.parent / '.admit.lock').open('a'))
                    deadline = time.monotonic() + LOCK_WAIT_SECONDS
                    while True:
                        try:
                            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                            break
                        except BlockingIOError as error:
                            if time.monotonic() >= deadline:
                                raise GpuBudgetUnavailable('GPU admission is busy; retry later') from error
                            time.sleep(0.05)
                self._check(loading=True)
            yield
            with unavailable():
                self._check(loading=False)


@contextlib.contextmanager
def unavailable():
    """Admission state that cannot be read becomes GpuBudgetUnavailable; errors of the allocation itself pass through."""
    try:
        yield
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        raise GpuBudgetUnavailable('GPU admission state is unavailable') from error


class ModelResidency:
    """Up to MAX_MODELS admitted models, the least recently used evicted first. A failed load caches nothing."""
    def __init__(self, admission, cleanup):
        self.admission, self.cleanup = admission, cleanup
        self.models = {}

    def load(self, name, factory):
        if name in self.models:
            self.models[name] = self.models.pop(name)
            return self.models[name]
        while len(self.models) >= MAX_MODELS:
            self._evict_oldest()
        while True:
            model = None
            try:
                with self.admission.load():
                    model = factory()
                break
            except InsufficientHeadroom:
                # A card with room for fewer than MAX_MODELS (8 GiB) makes room from its own residents first.
                try:
                    self._close(model)
                finally:
                    model = None
                    self.cleanup()
                if not self.models:
                    raise
                self._evict_oldest()
            except BaseException:
                try:
                    self._close(model)
                finally:
                    model = None
                    self.cleanup()
                raise
        self.models[name] = model
        return model

    def _evict_oldest(self):
        old = self.models.pop(next(iter(self.models)))
        try:
            old.close()
        finally:
            del old
            self.cleanup()

    @staticmethod
    def _close(model):
        if model is not None:
            model.close()
