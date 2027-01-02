import io
import json
import logging
from pathlib import Path
import queue
import re
import secrets
import subprocess
import threading
import time

from infra.fault import PLACES, fault
from infra.platform import new_group_options, release_group, signal_group, track_group
from infra.secrets import ModelError
from infra.urls import is_loopback

from .pi_config import pi_runner_environment
from .transport import (FAILURE_TEXT, MAX_FRAME, HarnessError, ManagedRunnerSession, cancelled_now, classify_failure,
                        failure_detail, record_frame)

PROTOCOL_VERSION = 1  # of C8, the frames pi_runner.mjs speaks
RUNNER = Path(__file__).with_name("pi_runner.mjs")
# Words of the failures no retry fixes; the second list's only for a service on this computer.
NO_RETRY = dict(FAILURE_TEXT)["model_tools_unsupported"]
NO_RETRY_LOCAL = ("econnrefused", "connection refused")


def told_fault(frame):
    """Whether frame tells an error of the runner itself, which goes to the error record."""
    if frame["type"] != "fault":
        return False
    at = [f"character_agent/harness/{RUNNER.name}:{line}:{column}" for line, column in frame["places"][:PLACES]]
    logging.getLogger(__name__).warning("Pi runner: %s", frame["error"],
                                        extra=fault(cause="internal", errors=[{"type": frame["error"], "at": at}]))
    return True


def list_models(node, runtime_dir, state_dir, provider, models_path=None):
    """models_path: the user's models.json that provider's models come from; None for Pi's own catalog.
    usual in the answer: the {api, base_url} most of the models are called with."""
    env = pi_runner_environment(state_dir)
    try:
        proc = subprocess.Popen([node, str(RUNNER)], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL, cwd=Path(state_dir).resolve() / "workspace", env=env, **new_group_options())
        track_group(proc)
    except OSError as error:
        raise ValueError("pi_runtime_unavailable") from error
    lines = queue.Queue()

    def read():
        line = b""
        try:
            while (line := proc.stdout.readline()) and told_fault(json.loads(line)):
                pass
        finally:
            lines.put(line)
    threading.Thread(target=read, name="pi-catalog-reader", daemon=True).start()
    try:
        # stdin stays open until the answer: the runner exits when it closes.
        proc.stdin.write((json.dumps({"v": 1, "type": "list_models", "runtime_dir": runtime_dir,
                                      "provider": provider, "models_path": models_path}) + "\n").encode())
        proc.stdin.flush()
        raw = lines.get(timeout=30)
    except OSError:
        raw = b""
    except queue.Empty:
        raise ValueError("sdk_startup_timeout") from None
    finally:
        try:
            try:
                proc.stdin.close()
                proc.wait(timeout=2)
            except (OSError, subprocess.TimeoutExpired):
                try:
                    signal_group(proc, force=True)
                except (ProcessLookupError, PermissionError):
                    pass
                proc.wait()
        finally:
            release_group(proc)
            proc.stdout.close()
    frame = json.loads(raw) if raw else {"type": "error", "code": "pi_runtime_unavailable"}
    if frame["type"] != "models":
        raise ValueError(frame["code"])
    return {key: frame[key] for key in ("providers", "models", "usual") if key in frame}


