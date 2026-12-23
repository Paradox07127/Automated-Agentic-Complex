import json
from pathlib import Path
import queue
import re
import secrets
import subprocess
import threading
import time

from infra.platform import new_group_options, release_group, signal_group, track_group
from infra.secrets import ModelError
from infra.urls import is_loopback

from .pi_config import pi_runner_environment
from .transport import (FAILURE_TEXT, HarnessError, ManagedRunnerSession, cancelled_now, classify_failure,
                        failure_detail)

RUNNER = Path(__file__).with_name("pi_runner.mjs")
PI_LIMITS = {"max_budget": "budget_limit", "max_turns": "turn_limit"}
# Words of the failures no retry fixes; the second list's only for a service on this computer.
NO_RETRY = dict(FAILURE_TEXT)["model_tools_unsupported"]
NO_RETRY_LOCAL = ("econnrefused", "connection refused")


def list_models(node, runtime_dir, state_dir, provider, models_path=None):
    """models_path: the user's models.json that provider's models come from; None for Pi's own catalog."""
    env = pi_runner_environment(state_dir)
    try:
        proc = subprocess.Popen([node, str(RUNNER)], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL, cwd=Path(state_dir).resolve() / "workspace", env=env, **new_group_options())
        track_group(proc)
    except OSError as error:
        raise ValueError("pi_runtime_unavailable") from error
    lines = queue.Queue()
    threading.Thread(target=lambda: lines.put(proc.stdout.readline()), name="pi-catalog-reader",
                     daemon=True).start()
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
    return {"providers": frame["providers"], "models": frame["models"]}


class ManagedPiSession(ManagedRunnerSession):
    UNAVAILABLE = "pi_runtime_unavailable"
    PREWARM_FRAME = False
    RUNNER = RUNNER
    credential = None
    # The key the last query carried: the provider may echo it in its error text.
    _sent_key = None
    service_ready = None
    # The provider's entry in the user's models.json the runner started with.
    _user_entry = None

    def _ensure(self, system_prompt, cancelled=None):
        if self.config.models_path:
            from models.model_backends import user_providers
            try:
                entry = user_providers().get(self.config.provider)
            except ModelError as error:
                raise HarnessError(str(error)) from None
            if self.running and entry != self._user_entry:
                self.close()
            self._user_entry, self._sent_key = entry, entry and entry["apiKey"]
        return super()._ensure(system_prompt, cancelled)

    def _queue(self, event, events, proc):
        # The provider's error text is classified here and goes on as the failure's detail, without credentials.
        if event.get("type") == "result" and "error_message" in event:
            event = dict(event)
            text = event.pop("error_message")
            if event.get("stop_reason") == "length":
                event.update(error="output_truncated", failure={"code": "output_truncated"})
            elif event.get("subtype") in PI_LIMITS:
                event.update(error=event["subtype"], failure={"code": PI_LIMITS[event["subtype"]]})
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
        super()._queue(event, events, proc)

    def stream(self, prompt, *, cancelled=None, run_id=None, timeout=None, **options):
        run_id = run_id or secrets.token_hex(12)
        if self.service_ready is not None:
            # Before the stream lock: a start can take minutes, and a cancel or the caller's timeout ends the wait.
            started = time.monotonic()
            ready = self.service_ready(cancelled=lambda: cancelled_now(cancelled), timeout=timeout)
            if cancelled_now(cancelled):
                yield {"type": "result", "success": False, "subtype": "cancelled", "run_id": run_id}
                return
            if timeout is not None:
                timeout -= time.monotonic() - started
            if not ready:
                raise HarnessError("run_timeout" if timeout is not None and timeout <= 0 else "llm_ensure_failed")
        yield from super().stream(prompt, cancelled=cancelled, run_id=run_id, timeout=timeout, **options)

    def _address(self):
        """Where the model answers: the user's models.json names it for a provider of their own Pi."""
        entry = self._user_entry or {}
        model = next((m for m in entry.get("models") or () if m.get("id") == self.config.model), {})
        return self.config.base_url or model.get("baseUrl") or entry.get("baseUrl") or ""

    def _write(self, message, proc=None):
        if message["type"] == "query" and self.credential is not None:
            try:
                message = {**message, "api_key": self.credential()}
                self._sent_key = message["api_key"]
            except ValueError as error:
                raise HarnessError(str(error)) from None
        if message["type"] == "init":
            local = is_loopback(self._address())
            message = {**message, "no_retry": NO_RETRY + (NO_RETRY_LOCAL if local else ())}
            if local and self._user_entry:  # costs nothing; decided at each start, as the user can change the address
                message["config"] = {**message["config"], "unpriced_usd_per_mtok": {"input": 0, "output": 0}}
        super()._write(message, proc)

    def _command(self):
        return [self.config.node, str(self.RUNNER), self.config.runtime_dir]

    def _environment(self):
        return pi_runner_environment(self.config.state_dir)
