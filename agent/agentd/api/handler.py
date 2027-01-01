from contextlib import contextmanager
from functools import partial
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
from models import capabilities
from personal.memory import VersionConflict
from daemon.constants import RECEIPTS_KEPT, SEEN
from daemon.rituals_glue import TAP_FELT, TAP_REGION_TEXT
from sessions.events import normalize_claude
from route_registry import REGISTRY, SERVER
from infra import plugins
from infra.request_schemas_generated import REQUEST_SCHEMAS
from infra.schema import first_problem
from infra.secrets import ModelError
from tools import install_hooks
from api.views import _fact_text
from daemon.error_record import SLUG

MAX_BODY = 32 * 1024 * 1024
DRAIN_TIMEOUT = 2  # seconds finish waits for the rest of a body no handler read
C6_CONTRACT = "v1"
IDEMPOTENCY_KEY_MAX = 128  # bytes of an Idempotency-Key header


_LITERAL, _PATTERNS = {}, {}
for _at, _route in enumerate(REGISTRY):
    if _route.pattern is None:
        _LITERAL.setdefault((_route.method, _route.path), (_at, _route))
    else:
        _PATTERNS.setdefault(_route.method, []).append((_at, _route))


def _find(method, path):
    """The first registry route for method and path, and the texts of the path's parameters."""
    at, route = _LITERAL.get((method, path), (len(REGISTRY), None))
    for before, pattern in _PATTERNS.get(method, ()):
        if before > at:
            break
        if match := pattern.pattern.fullmatch(path):
            return pattern, match.groups()
    return route, ()


def _plugin_off(route):
    """The plug-in whose switch keeps route from answering, or None."""
    return None if route.user_data or not route.plugins or any(map(plugins.on, route.plugins)) else route.plugins[0]


class RequestReadTimeout(TimeoutError):
    pass