class PiProcess:
    """The Node runner, as the link of a session."""
    CLOSE_WAIT = 1
    at_work = False

    def __init__(self, argv, env, cwd):
        self.proc = subprocess.Popen(argv, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, cwd=cwd,
                                     env=env, bufsize=0, **new_group_options())
        track_group(self.proc)
        self.write_lock = threading.Lock()

    def start(self, receive):
        threading.Thread(target=self.read, args=(receive,), name="character-runner-reader", daemon=True).start()

    @property
    def running(self):
        return self.proc.poll() is None

    def send(self, message):
        raw = json.dumps({"v": PROTOCOL_VERSION, **message}, ensure_ascii=False, allow_nan=False).encode() + b"\n"
        if len(raw) > MAX_FRAME:
            raise HarnessError("frame_too_large")
        with self.write_lock:
            if not self.running:
                raise HarnessError("runner_not_running")
            # Before the write: once written, the runner's reply can be recorded first and the log reads out of order.
            record_frame("out", self, self.proc, message)
            try:
                self.proc.stdin.write(raw)
            except (OSError, ValueError) as error:
                raise HarnessError("runner_disconnected") from error

    def tell(self, message):
        """Sends message from a thread of its own; a runner that does not read it within CLOSE_WAIT is ended."""
        def work():
            blocked = threading.Timer(self.CLOSE_WAIT, self.end)
            blocked.start()
            try:
                self.send(message)
            except HarnessError as error:
                logging.getLogger(__name__).debug("Pi %s undelivered: %s", message["type"], error.code)
            finally:
                blocked.cancel()
        threading.Thread(target=work, name="character-runner-control", daemon=True).start()

    def stop_run(self, run_id):
        self.tell({"type": "interrupt", "run_id": run_id})

    def read(self, receive):
        last_seq = 0
        # The pipe itself is unbuffered: its readline makes one system call per byte.
        stdout = io.BufferedReader(self.proc.stdout)
        try:
            while raw := stdout.readline(MAX_FRAME + 1):
                if len(raw) > MAX_FRAME or not raw.endswith(b"\n"):
                    raise ValueError("oversized_frame")
                message = json.loads(raw)
                if not isinstance(message, dict) or message.get("v") != PROTOCOL_VERSION:
                    raise ValueError("invalid_protocol")
                if message["seq"] <= last_seq:
                    continue
                last_seq = message["seq"]
                record_frame("in", self, self.proc, message)
                receive(message)
        except (ValueError, OSError, TypeError, KeyError):
            receive({"type": "error", "code": "runner_protocol_error", "message": "Invalid harness response"})
            self.end()
        finally:
            stdout.close()
            receive(None)

    def end(self):
        for force in (False, True):
            try:
                signal_group(self.proc, force=force)
            except (ProcessLookupError, PermissionError):
                pass
            try:
                self.proc.wait(timeout=2)
                if force:
                    return
            except subprocess.TimeoutExpired:
                pass
        logging.getLogger(__name__).warning("Runner %s outlived SIGKILL", self.proc.pid)

    def close(self):
        self.tell({"type": "close"})
        try:
            self.proc.wait(timeout=self.CLOSE_WAIT)
        except subprocess.TimeoutExpired:
            pass
        # Also a descendant left behind after the runner exited.
        self.end()
        release_group(self.proc)
        self.proc.stdin.close()
        self.proc.stdout.close()


