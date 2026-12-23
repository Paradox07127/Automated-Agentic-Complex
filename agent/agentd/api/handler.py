"""The HTTP Handler: the guard every request passes, the dispatch to each route's owner, replies and SSE."""
from contextlib import ExitStack
import datetime
import functools
import hashlib
import hmac
from http.server import BaseHTTPRequestHandler
from importlib import import_module
import json
import re
import sqlite3
import sys
import threading
import time
from urllib.parse import parse_qs, urlparse

from api import confirm_gate
from api.character import CharacterMixin
from api.context import IMAGE_FIELDS, ContextInputMixin
from api.diag import DiagMixin
from api.episodes import EpisodesMixin
from api.hooks import HooksMixin
from api.memory import MemoryMixin
from api.observation import ObservationMixin
from api.plugins import PluginsMixin
from api.sessions import SessionsMixin
from api.settings import SettingsMixin
from api.speech import SpeechMixin
from api.voice_models import VoiceModelsMixin
from api.voice_refs import VoiceRefsMixin
from brain import look
from brain.language import localized
from models import capabilities
from observation.blacklist import ALLOW_FIELDS
from observation.privacy import forget_rescoped
from personal.commitments import TRANSITIONS
from daemon.constants import VIEW_FRESH, RECEIPTS_KEPT, SEEN
from daemon.rituals_glue import TAP_REGION_TEXT
from sessions.events import normalize_claude
from route_registry import COMMITMENT_PATH, REGISTRY, SERVER, SESSION_PATH, reads_no_body
from infra import plugins
from infra.localtime import midnight, wall
from infra.numbers import finite_number
from infra.request_schemas_generated import REQUEST_SCHEMAS
from infra.schema import first_problem
from infra.secrets import ModelError
from infra.store import checkpoint
from tools import install_hooks
from api.views import _fact_text, _query_date
from daemon.error_record import SLUG

NORMALIZERS = {"/hook/claude": normalize_claude}
MAX_BODY = 32 * 1024 * 1024
DRAIN_TIMEOUT = 2  # seconds finish waits for the rest of a body no handler read
C6_CONTRACT = "v1"  # /health and C9 --describe report it
IDEMPOTENCY_KEY_MAX = 128  # bytes of an Idempotency-Key header
# Endpoints that store nothing while observation is paused.
PAUSED_INPUTS = ("/context/attention", "/context/events", "/context/timeline", "/context/browser", "/context/text",
                 "/context/image")
# These observations and receipts don't change the character's runtime settings or
# readiness. Rebuilding it on every picture, pose or playback event contacts the
# desktop bridge even while the user is only dictating a question.
_RUNTIME_NEUTRAL = frozenset((*PAUSED_INPUTS, "/live/frame", "/live/invalidate", "/live/input", "/trace/events",
                              "/speech/playback", "/user/coarse", "/context/panel", "/annotations/gone", "/behavior/receipts",
                              "/behavior/unit_states", "/behavior/motion_state", "/behavior/body_state",
                              "/behavior/window_scene", "/avatar/looks/receipts", "/desktop/inbox/unread",
                              "/desktop/inbox/read", "/desktop/inbox/unread/open", "/hook/claude"))
# Hook disconnect error details by reply language code; "harness" (None) takes the Chinese ones.
HOOK_DETAILS = {
    "zh-Hans": {"hook_file_unavailable": "后台尚未定位此工具的配置文件，请重启后台服务后重试",
                "hook_settings_unreadable_or_changed": "配置无法解析或正在被其他程序修改，请重新检查后重试",
                "hook_settings_write_failed": "无法读取或写入配置文件，请检查文件权限后重试"},
    "en": {"hook_file_unavailable":
               "The background service has not found this tool's settings file yet; restart it and try again",
           "hook_settings_unreadable_or_changed":
               "The settings cannot be parsed or another program is changing them; check them and try again",
           "hook_settings_write_failed":
               "The settings file cannot be read or written; check its permissions and try again"},
    "ja": {"hook_file_unavailable": "バックグラウンドがこのツールの設定ファイルをまだ見つけていません。再起動してからもう一度お試しください",
           "hook_settings_unreadable_or_changed": "設定を解析できないか、別のプログラムが変更中です。確認してからもう一度お試しください",
           "hook_settings_write_failed": "設定ファイルを読み書きできません。ファイルの権限を確認してからもう一度お試しください"}}
