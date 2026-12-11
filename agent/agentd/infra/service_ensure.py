"""Start a remote service (TTS, motion, an OpenAI-compatible model API) on demand: ssh runs its host's ensure script,
which answers `ready <s>` or `fail <why>`.

The remote side stops the service itself after it has been idle."""
import logging
import subprocess
import threading
import time

LOG = logging.getLogger(__name__)
TIMEOUT = 200.0  # seconds; covers a cold start
FRESH = 30.0  # seconds after a success in which request() runs nothing
NEGATIVE = 90.0  # seconds after a failure in which request() runs nothing, so wait_ready() answers False at once


class ServiceEnsurer:
    def __init__(self, service, host, script, run=subprocess.run, clock=time.monotonic):
        """service: the id in agentd's log line (tts, motion, llm)."""
        self.service, self.host, self.script = service, host, script
        self.run, self.clock = run, clock
        self._lock = threading.Lock()
        self._done = threading.Event()  # set once the latest ensure has ended
        self._done.set()
        self._ready = False  # the latest ensure's outcome
        self._ready_at = None  # clock time of the latest success
        self._failed_at = None  # clock time of the latest failure
        # callable(event, why, retry_after): ensure_started, then ensure_ready or ensure_failed, whose
        # retry_after is the clock time the negative cache ends
        self.on_change = lambda event, why, retry_after: None

    def request(self):
        """Run one ensure in the background; joins the one running, and skips while a success or failure is fresh."""
        with self._lock:
            if not self._done.is_set():
                return
            if self._ready_at is not None and self.clock() - self._ready_at < FRESH:
                return
            if self._failed_at is not None and self.clock() - self._failed_at < NEGATIVE:
                return
            self._done = done = threading.Event()
            self._ready = False  # until this ensure answers
        self.on_change("ensure_started", None, None)
        threading.Thread(target=self._ensure, args=(done,), daemon=True).start()

    def clear_negative(self):
        """Forget the latest failure, so the next request() runs an ensure."""
        with self._lock:
            self._failed_at = None

    def wait_ready(self, timeout):
        """Block until the current ensure ends or timeout passes; True only when it answered ready."""
        with self._lock:
            done = self._done
        return done.wait(max(0.0, timeout)) and self._ready

    def _ensure(self, done):
        try:
            start = self.clock()
            command = ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=5", "--", self.host, self.script, "ensure"]
            try:
                result = self.run(command, capture_output=True, text=True, errors="replace", timeout=TIMEOUT)
                lines = (result.stdout or "").splitlines()
                first = lines[0].strip() if lines else ""
                ready = result.returncode == 0 and first.split(" ")[0] == "ready"
                why = first or f"exit {result.returncode}"
            except subprocess.TimeoutExpired:
                ready, why = False, "timeout"
            except OSError as e:
                ready, why = False, type(e).__name__
            with self._lock:
                self._ready = ready
                if ready:
                    self._ready_at, self._failed_at = self.clock(), None
                else:
                    self._failed_at = self.clock()
                retry_after = None if ready else self._failed_at + NEGATIVE
            LOG.log(logging.INFO if ready else logging.WARNING, "%s ensure %s (%s) in %.1fs", self.service,
                    "ready" if ready else "fail", why, self.clock() - start)
            self.on_change("ensure_ready" if ready else "ensure_failed", why, retry_after)  # before waiters wake
        finally:
            # Without it an error the cases above miss would leave every later request() waiting on this ensure.
            done.set()