class ManagedPiSession(ManagedRunnerSession):
    UNAVAILABLE = "pi_runtime_unavailable"
    RUNNER = RUNNER
    credential = None
    # The key the last query carried: the provider may echo it in its error text.
    _sent_key = None
    # The provider's entry in the user's models.json the runner started with.
    _user_entry = None
    # () -> None, each time mcp_unavailable changes.
    on_mcp_change = None

    def __init__(self, *args):
        super().__init__(*args)
        self.account = {"provider": self.config.provider, "channel": "pi_" + self.config.auth_source,
                        "local": is_loopback(self._address())}
        # The user's Pi MCP servers that did not start or need a sign-in, by name.
        self.mcp_unavailable = []

    def _receive(self, link, events, message):
        if message and told_fault(message):
            return
        # Pi's servers start behind the ready event, so this can come between two runs.
        if message and message["type"] == "mcp_unavailable":
            self.mcp_unavailable[:] = message["names"]
            if self.on_mcp_change:
                self.on_mcp_change()
        else:
            super()._receive(link, events, message)

    def _ensure(self, system_prompt, cancelled=None):
        if self.config.models_path:
            from models.model_backends import user_providers
            try:
                entry = user_providers().get(self.config.provider)
            except ModelError as error:
                raise HarnessError(str(error)) from None
            if self.running and entry != self._user_entry:
                self.close()
            self._user_entry = entry
            if self.config.auth_source == "user_config":
                self._sent_key = entry and entry.get("apiKey")
        return super()._ensure(system_prompt, cancelled)

    def _queue(self, event, events):
        # The provider's error text is classified here and goes on as the failure's detail, without credentials.
        if event.get("type") == "result" and "error_message" in event:
            event = dict(event)
            text = event.pop("error_message")
            if event.get("stop_reason") == "length":
                event.update(error="output_truncated", failure={"code": "output_truncated"})
            elif event.get("subtype") == "max_budget":
                event.update(error="max_budget", failure={"code": "budget_limit"})
            elif event.get("subtype") != "cancelled":
                # pi-ai writes "<status>: <body>" or "<provider> API error (<status>): <body>"; Anthropic's SDK "<status> <body>".
                status = re.match(r"(?:[^\n(]*\()?(\d{3})\b", text)
                keys = (self.config.api_key, self._sent_key)
                for key in keys:
                    if key:
                        text = text.replace(key, "[redacted]")
                failure = classify_failure(event.get("subtype"), errors=[text],
                                           status=int(status.group(1)) if status else None,
                                           auth_source=self.config.auth_source, endpoint=self.config.base_url)
                where = self.config.base_url or "Pi catalog"
                failure["detail"] = failure_detail(f"{self.config.provider}/{self.config.model} via {where}: {text}", keys)
                event.update(error=event.get("subtype"), failure=failure)
        super()._queue(event, events)

    REFRESH_WAIT = 5  # seconds between two tries to renew a sign-in without a network

    def stream(self, prompt, *, cancelled=None, run_id=None, timeout=None, **options):
        run_id = run_id or secrets.token_hex(12)
        ends = None if timeout is None else time.monotonic() + timeout
        offline = False
        key = None
        # Like Pi's own calls, a sign-in that cannot be renewed for want of a network is tried until it is or the user stops.
        while self.credential is not None:
            try:
                key = self.credential()
                break
            except ValueError as error:
                if str(error) != "auth_unavailable" or not self.config.retry:
                    raise HarnessError(str(error)) from None
            if not offline:
                yield {"type": "network", "run_id": run_id, "ok": False}
            offline, again = True, time.monotonic() + self.REFRESH_WAIT
            while not cancelled_now(cancelled) and time.monotonic() < again:
                time.sleep(0.05)
            if cancelled_now(cancelled):
                yield {"type": "result", "success": False, "subtype": "cancelled", "run_id": run_id}
                return
            if ends is not None and time.monotonic() > ends:
                raise HarnessError("run_timeout")
        if offline:
            yield {"type": "network", "run_id": run_id, "ok": True}
        for event in super().stream(prompt, cancelled=cancelled, run_id=run_id,
                                    timeout=None if ends is None else ends - time.monotonic(), **options):
            # Only the stream holding the runner lock may change the key used for the query and redaction.
            if event["type"] == "ready" and key is not None:
                self._sent_key = key
            yield event

    def _address(self):
        """Where the model answers: the user's models.json names it for a provider of their own Pi."""
        from models.model_backends import pi_address
        return self.config.base_url or pi_address(self._user_entry or {}, self.config.model)

    def _send(self, message, link):
        if message["type"] == "query" and self.credential is not None:
            message = {**message, "api_key": self._sent_key}
        if message["type"] == "init":
            local = self.account["local"] = is_loopback(self._address())
            message = {**message, "config": self.config.wire(), "local": local, "offline": dict(FAILURE_TEXT)["network"],
                       "no_retry": NO_RETRY + (NO_RETRY_LOCAL if local else ())}
        super()._send(message, link)

    def _open(self, env):
        self.mcp_unavailable = []
        return PiProcess([self.config.node, str(self.RUNNER), self.config.runtime_dir], env,
                         Path(self.config.state_dir).absolute() / "workspace")

    def _environment(self):
        return pi_runner_environment(self.config.state_dir, self.config.native_tools, self.config.runtime_dir)