# (method, path) of the routes that answer 409 no_character while the library has no character.
CHARACTER_ROUTES = frozenset({
    ("GET", "/character/state"), ("GET", "/character/state/history"), ("DELETE", "/character/state"),
    ("PUT", "/character/state/switch"), ("POST", "/say"), ("POST", "/voice/test"),
    ("POST", "/interaction/tap"), ("POST", "/interaction/gift"), ("POST", "/motions/generate"), ("POST", "/character"),
    ("POST", "/character/prepare"), ("POST", "/character/commit"), ("POST", "/character/abort")})


# (method, literal path) -> (registry index, first such route); method -> [(registry index, pattern route)].
_LITERAL, _PATTERNS = {}, {}
for _at, _route in enumerate(REGISTRY):
    if isinstance(_route.path, str):
        _LITERAL.setdefault((_route.method, _route.path), (_at, _route))
    else:
        _PATTERNS.setdefault(_route.method, []).append((_at, _route))


def _find(method, path):
    """The first registry route for method and path, with the pattern's match (None for a literal path)."""
    at, route = _LITERAL.get((method, path), (len(REGISTRY), None))
    for before, pattern in _PATTERNS.get(method, ()):
        if before > at:  # the literal route comes first in the registry
            break
        if match := pattern.path.fullmatch(path):
            return pattern, match
    return route, None


def _plugin_off(route):
    if route.user_data:
        return None
    return route.plugin if route.plugin and not plugins.on(route.plugin) else route.shared_plugins[0] \
        if route.shared_plugins and not any(map(plugins.on, route.shared_plugins)) else None


class RequestReadTimeout(TimeoutError):
    """The client's request body has stopped arriving."""


def _answers_500(method):
    """An uncaught exception before any status line is sent answers 500 instead of dropping the connection."""
    @functools.wraps(method)
    def handle(self):
        self._replied = False
        stage = self.server.startup_stage
        if stage != "ready" and self.command == "GET" and urlparse(self.path).path == "/health":
            return self.json(200, {"status": "starting", "stage": stage, "degraded": self.server.degraded,
                                    "c6_contract": C6_CONTRACT})
        # File-based clients can connect during publication; health waits for both runtime files.
        if stage not in ("publishing", "ready"):
            self._error_recorded = True  # waiting for startup is no error
            return self.json(503, {"error": "starting"})
        try:
            return method(self)
        except RequestReadTimeout:
            raise  # BaseHTTPRequestHandler closes the timed-out connection.
        except Exception as error:
            if self._replied:
                raise
            if isinstance(error, sqlite3.ProgrammingError) and self.server.closing:
                self._error_recorded = True  # shutdown closed a store this in-flight request still used
                return self.json(503, {"error": "shutting_down"})
            self.server.handle_error(self.request, self.client_address)
            route = self._route_name()
            from brain.egress import redact
            first = str(error).splitlines()[0] if str(error) else ""
            if first:
                first = redact(first)[0]
            self.server.errors.record("internal_error", f"{route}: {type(error).__name__}: {first}", req=route)
            self._error_recorded = True
            self.json(500, {"error": "internal_error", "route": f"{self.command} {urlparse(self.path).path}"})
    return handle