class Handler(BaseHTTPRequestHandler, HooksMixin, SessionsMixin, MemoryMixin, EpisodesMixin, ObservationMixin,
              ContextInputMixin, SpeechMixin, VoiceModelsMixin, VoiceRefsMixin, DiagMixin, CharacterMixin, SettingsMixin,
              PluginsMixin):
    protocol_version = "HTTP/1.1"
    _body_size = 0  # bytes of the request's body; None: its headers leave the end of it unclear
    _unread_body = False
    _read_body = ()
    _replied = False
    _error_recorded = False

    def log_message(self, *_args):
        pass  # Hook bodies carry prompts and tool input; never log them.

    def send_response(self, code, message=None):
        self._replied = True
        super().send_response(code, message)

    def parse_request(self):
        self._error_recorded = False  # one handler serves every request of a keep-alive connection
        self._read_body, self.route = (), None
        if not super().parse_request():
            return False
        hosts = self.headers.get_all("Host", [])
        host = re.fullmatch(r"(?:127\.0\.0\.1|localhost|\[::1\])(?::([0-9]+))?", hosts[0], re.I) \
            if len(hosts) == 1 else None
        sizes = [size.strip() for size in self.headers.get_all("Content-Length", ["0"])]
        # RFC 9112 §6.1: a request with both Transfer-Encoding and Content-Length must end the connection.
        clear = len(sizes) == 1 and re.fullmatch("[0-9]{1,18}", sizes[0]) and "Transfer-Encoding" not in self.headers
        self._body_size = int(sizes[0]) if clear else None
        self._unread_body = self._body_size != 0
        if host is None or host[1] is not None and host[1].lstrip("0") != str(self.server.server_port):
            code, error = 400, "invalid_host"
        elif "Origin" in self.headers or any(value != "none" for value in self.headers.get_all("Sec-Fetch-Site", [])):
            code, error = 403, "cross_site"
        elif self.command == "OPTIONS":
            code, error = 405, "method_not_allowed"
        elif self._body_size is None:
            code, error = 400, "invalid_body_size"
        elif self.command in ("POST", "PUT", "PATCH", "DELETE") and self._body_size and "Content-Type" in self.headers \
                and self.headers.get_content_type() != "application/json":
            code, error = 415, "unsupported_media_type"
        else:
            url = urlparse(self.path)
            self.query = parse_qs(url.query, keep_blank_values=True)
            self.route, self.path_values = _find(self.command, url.path)
            if self.route is None:
                code, error = 404, "not_found"
            elif self.route.tokens and self.server.startup_stage not in ("publishing", "ready"):
                code, error = 503, "starting"
                self._error_recorded = True
            elif self.route.tokens and not any(getattr(self.server, name) and self._auth(getattr(self.server, name))
                                               for name in self.route.tokens):
                code, error = 401, "unauthorized"
            else:
                return self.route.request is None or _plugin_off(self.route) is not None or self._check_body()
        self.close_connection = True
        self.json(code, {"error": error})
        return False

    def arg(self, name, default=None):
        """The first value the query gives name; a blank one counts as absent."""
        return next(filter(None, self.query.get(name, ())), default)

    def _check_body(self):
        try:
            body = self.body()
        except ValueError as error:
            self.json(400, {"error": str(error)})
            return False
        path = first_problem(REQUEST_SCHEMAS[self.route.request], body)
        if path is not None:
            self.json(400, {"error": "invalid_payload", "path": path})
            return False
        return True

    def _route_name(self):
        """`<method> <registry path>`, `-` for no route: never a query or an id."""
        return f"{self.command} {'-' if self.route is None else self.route.path}"

    def json(self, code, data):
        reply = data.get("error") if isinstance(data, dict) else None
        # A 409 came at the wrong time: the page that asked shows it.
        if code >= 400 and code != 409 and not self._error_recorded:
            route = self._route_name()
            error = reply if isinstance(reply, str) and SLUG.fullmatch(reply) else f"http_{code // 100}xx"
            detail = data.get("detail") if isinstance(data, dict) else None
            self.server.errors.record(error, f"{route} {code}", detail=detail if isinstance(detail, str) else None, req=route)
        self._answer(code, json.dumps(data, ensure_ascii=False).encode(), "application/json")

    def send_bytes(self, data, content_type):
        self._answer(200, data, content_type)

    def _no_content(self):
        self._answer(204)

    def _answer(self, code, raw=b"", content_type=None):
        """content_type None: an answer that has no body."""
        if self._unread_body:
            self.close_connection = True  # leftover body bytes would be parsed as the next request
        try:
            self.send_response(code)
            self.send_header("Cache-Control", "no-store")
            if content_type is not None:
                self.send_header("Content-Type", content_type)
                self.send_header("Content-Length", str(len(raw)))
            if self.close_connection:
                self.send_header("Connection", "close")
            self.end_headers()
            self.wfile.write(raw)
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            self.close_connection = True

    def finish(self):
        # A close with the body unread resets the connection, and Windows then drops the reply the client has not read.
        if self._unread_body and (size := self._body_size or 0) <= MAX_BODY:
            try:
                self.connection.settimeout(DRAIN_TIMEOUT)
                while size > 0 and (chunk := self.rfile.read(min(size, 1 << 16))):
                    size -= len(chunk)
            except OSError:
                pass
        super().finish()

    def _auth(self, token):
        value = self.headers.get("Authorization", "")
        return value.startswith("Bearer ") and hmac.compare_digest(value[7:].encode(), token.encode())

    def body(self):
        if self._read_body:
            return self._read_body[0]
        if self._body_size > MAX_BODY:
            self.close_connection = True
            raise ValueError("invalid_body_size")
        self._unread_body = False
        try:
            raw = self.rfile.read(self._body_size)
        except TimeoutError as error:
            raise RequestReadTimeout() from error
        if len(raw) < self._body_size:  # the client left in the middle of it; what came can be whole JSON all the same
            self.close_connection = True
            raise ValueError("invalid_body_size")
        try:
            self._read_body = (json.loads(raw) if raw else {},)
        except ValueError:  # JSONDecodeError and UnicodeDecodeError: the text would reach the client as its code
            raise ValueError("invalid_payload") from None
        return self._read_body[0]

    def do_GET(self):
        self._replied = False
        stage = self.server.startup_stage
        if stage != "ready" and self.route.path == "/health":
            return self.json(200, {"status": "starting", "stage": stage, "degraded": self.server.degraded,
                                    "c6_contract": C6_CONTRACT})
        try:
            self._dispatch()
        except RequestReadTimeout:
            raise
        except ModelError as error:
            self.json(503, {"error": str(error)})
        except Exception as error:
            if self._replied:
                raise
            if isinstance(error, sqlite3.ProgrammingError) and self.server.closing:
                self._error_recorded = True
                return self.json(503, {"error": "shutting_down"})
            self.server.handle_error(self.request, self.client_address)
            route = self._route_name()
            from brain.egress import redact
            first = redact(str(error).splitlines()[0])[0] if str(error) else ""
            self.server.errors.record("internal_error", f"{route}: {type(error).__name__}: {first}", req=route, error=error)
            self._error_recorded = True
            self.json(500, {"error": "internal_error", "route": f"{self.command} {urlparse(self.path).path}"})
        finally:
            if self.command != "GET" and self.server.runtime_notice is not None \
                    and not (self.route.neutral or self.route.observes):
                self.server.runtime_notice.poke()

    do_POST = do_PUT = do_PATCH = do_DELETE = do_GET

    def _dispatch(self):
        route = self.route
        off = _plugin_off(route)
        if off is not None:
            self._error_recorded = True
            return self.json(409, {"error": "plugin_off", "plugin": off})
        if self.server.no_character and route.needs_character:
            return self.json(409, {"error": "no_character"})
        if self.command != "GET" and route.path not in ("/integrations/hooks/disconnect", "/context/privacy/preview"):
            self.server.sync_privacy()
        action = getattr(self, route.action) if route.owner == SERVER \
            else partial(getattr(import_module(route.owner), route.action), self)
        if self.command != "POST":
            return action(*self.path_values)
        try:
            body = self.body()
        except ValueError as e:
            return self.json(400, {"error": str(e)})
        failure = route.path == "/context/image" and not any(f in body for f in IMAGE_FIELDS)
        paused = self.server.screen_paused()
        if route.observes and (paused or self.server.spatial.at_table()) and not failure:
            asked = self.server.capture.asked(body) if route.path in ("/context/image", "/context/text") else None
            if asked is None or paused and asked != "look_window":
                return self.json(200, {"paused": True})
        action(*self.path_values, body=body)

    def _health(self):
        return self.json(200, {"status": "ok", "degraded": self.server.degraded, "c6_contract": C6_CONTRACT})

    def _agent_snapshot(self):
        snapshot = {}
        from character_agent.routes import http as agent_http

        def read_part(part, route_path, fn):
            if _plugin_off(_LITERAL["GET", route_path][1]) is not None:
                snapshot[part] = None
                return
            code, body = fn()
            snapshot[part] = None if code == 503 else body

        for part, route_path in (("interactions", "/agent/interactions"),
                                 ("work", "/work")):
            read_part(part, route_path, lambda p=part: agent_http.snapshot_part(self.server, p))
        read_part("timed", "/timed", lambda: self._timed_read(("on", "due")))
        read_part("approvals", "/approvals", lambda: (200, {"approvals": self.server.broker.pending()}))
        return self.json(200, snapshot)

    def _model_settings(self):
        return self.json(200, self.server.models.public())


    def _capabilities(self):
        """?voice_speed=1 lists the devices for voice_slow if no ask did yet, which can take seconds."""
        return self.json(200, capabilities.collect(self.server, list_devices=self.arg("voice_speed") == "1"))

    def _desktop_presence(self):
        if self.server.closing:
            return self.json(503, {"error": "presence_unavailable"})
        from observation.desktop_presence import snapshot
        return self.json(200, snapshot(self.server))

    def _desktop_session_seen(self, body):
        if self.server.closing:
            return self.json(503, {'error': 'presence_unavailable'})
        from observation.desktop_presence import acknowledge
        seen = acknowledge(self.server, body['session_id'], body.get('updated_at'))
        self.server.presence_feed.poke()
        return self.json(200, {'seen': seen})

    def _focus_extend(self, body):
        try:
            self.server.focus_extend(body['minutes'])
        except ValueError as error:
            return self.json(409, {'error': str(error)})
        self.server.presence_feed.poke()
        return self.json(200, {'ok': True})

    def _state(self):
        return self.json(200, {"epoch": self.server.registry.epoch,
                                "character": self.server.character,
                                "not_loaded": self.server.not_loaded,
                                "damaged": self.server.characters.damaged(),
                                "turn_generation": self.server.turn_generation,
                                "reply_language": self.server.reply_language_now(),
                                "listen_language": self.server.listen_language_now(),
                                "observation": self.server.observation_state(),
                                "avatar": dict(self.server.avatar)})

    def _blacklist_get(self):
        return self.json(200, self.server.stored_blacklist().lists())

    def _approvals(self):
        return self.json(200, {"approvals": self.server.broker.pending()})

    def _diag_state(self):
        try:
            state = self.server.diag_state(self.arg("block"))
        except KeyError:
            return self.json(400, {"error": "invalid_block"})
        return self.json(200, state)

    def _feed(self):
        feed = self.server.feed
        return self._sse(feed.since, feed.wait, stream=feed)

    def _events(self):
        registry = self.server.registry
        intents = lambda seq: [{"seq": i["seq"], "event": i.get("event", "intent"),
                                "data": {k: v for k, v in i.items() if k != "event"}}
                               for i in registry.intents_since(seq)]

        self._sse(intents, registry.wait_for_intent, snapshot=lambda: self.server.spatial.snapshot(registry))

    def _hooks_disconnect(self, body):
        target = body["target"]
        hook_file = self.server.hook_files.get(target)
        if hook_file is None:
            return self.json(503, {"error": "hook_file_unavailable"})
        try:
            with self.server._hook_edit_lock:
                install_hooks.disconnect(hook_file, f"http://127.0.0.1:{self.server.server_port}")
                self.server._hook_installed.pop(hook_file, None)
        except install_hooks.Refused:
            return self.json(409, {"error": "hook_settings_unreadable_or_changed"})
        except OSError:
            return self.json(500, {"error": "hook_settings_write_failed"})
        return self.json(200, {"target": target, "installed": False})

    def _privacy_preview(self, body):
        return self.json(200, {"counts": self.server.privacy_preview(body["revoke"])})

    def _hook_post(self, body):
        try:
            event = normalize_claude(body)
        except (ValueError, TypeError, AttributeError) as e:
            return self.json(400, {"error": str(e) if isinstance(e, ValueError) else "invalid_payload"})
        self._hook(event, body)

    def _say_post(self, body):
        if self.server.closing:
            return self.json(503, {"error": "shutting_down"})
        return self._idempotent(lambda: self._say(body), body)

    def _tap(self, body):
        region = body.get("region")
        if region is not None and not (isinstance(region, str) and region in TAP_REGION_TEXT):
            print(f"agentd: /interaction/tap region ignored: {type(region).__name__}", file=sys.stderr)
            region = None
        if body["character_id"] == self.server.character:
            self.server.touched(TAP_FELT.get(region, "chat"), body["character_id"])
        if not plugins.on("light_ai"):
            return self.json(200, {"kind": None})
        return self.json(*self.server.tap(body["character_id"], body.get("count", 1), region=region))

    def _gift(self, body):
        return self.json(*self.server.gift(body))


    def _memory_paused_put(self):
        memory, paused = self.server.memory, self.body()["paused"]
        memory.set_paused(paused)
        self.json(200, {"paused": paused})

    def _fact_patch(self, fact_id):
        memory, body = self.server.memory, self.body()
        text = _fact_text(body)
        if text is None:
            return self.json(400, {"error": "invalid_text"})
        try:
            version = memory.correct(fact_id, text, expected_version=body['expected_version'])
        except VersionConflict as error:
            return self.json(409, {'error':'version_conflict', 'current_version':error.current_version})
        except KeyError:
            return self.json(404, {"error": "unknown_fact"})
        self.server.feed.publish("memory", {"action": "corrected", "fact_id": fact_id})
        self.json(200, {"version": version})

    def _attention_delete(self):
        server = self.server
        server.capture.clear()
        deleted = {name: store.clear() for name, store in server.seen_stores.items()}
        server.forget_user_state()
        server.episodes.clear()
        server._forget_derived(None)
        server.worklog.forget_days(lambda source: True)
        server.forget_said()
        server.proactive_log.forget_texts("thought")
        for kind in SEEN:
            server._context_changed(kind, since=0)
        with server._write_lock:  # what was written before the +1 is cleared, what comes after it is not stored
            server.trace_generation += 1
            trace_deleted = server.trace.clear() if server.trace is not None else 0
        self._deleted({"deleted": deleted.get("attention", 0), "trace_deleted": trace_deleted})

    def _idempotent(self, run, body):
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
            first = receipt is None
            if first:
                receipt = server._receipts[key] = {"request": request, "done": threading.Event(), "answer": None}
        if receipt["request"] != request:
            return self.json(409, {"error": "idempotency_conflict"})

        def save(db, answer):
            db.execute("INSERT OR REPLACE INTO idempotency_receipts (key, request, answer, at) VALUES (?, ?, ?, ?)",
                       (key, request, json.dumps(answer, ensure_ascii=False), time.time()))
            db.execute("DELETE FROM idempotency_receipts WHERE length(request) = 64 AND rowid NOT IN"
                       " (SELECT rowid FROM idempotency_receipts WHERE length(request) = 64"
                       " ORDER BY rowid DESC LIMIT ?)", (RECEIPTS_KEPT,))

        def stored(ident):
            if self.route.path == "/work":
                answer = (202, {"id": ident})
                save(server.memory.db, answer)
            else:
                # A retry reads the timed entry's current words.
                answer = (201, {"entry": {"id": ident}})
                save(server.timed.db, answer)
            receipt["answer"] = answer

        if first:
            answer = None
            try:
                answer = run(stored) if self.route.path in ("/timed", "/work") else run()
                if receipt["answer"] is None:
                    receipt["answer"] = answer
                    if answer[0] < 500 and server.receipts_db is not None:
                        try:
                            with server._receipts_lock, server.receipts_db as db:
                                save(db, answer)
                        except sqlite3.Error as error:  # the work is done: an error would make the client send it again
                            route = self._route_name()
                            server.errors.record("internal_error", f"{route}: receipt not saved", req=route, error=error)
            finally:
                with server._receipts_lock:
                    if answer is None:
                        receipt["answer"] = None  # what stored() told was rolled back
                    receipt["done"].set()
                    if server._receipts.get(key) is receipt:
                        if not answer or answer[0] >= 500:
                            del server._receipts[key]
                        else:
                            server._receipts.move_to_end(key)
                    finished = [old for old, entry in server._receipts.items() if entry["done"].is_set()]
                    for old in finished[:-RECEIPTS_KEPT]:
                        del server._receipts[old]
            return self.json(*answer)
        receipt["done"].wait()
        status, answer = receipt["answer"] or (500, {"error": "internal_error"})
        if self.route.path == "/timed" and status == 201:
            return self._timed(lambda store: store.get(answer["entry"]["id"]), status)
        self.json(status, answer)

    def _sse(self, since, wait, snapshot=None, stream=None):
        try:
            raw = self.headers.get("Last-Event-ID") or self.arg("after")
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
        self._stream_head("text/event-stream; charset=utf-8")
        try:
            if current is not None:
                self.wfile.write(("event: snapshot\ndata: " + json.dumps(current) + "\n\n").encode())
            if stream is not None:
                for event, data in [("stream", state)] + ([problem] if problem else []):
                    self.wfile.write(f"event: {event}\ndata: {json.dumps(data)}\n\n".encode())
            self._pump_events(since, wait, seq, stream)
        except OSError:
            pass

    def _stream_head(self, content_type):
        self.close_connection = True
        self.send_response(200)
        self.send_header("Content-Type", content_type)
        self.send_header("Cache-Control", "no-store")
        self.end_headers()

    @contextmanager
    def _counted(self, readers):
        """An open stream, counted in the server's attribute readers; its client leaving ends it."""
        def add(n):
            with self.server._diag_lock:
                setattr(self.server, readers, getattr(self.server, readers) + n)
        add(1)
        try:
            yield
        except OSError:
            pass
        finally:
            add(-1)

    def _pump(self, since, wait, seq, line, beat):
        """line(item) of each new item, or beat after 10 s without one, for a client that times out."""
        while True:
            items = since(seq)
            for item in items:
                self.wfile.write(line(item))
                seq = item["seq"]
            if not items:
                self.wfile.write(beat)
            self.wfile.flush()
            wait(seq, 10)

    def _pump_events(self, since, wait, seq, stream=None):
        epoch = None if stream is None else stream.stream_epoch

        def line(item):
            ident = item["seq"] if epoch is None else f"{epoch}-{item['seq']}"
            return f"id: {ident}\nevent: {item['event']}\ndata: {json.dumps(item['data'], ensure_ascii=False)}\n\n".encode()
        self._pump(since, wait, seq, line, b": heartbeat\n\n")
