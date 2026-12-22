"""Pi's Node SDK behind Agentic Complex's existing private stream/tool IPC contract."""
import ipaddress
import json
from pathlib import Path
import queue
import re
import secrets
import subprocess
import threading
import time
from urllib.parse import urlsplit

from infra.platform import connect_tcp, new_group_options, release_group, signal_group, track_group

from .pi_config import PiConfig, pi_runner_environment
from .transport import MAX_FRAME, HarnessError, ManagedRunnerSession, cancelled_now, classify_failure, failure_detail
from .transport import FAILURE_TEXT, LOCAL_REFUSED

RUNNER = Path(__file__).with_name("pi_runner.mjs")
# pi_runner's result subtype when a run stops at config max_budget_usd or max_turns -> its failure code.
PI_LIMITS = {"max_budget": "budget_limit", "max_turns": "turn_limit"}
# classify_failure's own rules, sent with init: pi_runner stops Pi's automatic retry of a failure they give one of `codes`.
NO_RETRY = {"local": ["local_model_offline", LOCAL_REFUSED.pattern],
            "classes": [[code, list(parts)] for code, parts in FAILURE_TEXT],
            "codes": ["local_model_offline", "model_tools_unsupported"]}


def list_models(node, runtime_dir, state_dir, provider, timeout=30.0):
    """Pi's offline catalog from a runner of its own: {providers, models of `provider`}; no key, no network.
    `provider` None lists only the providers."""
    env = pi_runner_environment(state_dir)
    try:
        proc = subprocess.Popen([node, str(RUNNER)], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL, cwd=str(Path(state_dir).resolve() / "workspace"), env=env,
            bufsize=0, close_fds=True, **new_group_options())
        track_group(proc)
    except OSError as error:
        raise ValueError("pi_runtime_unavailable") from error
    lines = queue.Queue()
    threading.Thread(target=lambda: lines.put(proc.stdout.readline(MAX_FRAME + 1)), name="pi-catalog-reader",
                     daemon=True).start()
    try:
        # stdin stays open until the answer: the runner exits when it closes.
        proc.stdin.write((json.dumps({"v": 1, "type": "list_models", "runtime_dir": runtime_dir,
                                      "provider": provider}) + "\n").encode())
        proc.stdin.flush()
        raw = lines.get(timeout=timeout)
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
    try:
        frame = json.loads(raw) if raw else {"code": "pi_runtime_unavailable"}
    except ValueError:
        frame = None
    if not isinstance(frame, dict):
        raise ValueError("pi_runner_error")
    if frame.get("type") != "models":
        raise ValueError(frame.get("code") or "pi_runner_error")
    return {"providers": frame["providers"], "models": frame["models"]}


class ManagedPiSession(ManagedRunnerSession):
    """Pi's Node runner over the shared runner IPC."""
    UNAVAILABLE = "pi_runtime_unavailable"
    # It loads Pi's SDK meanwhile; the first query's init, which needs that query's system prompt and tools, only
    # builds the session.
    PREWARM_FRAME = False
    RUNNER = RUNNER

    def __init__(self, config: PiConfig, tool_definitions=None, tool_handler=None, permission_handler=None, *,
                 runner_path=None, credential=None, on_ready=None, service_ready=None):
        super().__init__(config, tool_definitions, tool_handler, permission_handler, runner_path=runner_path)
        # () -> the connection's current key, sent with every query.
        self.credential = credential
        # The key the last query carried: the provider may echo it in its error text.
        self._sent_key = None
        # (ready frame) -> None, each time a runner starts.
        self.on_ready = on_ready
        # (cancelled=, timeout=) -> whether the compatible API can take a query, asked before each one (it may start
        # the API).
        self.service_ready = service_ready

    def _queue(self, event, events, proc):
        # The provider's error text is classified here and goes on as the failure's detail, without credentials.
        if event.get("type") == "result" and "error_message" in event:
            event = dict(event)
            text = event.pop("error_message")
            if event.get("stop_reason") == "length":
                # A retry hits the same output limit.
                event.update(error="output_truncated", failure={"code": "output_truncated", "retryable": False})
            elif event.get("subtype") in PI_LIMITS:
                # The run reached the user's own limit, not the provider's quota.
                event.update(error=event["subtype"], failure={"code": PI_LIMITS[event["subtype"]], "retryable": False})
            elif event.get("subtype") != "cancelled":
                # pi-ai writes "<status>: <body>" or "<provider> API error (<status>): <body>"; Anthropic's SDK "<status> <body>".
                status = re.match(r"(?:[^\n(]*\()?(\d{3})\b", text)
                keys = (self.config.api_key, self._sent_key)
                for key in keys:
                    if key:
                        text = text.replace(key, "[redacted]")
                failure = classify_failure(event.get("subtype"), errors=[text],
                                           status=int(status.group(1)) if status else None,
                                           auth_source=self.config.auth_source)
                # Which service answered: the gateway's address tells its own error from the model's.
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
        refused = self._refused()
        if refused:
            events = queue.Queue()
            self._queue({"type": "result", "run_id": run_id, "success": False, "subtype": "model_error",
                         "stop_reason": "error", "error_message": refused}, events, None)
            yield events.get_nowait()
            return
        yield from super().stream(prompt, cancelled=cancelled, run_id=run_id, timeout=timeout, **options)

    def _refused(self):
        """The error text of a refused connection when base_url is on this machine and nothing listens there, which Pi
        would retry for seconds; else None."""
        try:
            url = urlsplit(self.config.base_url or "")
            host, port = url.hostname, url.port or (443 if url.scheme == "https" else 80)
            if host != "localhost" and not ipaddress.ip_address(host or "").is_loopback:
                return None
        except ValueError:
            return None
        try:
            connect_tcp((host, port), 2).close()
        except ConnectionRefusedError:
            return f"connect ECONNREFUSED {host}:{port}"
        except OSError:
            pass
        return None

    def _write(self, message, proc=None):
        if message["type"] == "query" and self.credential is not None:
            try:
                message = {**message, "api_key": self.credential()}
                self._sent_key = message["api_key"]
            except ValueError as error:
                raise HarnessError(str(error)) from None
        if message["type"] == "init":
            message = {**message, "no_retry": NO_RETRY}
        super()._write(message, proc)

    def _command(self):
        # The runtime directory lets the runner import the SDK before its init arrives.
        return [self.config.node, str(self.runner_path), str(self.config.runtime_dir)]

    def _environment(self):
        return pi_runner_environment(self.config.state_dir)

    def _cwd(self):
        return str(Path(self.config.state_dir).resolve() / "workspace")

    def _on_ready(self, event):
        if self.on_ready is not None:
            self.on_ready(event)