class Handler(BaseHTTPRequestHandler, HooksMixin, SessionsMixin, MemoryMixin, EpisodesMixin, ObservationMixin, ContextInputMixin, SpeechMixin, VoiceModelsMixin, VoiceRefsMixin, DiagMixin, CharacterMixin, SettingsMixin, PluginsMixin):
    protocol_version = "HTTP/1.1"
    # True while the request carries a body that no handler has read yet; set per request in parse_request.
    _unread_body = False
    _checked_body = ()  # (body,) once parse_request has read and checked the body against the route's request schema
    _replied = False
    _error_recorded = False  # _answers_500 recorded this request's error itself

    def log_message(self, *_args):
        pass  # Hook bodies carry prompts and tool input; never log them.

    def send_response(self, code, message=None):
        self._replied = True
        super().send_response(code, message)

    def parse_request(self):
        self._error_recorded = False  # one handler serves every request of a keep-alive connection
        self._checked_body = ()
        if not super().parse_request():
            return False
        hosts = self.headers.get_all("Host", [])
        host = re.fullmatch(r"(?:127\.0\.0\.1|localhost|\[::1\])(?::([0-9]+))?", hosts[0], re.I) \
            if len(hosts) == 1 else None
        has_body = bool(self.headers.get("Content-Length", "0").strip().lstrip("0")
                        or self.headers.get("Transfer-Encoding"))
        self._unread_body = has_body
        if host is None or host[1] is not None and host[1].lstrip("0") != str(self.server.server_port):
            code, error = 400, "invalid_host"
        elif "Origin" in self.headers or any(value != "none" for value in self.headers.get_all("Sec-Fetch-Site", [])):
            code, error = 403, "cross_site"
        elif self.command == "OPTIONS":
            code, error = 405, "method_not_allowed"
        elif self.command in ("POST", "PUT", "PATCH") and has_body and "Content-Type" in self.headers \
                and self.headers.get_content_type() != "application/json":
            code, error = 415, "unsupported_media_type"
        else:
            self.route, self.route_match = _find(self.command, urlparse(self.path).path)
            if self.route is None:
                code, error = 404, "not_found"
            elif self.route.tokens and self.server.startup_stage not in ("publishing", "ready"):
                # Before the check: a client may still hold the previous run's token until publishing.
                code, error = 503, "starting"
                self._error_recorded = True
            elif self.route.tokens and not any(getattr(self.server, name) and self._auth(getattr(self.server, name))
                                               for name in self.route.tokens):
                code, error = 401, "unauthorized"
            else:
                # A route of a plug-in that is off answers plugin_off in _dispatch whatever its body.
                return self.route.request is None or _plugin_off(self.route) is not None or self._check_body()
        self.close_connection = True
        self.json(code, {"error": error})
        return False

    def _check_body(self):
        """Reads the body of a route with a request schema; a body that does not fit answers 400 with its first path."""
        try:
            body = self.body()
        except ValueError as error:
            self.json(400, {"error": str(error)})
            return False
        path = first_problem(REQUEST_SCHEMAS[self.route.request], body)
        if path is not None:
            self.json(400, {"error": "invalid_payload", "path": path})
            return False
        self._checked_body = (body,)
        return True

    def _route_name(self):
        """`<method> <registry path>`, a pattern's ":param" form; `-` for no route: never a query or an id."""
        route = getattr(self, "route", None)
        path = "-" if route is None else route.path if isinstance(route.path, str) \
            else route.templates[0] if route.templates else "-"
        return f"{self.command} {path}"

    def json(self, code, data):
        reply = data.get("error") if isinstance(data, dict) else None
        # A request made for a character no longer current is an expected race, not an agentd error; a plug-in switched
        # off or no character chosen is a state.
        if code >= 400 and not self._error_recorded and reply not in ("character_changed", "plugin_off", "no_character"):
            route = self._route_name()
            error = reply if isinstance(reply, str) and SLUG.fullmatch(reply) else f"http_{code // 100}xx"
            detail = data.get("detail") if isinstance(data, dict) else None
            self.server.errors.record(error, f"{route} {code}", detail=detail if isinstance(detail, str) else None, req=route)
        raw = json.dumps(data, ensure_ascii=False).encode()
        if self._unread_body:
            self.close_connection = True  # leftover body bytes would be parsed as the next request
        try:
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(raw)))
            if self.close_connection:
                self.send_header("Connection", "close")
            self.end_headers()
            self.wfile.write(raw)
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            # Closing a panel or cancelling a fetch is an expected disconnect.
            # Do not turn it into duplicate handler tracebacks or retry a reply.
            self.close_connection = True

    def send_bytes(self, data, content_type):
        self.send_response(200)
        self.send_header("Content-Type", content_type)
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def _no_content(self):
        self.send_response(204)
        self.send_header("Content-Length", "0")
        self.end_headers()

    def finish(self):
        # A close with the body unread resets the connection, and Windows then drops the reply the client has not read.
        if self._unread_body and not self.headers.get("Transfer-Encoding"):
            try:
                size = int(self.headers.get("Content-Length", "0"))
                if 0 < size <= MAX_BODY:
                    self.connection.settimeout(DRAIN_TIMEOUT)
                    while size > 0 and (chunk := self.rfile.read(min(size, 1 << 16))):
                        size -= len(chunk)
            except (OSError, ValueError):
                pass
        super().finish()

    def _auth(self, token):
        value = self.headers.get("Authorization", "")
        return value.startswith("Bearer ") and hmac.compare_digest(value[7:].encode(), token.encode())

    def _resetting(self):
        """True once a 503 resetting is sent: no write lands while POST /reset runs."""
        if not self.server.resetting:
            return False
        self.json(503, {"error": "resetting"})
        return True

    def body(self):
        if self._checked_body:
            return self._checked_body[0]
        size = int(self.headers.get("Content-Length", "0"))
        # RFC 9112 §6.1: a request with both Transfer-Encoding and Content-Length must end the connection.
        if not 0 < size <= MAX_BODY or self.headers.get("Transfer-Encoding"):
            self.close_connection = True
            raise ValueError("invalid_body_size")
        self._unread_body = False
        try:
            raw = self.rfile.read(size)
        except TimeoutError as error:
            raise RequestReadTimeout() from error
        try:
            return json.loads(raw)
        except ValueError:  # JSONDecodeError and UnicodeDecodeError: the text would reach the client as its code
            raise ValueError("invalid_payload") from None

    def body_or_none(self):
        """The JSON body, or None for a missing, oversized or malformed one: routes that answer both alike."""
        try:
            return self.body()
        except ValueError:
            return None

    @_answers_500
    def do_GET(self):
        try:
            self._dispatch()
        except ModelError as error:
            self.json(503, {"error": str(error)})
        finally:
            # Settings, sign-ins, keys and the character all change through writes; the notice compares the snapshot.
            if self.command != "GET" and self.server.runtime_notice is not None and self.route.path not in _RUNTIME_NEUTRAL:
                self.server.runtime_notice.poke()

    do_POST = do_PUT = do_PATCH = do_DELETE = do_GET

    def _dispatch(self):
        """Hands the request to the owner of the route parse_request matched."""
        route, path = self.route, urlparse(self.path).path
        off = _plugin_off(route)
        if off is not None:
            self._error_recorded = True  # pages read plugin_off as a state (isPluginOff), not a failure
            return self.json(409, {"error": "plugin_off", "plugin": off})
        if self.server.no_character and (self.command, path) in CHARACTER_ROUTES:
            return self.json(409, {"error": "no_character"})
        if self.command != "GET":
            if path not in ("/reset", "/interaction/gift") and self._resetting():
                return
            if path not in ("/integrations/hooks/disconnect", "/context/privacy/sync"):
                self.server.sync_privacy()
            if confirm_gate.refused(self, path):
                return
        if route.owner != SERVER and import_module(route.owner).route(self, self.command, path):
            return
        if route.owner != SERVER:  # the owner's route() declined a path the registry matched
            return self.json(404, {"error": "not_found"})
        groups = self.route_match.groups() if self.route_match else ()
        if self.command == "POST" and path not in ("/integrations/hooks/disconnect", "/context/privacy/sync"):
            return self._post(route.action, groups)
        getattr(self, route.action)(*groups)

    def _post(self, action, groups):
        """A handler-owned POST's steps before its action: the shutdown guard, then the body."""
        path = urlparse(self.path).path
        session_match = SESSION_PATH.match(path)
        commitment_match = COMMITMENT_PATH.match(path)
        if self.server.closing and (path in ("/sessions", "/say") or session_match):
            return self.json(503, {"error": "shutting_down"})
        if path == "/reset":
            return getattr(self, action)()
        try:
            body = None if reads_no_body(self.route, path) else self.body()
        except ValueError as e:
            if path == "/interaction/gift":
                return self.json(400, {"error": "invalid_payload"})
            if commitment_match and commitment_match.group(2) == "snooze":
                return self.json(400, {"error": "invalid_payload", "field": "minutes"})
            return self.json(400, {"error": str(e)})
        # A failure report stores nothing and closes its request, which would otherwise hold its budget until it expires.
        failure = path == "/context/image" and isinstance(body, dict) and not any(f in body for f in IMAGE_FIELDS)
        if path in PAUSED_INPUTS and self.server.screen_paused() and not failure:
            return self.json(200, {"paused": True})
        getattr(self, action)(*groups, body=body)

    # GET actions

    def _health(self):
        return self.json(200, {"status": "ok", "degraded": self.server.degraded, "c6_contract": C6_CONTRACT})

    def _browser_policy(self):
        attention = self.server.attention
        enabled = (attention is not None and not self.server.screen_paused()
                   and not self.server.resetting and attention.browser_capture_allowed())
        policy = {"enabled": enabled, "text_enabled": enabled and self.server.page_text_allowed()}
        if enabled and self.server.live.active() and plugins.on("computer_use"):
            policy["live"] = True
        return self.json(200, policy)

    def _agent_snapshot(self):
        # Read the locked watermark before any body so changes during collection remain replayable.
        state = self.server.feed.stream_state()
        snapshot = {"stream_epoch": state["stream_epoch"], "seq": state["latest_seq"]}
        from character_agent.routes import http as agent_http, task_understanding_http
        import control_panel

        def read_part(part, route_path, fn):
            route, _ = _find("GET", route_path)
            if _plugin_off(route) is not None:
                snapshot[part] = None
                return
            code, body = fn()
            unavailable = code == 503 or code == 409 and (
                body.get("error") == "plugin_off" or part == "conversations" and body.get("error") == "no_character")
            snapshot[part] = None if unavailable else body

        read_part("conversations", "/conversations", lambda: control_panel.conversations_snapshot(self.server))
        for part, route_path in (("interactions", "/agent/interactions"),
                                 ("jobs", "/agent/jobs"),
                                 ("personal_tasks", "/agent/tasks"),
                                 ("deliveries", "/agent/deliveries")):
            read_part(part, route_path, lambda p=part: agent_http.snapshot_part(self.server, p))
        read_part("tasks", "/tasks", self._tasks_read)
        read_part("task_understanding", "/task-understanding", lambda: task_understanding_http.snapshot(self.server))
        read_part("commitments", "/commitments", lambda: self._commitments_read(["armed", "triggered"]))
        read_part("approvals", "/approvals", self._approvals_read)
        return self.json(200, snapshot)

    def _diag_observation(self, request_id):
        self.server.sync_privacy()
        capture = self.server.capture
        if capture is None:
            return self.json(503, {"error": "observation_unavailable"})
        detail = capture.diagnostic_observation(request_id,
            paused=self.server.observation_paused(), fresh_seconds=VIEW_FRESH)
        if detail is None:
            return self.json(404, {"error": "observation_not_found"})
        for field in ("requested_at", "observed_at"):
            detail[field] = wall(detail[field]) if detail[field] is not None else None
        items = self.server._assembled[1] if self.server._assembled is not None else None
        detail["used_in_last_turn"] = None if items is None else any(
            item.get("type") == "view" and item.get("observation_id") == detail["request_id"] for item in items)
        return self.json(200, detail)

    def _model_settings(self):
        if self.server.models is None:
            return self.json(503, {"error": "models_unavailable"})
        return self.json(200, {**self.server.models.public(), "mouth_ready": self.server.mouth is not None})

    def _tasks_read(self):
        if self.server.tasks is None:
            return 503, {"error": "no_tasks"}
        return 200, {"tasks": self.server.tasks.list()}

    def _tasks_get(self):
        return self.json(*self._tasks_read())

    def _commitments_read(self, states):
        """(code, body) of GET /commitments of states, None for all."""
        if self.server.commitments is None:
            return 503, {"error": "no_commitments"}
        if states is not None and any(state not in TRANSITIONS for state in states):
            return 400, {"error": "invalid_state"}
        return 200, {"commitments": self.server.commitments.list(states)}

    def _commitments_get(self):
        return self.json(*self._commitments_read(parse_qs(urlparse(self.path).query).get("state")))

    def _capabilities(self):
        """?voice_speed=1 lists gsv_server's devices for voice_slow if no ask did yet, which can take seconds."""
        query = parse_qs(urlparse(self.path).query)
        return self.json(200, capabilities.collect(self.server, list_devices=query.get("voice_speed") == ["1"]))

    def _day_get(self):
        """GET /day/segments, /episodes and /summary/runs of ?date=, today by default."""
        path = urlparse(self.path).path
        day = parse_qs(urlparse(self.path).query).get("date", [datetime.date.today().isoformat()])[0]
        if _query_date(day) is None:
            return self.json(400, {"error": "invalid_date"})
        if path == "/episodes":
            return self._episodes_day(day)
        if path == "/summary/runs":
            return self._summary_runs(day)
        return self.json(200, {"date": day, "projects": self.server.day_segments(day)})

    def _focus_get(self):
        return self.json(200, {"focus": self.server.focus.public()})

    def _desktop_presence(self):
        if self.server.resetting or self.server.closing:
            return self.json(503, {"error": "presence_unavailable"})
        from observation.desktop_presence import snapshot
        return self.json(200, snapshot(self.server))

    def _desktop_session_seen(self, body):
        if not 1 <= len(body['session_id']) <= 200:
            return self.json(400, {'error': 'invalid_session'})
        updated = body.get('updated_at')
        if updated is not None and not finite_number(updated):
            return self.json(400, {'error': 'invalid_session'})
        if self.server.resetting or self.server.closing:
            return self.json(503, {'error': 'presence_unavailable'})
        from observation.desktop_presence import acknowledge
        seen = acknowledge(self.server, body['session_id'], updated)
        self.server.presence_feed.poke()
        return self.json(200, {'seen': seen})

    def _character_state(self):
        if self.server.state is None:
            return self.json(503, {"error": "no_state"})
        return self.json(200, self.server.character_state())

    def _state(self):
        snapshot = self.server.registry.snapshot()
        hidden = {s["display_session"] for s in snapshot["sessions"] if self.server._session_hidden(s)}
        return self.json(200, {**snapshot, "sessions": [s for s in snapshot["sessions"] if s["display_session"] not in hidden],
                                "outcomes": [o for o in snapshot["outcomes"] if o["display_session"] not in hidden],
                                "character": self.server.character,
                                "character_generation": self.server.character_generation,
                                "switching": self.server.switch_state(),
                                "turn_generation": self.server.turn_generation,
                                "reply_language": self.server.reply_language_now(),
                                "observation": self.server.observation_state(),
                                "avatar": dict(self.server.avatar)})

    def _blacklist_get(self):
        if self.server.attention is None:
            return self.json(503, {"error": "no_attention"})
        blacklist = self.server.attention.blacklist
        blacklist._load()
        allow = blacklist.data.get("allow", {})
        return self.json(200, {**blacklist.data, "mode": blacklist.mode,
                                "allow": {f: allow.get(f, []) for f in ALLOW_FIELDS}})

    def _approvals_read(self):
        return 200, {"approvals": self.server.broker.pending()}

    def _approvals(self):
        return self.json(*self._approvals_read())

    def _attention_browser(self):
        if self.server.attention is None:
            return self.json(503, {"error": "no_attention"})
        summary = self.server.attention.browser_summary(midnight(), self.server.attention.clock())
        if self.server.observation_paused():
            summary.update(current=None, focused=False)
        return self.json(200, summary)

    def _diag_state(self):
        with_text = parse_qs(urlparse(self.path).query).get("with_text", ["0"])[0] == "1"
        return self.json(200, self.server.diag_state(with_text))

    def _feed(self):
        feed = self.server.feed
        return self._sse(feed.since, feed.wait, stream=feed)

    def _events(self):
        registry = self.server.registry
        # Fresh subscribers get the current intent only, not history, with the turn_generation.
        intents = lambda seq: [{"seq": i["seq"], "event": i.get("event", "intent"),
                                "data": {k: v for k, v in i.items() if k != "event"}}
                               for i in registry.intents_since(seq)]

        def current():
            return self.server.spatial.snapshot(registry)

        # The avatar host asks for /speech once per /events connection: a voice that changes later ends this one.
        relay = self.server.speech
        until = lambda: self.server.speech is not relay
        self._sse(intents, lambda seq, timeout: registry.wait_for_intent(seq, timeout, until), snapshot=current, until=until)

    # POST actions; all but the two below get the body _post read

    def _hooks_disconnect(self):
        target = self.body()["target"]
        hook_file = self.server.hook_files.get(target)
        if hook_file is None:
            return self.json(503, {"error": "hook_file_unavailable", "detail": self._hook_detail("hook_file_unavailable")})
        try:
            with self.server._hook_edit_lock:
                result = install_hooks.disconnect(hook_file, f"http://127.0.0.1:{self.server.server_port}")
                self.server._hook_installed.pop(hook_file, None)
        except install_hooks.Refused:
            return self.json(409, {"error": "hook_settings_unreadable_or_changed",
                                    "detail": self._hook_detail("hook_settings_unreadable_or_changed")})
        except OSError:
            return self.json(500, {"error": "hook_settings_write_failed", "detail": self._hook_detail("hook_settings_write_failed")})
        return self.json(200, {"target": target, **result})

    def _hook_detail(self, error):
        return localized(HOOK_DETAILS, self.server.reply_language_code())[error]

    def _privacy_sync(self):
        body = self.body()
        if body.get("dry_run"):
            return self.json(200, {"dry_run": True, "counts": self.server.privacy_preview(body.get("revoke", []))})
        permissions, epoch = self.server.sync_privacy(body.get("revoke", []))
        return self.json(200, {"permissions": permissions, "consent_epoch": epoch})

    def _hook_post(self, body):
        path = urlparse(self.path).path
        try:
            event = NORMALIZERS[path](body)
        except (ValueError, TypeError, AttributeError) as e:
            return self.json(400, {"error": str(e) if isinstance(e, ValueError) else "invalid_payload"})
        self._hook(path, event, body)

    def _say_post(self, body):
        return self._idempotent(lambda: self._say(body), body)

    def _say_look_preview(self, body):
        return self.json(*look.preview(self.server, body))

    def _say_look(self, body):
        if self.server.character_agent is None:
            return self.json(503, {"error": "character_runtime_unavailable"})
        return self.json(*look.ask(self.server.character_agent.semantic, self.server.egress, body))

    def _context_capture(self, body):
        """POST /context/text and /context/image."""
        path = urlparse(self.path).path
        if self.server.capture is None:
            return self.json(503, {"error": "no_attention"})
        return self._context_text(body) if path == "/context/text" else self._context_image(body)

    def _tap(self, body):
        count = body.get("count", 1)
        if not 1 <= count <= 20:
            return self.json(400, {"error": "invalid_payload", "field": "count"})
        region = body.get("region")
        if region is not None and not (isinstance(region, str) and region in TAP_REGION_TEXT):
            print(f"agentd: /interaction/tap region ignored: {type(region).__name__}", file=sys.stderr)
            region = None
        if not plugins.on("light_ai"):
            return self.json(200, {"kind": None})
        return self.json(*self.server.tap(count, region=region))

    def _gift(self, body):
        return self.json(*self.server.gift(body))

    def _focus_post(self, body):
        try:
            return self.json(200, {"focus": self.server.focus_start(body["minutes"])})
        except ValueError as error:
            return self.json(400 if str(error) == "invalid_minutes" else 409, {"error": str(error)})

    # PUT, PATCH and DELETE actions

    def _memory_paused_put(self):
        found = self._memory_body()
        if found is None:
            return
        memory, body = found
        paused = body["paused"]
        memory.set_paused(paused)
        self.json(200, {"paused": paused})

    def _fact_patch(self, fact_id):
        found = self._memory_body()
        if found is None:
            return
        memory, body = found
        text = _fact_text(body)
        if text is None:
            return self.json(400, {"error": "invalid_text"})
        from personal.memory import VersionConflict
        try:
            version = memory.correct(fact_id, text, expected_version=body['expected_version'])
        except VersionConflict as error:
            return self.json(409, {'error':'version_conflict', 'current_version':error.current_version})
        except KeyError:
            return self.json(404, {"error": "unknown_fact"})
        self.server._memories_changed([fact_id])
        self.json(200, {"version": version})

    def _character_state_forget(self, cid):
        return self.json(*self.server.forget_character_state(cid))

    def _character_state_delete(self):
        expected = self.body()["character_id"]
        if not expected:
            return self.json(400, {"error": "invalid_character_id"})
        status, reply = self.server.reset_character_state(expected)
        return self.json(status, reply)

    def _focus_delete(self):
        if not self.server.focus_stop():
            return self.json(409, {"error": "no_focus"})
        return self.json(200, {"focus": None})

    def _attention_delete(self):
        with ExitStack() as dormant:
            attention, timeline = self._observed_stores(dormant)
            if self.server.capture is not None:
                self.server.capture.clear()
            trace = self.server.trace  # T1: trace events are cleared with the attention records
            deleted = sum(attention.clear_tables().values()) if attention is not None else 0
            if timeline is not None:
                timeline.clear()
            self.server.forget_user_state()
            episodes = self._stored_episodes()
            if episodes is not None:
                episodes.clear()
                self.server._forget_derived(None)
                checkpoint(episodes)
            controller = self.server.character_agent
            if getattr(controller, "observations", None) is not None:
                controller.observations.clear()
            elif self.server.memory is not None:
                forget_rescoped(self.server.memory, None)  # screen awareness off: what its service's clear takes from the store
            if getattr(controller, "observation_briefs", None) is not None:
                controller.observation_briefs.clear()
            elif self.server.memory is not None:
                self._forget_stored_briefs()
            self._forget_judged()
            for kind in SEEN:
                self.server._context_changed(kind, since=0)
            if controller is None:
                self.server.forget_observed_runs(0, "context_changed")
            with self.server._write_lock:  # what was written before the +1 is cleared, what comes after it is not stored
                self.server.trace_generation += 1
                trace_deleted = trace.clear() if trace is not None else 0
            self._deleted({"deleted": deleted, "trace_deleted": trace_deleted}, attention, timeline, trace)

    def _idempotent(self, run, body):
        """With an Idempotency-Key, a repeat of the same request gets the first answer and runs nothing.
        run() gives the (code, body) answer."""
        key = self.headers.get("Idempotency-Key")
        if key is None:
            return self.json(*run())
        if not 0 < len(key) <= IDEMPOTENCY_KEY_MAX:
            return self.json(400, {"error": "invalid_idempotency_key"})
        # A digest, so the request text (a /say text) never reaches the store.
        request = hashlib.sha256(json.dumps([self.path, body], sort_keys=True, ensure_ascii=False).encode()).hexdigest()
        server = self.server
        with server._receipts_lock:
            receipt = server._receipts.get(key)
            if receipt is None:
                receipt = server._receipts[key] = {"request": request, "done": threading.Event(), "answer": None}
                while len(server._receipts) > RECEIPTS_KEPT:
                    server._receipts.popitem(last=False)
                first = True
            else:
                first = False
        if receipt["request"] != request:
            return self.json(409, {"error": "idempotency_conflict"})
        if first:
            try:
                receipt["answer"] = run()
            finally:
                receipt["done"].set()
                # A request that failed (5xx or raised) may succeed later, so a resend with its key runs it again.
                if not (receipt["answer"] and receipt["answer"][0] < 500):
                    with server._receipts_lock:
                        if server._receipts.get(key) is receipt:
                            del server._receipts[key]
            # 这一轮不记: even a digest of a short private text could be matched against guesses.
            if receipt["answer"][0] < 500 and server.receipts_db is not None and not (isinstance(body, dict) and body.get("no_memory") is True):
                with server._receipts_lock, server.receipts_db as db:
                    db.execute("INSERT OR REPLACE INTO idempotency_receipts (key, request, answer, at)"
                               " VALUES (?, ?, ?, ?)",
                               (key, request, json.dumps(receipt["answer"], ensure_ascii=False), time.time()))
                    # length(request) = 64: an HTTP receipt; character-reminder receipts (sha256:…) are not pruned here.
                    db.execute("DELETE FROM idempotency_receipts WHERE length(request) = 64 AND rowid NOT IN"
                               " (SELECT rowid FROM idempotency_receipts WHERE length(request) = 64"
                               " ORDER BY rowid DESC LIMIT ?)", (RECEIPTS_KEPT,))
        receipt["done"].wait()
        self.json(*(receipt["answer"] or (500, {"error": "internal"})))

    def _sse(self, since, wait, snapshot=None, stream=None, until=None):
        """Stream since(seq) items as `id: seq / event: <event>`; resume via Last-Event-ID.
        stream: the buffer (/feed) whose ids are `<stream_epoch>-<seq>`, sent after a `stream` item and any
        `reset` / `gap`. until() True ends the stream; None: only the client or a stream reset does."""
        try:
            raw = self.headers.get("Last-Event-ID") or parse_qs(urlparse(self.path).query).get("after", [None])[0]
            if stream is None:
                seq = int(raw) if raw is not None else None
            else:
                seq, state, problem = self._stream_cursor(stream, raw)
        except ValueError:
            return self.json(400, {"error": "invalid_cursor"})
        # Fix the cursor before the headers go out: a client may publish as soon as it sees them.
        current = snapshot() if seq is None else None
        if current is not None:
            seq = current["seq"]
        self._sse_head()
        try:
            if current is not None:
                self.wfile.write(("event: snapshot\ndata: " + json.dumps(current) + "\n\n").encode())
            if stream is not None:
                for event, data in [("stream", state)] + ([problem] if problem else []):
                    self.wfile.write(f"event: {event}\ndata: {json.dumps(data)}\n\n".encode())
            self._pump(since, wait, seq, stream, until)
        except OSError:
            pass

    def _sse_head(self):
        self.close_connection = True
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.end_headers()

    def _pump(self, since, wait, seq, stream, until=None):
        """Write since(seq) items and a heartbeat every wait, until the client goes, stream resets or until() holds; ids
        are `<stream_epoch>-<seq>`, or the bare seq when stream is None. A client reconnecting after a reset is told of
        it."""
        epoch = None if stream is None else stream.stream_epoch
        while (stream is None or stream.stream_epoch == epoch) and not (until is not None and until()):
            for item in since(seq):
                ident = item["seq"] if epoch is None else f"{epoch}-{item['seq']}"
                self.wfile.write((f"id: {ident}\nevent: {item['event']}\ndata: "
                                  + json.dumps(item["data"], ensure_ascii=False) + "\n\n").encode())
                seq = item["seq"]
            self.wfile.write(b": heartbeat\n\n")
            self.wfile.flush()
            wait(seq, 10)
