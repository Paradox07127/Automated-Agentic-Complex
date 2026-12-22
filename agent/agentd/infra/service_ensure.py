"""Start a remote service (TTS, motion, an OpenAI-compatible model API) on demand: ssh runs its host's ensure script,
which answers `ready <s>` or `fail <why>`.

The remote side stops the service itself after it has been idle; `stop` stops a start no caller waits for any more."""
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
        self.why = None  # the latest failed ensure's answer (`fail <why>`, `exit <n>`, `timeout`, an OSError's class)
        self._owners = set()  # who asked for the running ensure (request's owner)
        self._withdrawn = False  # every owner of the running ensure cancelled it, which stopped the service
        self._answered = False  # the running ensure has its outcome; a request() from then on starts the next one
        self._stopped = threading.Event()  # set once the latest stop has ended
        self._stopped.set()
        # callable(event, why, retry_after): ensure_started, then ensure_ready or ensure_failed, whose
        # retry_after is the clock time the negative cache ends
        self.on_change = lambda event, why, retry_after: None

    def request(self, owner=None):
        """Run one ensure in the background; joins the one running, and skips while a success or failure is fresh.
        owner: who asks, for cancel()."""
        with self._lock:
            if not self._done.is_set() and not self._answered:
                self._owners.add(owner)  # after a withdraw, the ensure runs again once its stop ended
                return
            if self._ready_at is not None and self.clock() - self._ready_at < FRESH:
                return
            if self._failed_at is not None and self.clock() - self._failed_at < NEGATIVE:
                return
            self._done = done = threading.Event()
            self._ready = False  # until this ensure answers
            self._owners, self._withdrawn, self._answered = {owner}, False, False
            stopped = self._stopped
        self.on_change("ensure_started", None, None)
        threading.Thread(target=self._ensure, args=(done, stopped), daemon=True).start()

    def cancel(self, owner):
        """owner no longer waits for the running ensure; once none does, the remote script stops the service it
        starts, and its failure is not cached."""
        with self._lock:
            if self._done.is_set() or self._answered or owner not in self._owners:
                return
            self._owners.discard(owner)
            if self._owners:
                return
            self._withdrawn = True
            self._stopped = stopped = threading.Event()
        threading.Thread(target=self._stop, args=(stopped,), daemon=True).start()

    def _stop(self, stopped):
        try:
            result = self.run(self._command("stop"), capture_output=True, text=True, errors="replace", timeout=TIMEOUT)
            why = result.stdout.strip() or f"exit {result.returncode}"
        except (subprocess.TimeoutExpired, OSError) as e:
            why = type(e).__name__
        finally:
            stopped.set()
        LOG.info("%s ensure withdrawn: stop %s", self.service, why)

    def _command(self, verb):
        return ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=5", "--", self.host, self.script, verb]

    def clear_negative(self):
        """Forget the latest failure, so the next request() runs an ensure."""
        with self._lock:
            self._failed_at = None

    def wait_ready(self, timeout):
        """Block until the current ensure ends or timeout passes; True only when it answered ready."""
        with self._lock:
            done = self._done
        return done.wait(timeout) and self._ready

    def _ensure(self, done, stopped):
        """stopped: the stop to wait for before starting, since a stop that lands after the start ends the service."""
        try:
            start = self.clock()
            while True:
                stopped.wait()
                try:
                    result = self.run(self._command("ensure"), capture_output=True, text=True, errors="replace", timeout=TIMEOUT)
                    lines = result.stdout.splitlines()
                    first = lines[0].strip() if lines else ""
                    ready = result.returncode == 0 and first.split(" ")[0] == "ready"
                    why = first or f"exit {result.returncode}"
                except subprocess.TimeoutExpired:
                    ready, why = False, "timeout"
                except OSError as e:
                    ready, why = False, type(e).__name__
                with self._lock:
                    if self._withdrawn and self._owners:  # asked for again after its stop
                        self._withdrawn, stopped = False, self._stopped
                        continue
                    # Its stops ran; one may have ended before this start landed, so an answer of ready stops it again.
                    again = None
                    if ready and self._withdrawn:
                        self._stopped = again = threading.Event()
                    ready = ready and not self._withdrawn
                    self._ready = ready
                    if not self._withdrawn:
                        self.why = None if ready else why
                    if ready:
                        self._ready_at, self._failed_at = self.clock(), None
                    elif not self._withdrawn:
                        self._failed_at = self.clock()
                    retry_after = None if ready or self._withdrawn else self._failed_at + NEGATIVE
                    self._answered = True
                break
            if again is not None:
                self._stop(again)
            LOG.log(logging.INFO if ready else logging.WARNING, "%s ensure %s (%s) in %.1fs", self.service,
                    "ready" if ready else "fail", why, self.clock() - start)
            self.on_change("ensure_ready" if ready else "ensure_failed", why, retry_after)  # before waiters wake
        finally:
            # Without it an error the cases above miss would leave every later request() waiting on this ensure.
            done.set()
