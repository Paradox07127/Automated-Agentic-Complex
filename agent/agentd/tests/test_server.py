import contextlib
import http.client
import io
import json
import sqlite3
import os
from pathlib import Path
import socket
import sys
import tempfile
import threading
import time
from types import SimpleNamespace
import unittest
import unittest.mock

import support

from sessions.approvals import ApprovalBroker  # noqa: E402
from sessions.events import normalize_claude  # noqa: E402
from observation.attention import AttentionStore  # noqa: E402
from observation.capture import CaptureManager  # noqa: E402
from character.gate import Gate  # noqa: E402
from observation.blacklist import DEFAULTS, Blacklist  # noqa: E402
from brain import characters  # noqa: E402
from brain.provider import Mouth  # noqa: E402
from brain.language import ReplyLanguage  # noqa: E402
import codex_hook_forward  # noqa: E402
from brain.egress import EgressPolicy  # noqa: E402
from personal.episodes import Episodes  # noqa: E402
from daemon.agentd_server import AgentdServer  # noqa: E402
from daemon import announce, start_sessions  # noqa: E402
from daemon.arguments import parse_args  # noqa: E402
from infra import schema  # noqa: E402
from infra.tokens import read_token, write_secret  # noqa: E402
from infra.paths import COMPANION_BUNDLE  # noqa: E402
from infra.store import open_store  # noqa: E402

HOOK, UI, EVENTS = "hook-token", "ui-token", "events-token"
WINDOW = 0.3


class ServerTest(unittest.TestCase):
    def setUp(self):
        support.enable_plugins(self)
        broker = ApprovalBroker(hook_timeout=WINDOW + 0.5, margin=0.5)
        self.server = AgentdServer(("127.0.0.1", 0), HOOK, UI, broker=broker, events_token=EVENTS)
        # Lists that read and hide no coding session: without lists to read, every session is hidden.
        self.server.state_dir = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.store = support.give_stores(self, self.server)
        self.port = self.server.server_port
        self.thread = support.serve_in_thread(self.server)

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(2)

    request = support.request

    def hook(self, source, name, session="A", **extra):
        payload = {"hook_event_name": name, "session_id": session, "cwd": "/w", **extra}
        return self.request("POST", f"/hook/{source}", payload, token=HOOK)

    def log(self, name, session="A", **extra):
        """A Claude event as its session log gives it: a user's session sends a hook only for a permission request."""
        payload = {"hook_event_name": name, "session_id": session, "cwd": "/w", **extra}
        went = self.server.observe_agent_event(normalize_claude(payload), payload, logged=True)
        self.server.presence_feed.poke()
        return went

    def wait_for_approval(self):
        return support.until(self, lambda: self.request("GET", "/approvals")[1]["approvals"], support.HANG,
                             "approval never appeared")[0]

    def test_the_events_token_reads_the_streams_only(self):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        conn.request("GET", "/events", headers={"Authorization": f"Bearer {EVENTS}"})
        response = conn.getresponse()
        self.assertEqual(response.status, 200)
        conn.close()
        for method, path, body in (("GET", "/state", None), ("GET", "/approvals", None), ("GET", "/feed", None),
                                   ("POST", "/approvals/ab/decision", {"decision": "allow", "generation": 1}),
                                   ("POST", "/say", {"text": "停下"}),
                                   ("POST", "/hook/claude", {"hook_event_name": "Stop", "session_id": "A"})):
            self.assertEqual(self.request(method, path, body, token=EVENTS)[0], 401, path)

    def test_shutdown_refuses_new_work_retires_cards_and_keeps_reads(self):
        self.server.character_agent = KernelLines(self.server)
        self.server.broker.window = 5.0
        closing, release = threading.Event(), threading.Event()

        class Sessions:  # holds shutdown_cleanly in its sessions step
            sessions = {}

            def native_ids(self):
                return {}

            def reap(self):
                pass

            def close(self, timeout):
                closing.set()
                release.wait(5)

        self.server.sessions = Sessions()
        result = {}
        hook = threading.Thread(target=lambda: result.update(
            zip(("status", "body"), self.hook("claude", "PermissionRequest", tool_name="Bash", tool_input={}))))
        hook.start()
        self.wait_for_approval()
        stopper = threading.Thread(target=self.server.shutdown_cleanly, args=(3.0,))
        stopper.start()
        self.assertTrue(closing.wait(2))
        hook.join(2)
        self.assertEqual((result["status"], result["body"]), (200, {}))
        refused = (503, {"error": "shutting_down"})
        self.assertEqual(self.request("POST", "/sessions", {"target": "claude", "cwd": "/", "prompt": "x"}), refused)
        self.assertEqual(self.request("POST", "/say", {"text": "你好"}), refused)
        self.assertEqual(self.hook("claude", "PermissionRequest", tool_name="Bash", tool_input={}), refused)
        self.assertEqual(self.request("GET", "/state")[0], 200)
        self.assertEqual(self.request("GET", "/approvals"), (200, {"approvals": []}))
        release.set()
        stopper.join(5)
        self.assertFalse(stopper.is_alive())

    def test_every_part_stops_once_in_order_though_one_raises_and_a_second_close_waits_for_the_first(self):
        server, stopped = AgentdServer(("127.0.0.1", 0), HOOK, UI, tick_interval=0.01), []

        def part(name, method, **more):
            return SimpleNamespace(**{method: lambda *_, **__: stopped.append(name)}, **more)

        def fail(*_):
            stopped.append("sessions")
            raise RuntimeError("fixture")
        thread = lambda name: SimpleNamespace(join=lambda _: stopped.append(name))  # noqa: E731
        ticker = server._ticker
        server.live = part("live", "stop", active=lambda: False)
        server.sessions = SimpleNamespace(close=fail, reap=lambda: None, sessions={})
        server.character_agent = part("agent", "close", refresh_presentation=lambda: None, jobs=None)
        server.session_logs = part("log reader", "stop", join=lambda _: stopped.append("log thread"))
        server.spatial_thread, server.summarizer = thread("spatial"), SimpleNamespace(thread=thread("summaries"))
        server._ticker = SimpleNamespace(join=lambda s: (ticker.join(s), stopped.append("ticker")))
        server.attention, server.timeline = part("attention", "close"), part("timeline", "close")
        server.voice, server.mocap = part("voice", "close"), part("mocap", "close")
        server.errors, server.models = part("errors", "flush"), SimpleNamespace(auth=part("sign-in", "cancel"))
        with self.assertLogs("daemon.lifecycle", "ERROR") as logged:
            began = time.monotonic()
            server.server_close()  # it never served
            server.server_close()
            self.assertLess(time.monotonic() - began, 2)
        # attention closes after the threads that read it, the timeline after the threads that write it; sign-in can hang
        self.assertEqual(stopped, ["live", "sessions", "agent", "log reader", "log thread", "spatial", "ticker",
                                   "attention", "summaries", "timeline", "voice", "mocap", "errors", "sign-in"])
        self.assertIn("sessions failed", logged.output[0])

    def test_a_beat_runs_what_is_due_past_a_failure_but_nothing_before_the_permissions_are_read(self):
        ran, fails = [], {"broken"}

        def row(name, seconds):
            def run(server):
                ran.append(name)
                if name in fails:
                    raise RuntimeError("fixture")
            return name, seconds, run
        rows, due = (row("sync_privacy", 1.0), row("broken", 60.0), row("each beat", 0.0)), {}

        def beat(now):
            ran.clear()
            self.server._beat(now, due)
            return list(ran)
        with unittest.mock.patch.object(announce, "ROWS", rows), self.assertLogs("daemon.announce", "ERROR"):
            self.assertEqual(beat(100.0), ["sync_privacy", "broken", "each beat"])
            self.assertEqual(beat(100.5), ["each beat"])
            fails.add("sync_privacy")
            self.assertEqual(beat(101.0), ["sync_privacy"])
            self.assertEqual(beat(101.5), ["sync_privacy"])
            fails.clear()
            self.assertEqual(beat(102.0), ["sync_privacy", "each beat"])
            self.assertEqual(beat(160.0), ["sync_privacy", "broken", "each beat"])

    def ask_in_background(self, command, suggestions, session="A"):
        self.server.broker.window = 5.0
        result = {}
        hook = threading.Thread(target=lambda: result.update(zip(("status", "body"), self.hook(
            "claude", "PermissionRequest", session, tool_name="Bash", tool_input={"command": command},
            permission_suggestions=suggestions))))
        hook.start()
        return hook, result, self.wait_for_approval()

    def decide(self, card, decision):
        return self.request("POST", f"/approvals/{card['request_id']}/decision",
                            {"decision": decision, "generation": card["generation"]})

    def test_a_yes_for_the_session_holds_there_and_never_for_what_cannot_be_taken_back(self):
        edits = {"type": "setMode", "mode": "acceptEdits", "destination": "session"}
        hook, result, card = self.ask_in_background("git log", [edits])
        self.assertEqual((card["options"], card["session_scope"]), (["allow", "allow_session", "deny"], {"kind": "rule", "detail": "git log …"}))
        self.assertEqual(self.decide(card, "allow_session"), (200, {"ok": True}))
        hook.join(5)
        allow = {"hookSpecificOutput": {"hookEventName": "PermissionRequest", "decision": {"behavior": "allow"}}}
        self.assertEqual(result["body"], allow)  # no rule for Claude Code to go by
        ask = lambda tool, tool_input, **more: self.hook("claude", "PermissionRequest", tool_name=tool, tool_input=tool_input, **more)
        self.assertEqual(ask("Bash", {"command": "git log docs"}), (200, allow))
        folder = os.path.realpath("/w")
        self.server.broker.granted.add(("claude", "A", ("edit", folder)))
        self.assertEqual(ask("Edit", {"file_path": os.path.join(folder, "sub", "a.py")}, cwd=os.path.join(folder, "sub")), (200, allow))
        for command, session, options in (("git stash drop", "A", ["allow", "deny"]), ("git log --output=a", "A", ["allow", "allow_session", "deny"]),
                                          ("git log", "B", ["allow", "allow_session", "deny"])):
            with self.subTest(command, session=session):
                hook, result, card = self.ask_in_background(command, [edits], session)
                self.assertEqual(card["options"], options)
                self.assertEqual(self.decide(card, "deny")[0], 200)
                hook.join(5)

    def test_switching_coding_sessions_off_denies_what_the_users_own_session_still_asks(self):
        self.server.sessions = SimpleNamespace(sessions={}, native_ids=dict, close=lambda _: None)
        hook, result, _ = self.ask_in_background("npm test", [])
        self.server.broker.granted.add(("claude", "A", ("command", "npm test")))
        with unittest.mock.patch.object(start_sessions, "remove_approval_hook"):
            start_sessions.stop_following(self.server)
        self.assertEqual(self.server.broker.granted, set())
        hook.join(5)
        self.assertEqual(result["body"]["hookSpecificOutput"]["decision"]["behavior"], "deny")
        self.assertEqual((self.server.broker.pending(), self.server.registry.snapshot()["sessions"]), ([], []))

    def test_danger_past_the_clipped_summary_is_still_judged(self):
        tail = "; rm -rf ~"
        command = "echo " + "a" * (2500 - len("echo ") - len(tail)) + tail
        hook, result, card = self.ask_in_background(command, [])
        self.assertNotIn(tail, card["tool_summary"])
        self.assertEqual((card["dangerous"], card["options"]), (True, ["allow", "deny"]))
        self.assertEqual(self.decide(card, "deny")[0], 200)
        hook.join(5)

    def test_a_write_without_a_body_reads_as_an_empty_one_and_leaves_the_connection_in_step(self):
        with contextlib.closing(http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)) as conn:
            for path, body, expected in (("/voice/reset", None, 200), ("/voice/reset", "{}", 200), ("/live/stop", None, 200),
                                         ("/voice/token", None, 400), ("/turn/cancel", None, 400)):
                with self.subTest(path=path, body=body):
                    conn.request("POST", path, body, {"Authorization": f"Bearer {UI}"})
                    sock = conn.sock
                    response = conn.getresponse()
                    reply = json.loads(response.read())
                    self.assertEqual(response.status, expected, reply)
                    if expected == 400:
                        self.assertEqual(reply["error"], "invalid_payload")
                    self.assertIs(conn.sock, sock)

    def test_a_terminal_card_nobody_answered_in_time_leaves_one_message(self):
        self.server.egress = EgressPolicy()
        self.server.broker.window = .05
        self.assertEqual(self.hook("claude", "PermissionRequest", tool_name="Bash", tool_input={"command": "npm test"})[0], 200)
        [row] = self.server.inbox.view()["recent"]
        self.assertIn("Claude", row["text"])
        self.assertIn("npm test", row["text"])

    def test_closed_hook_connection_abandons_card(self):
        self.server.broker.window = 4.0
        body = json.dumps({"hook_event_name": "PermissionRequest", "session_id": "A", "cwd": "/w",
                           "tool_name": "Bash", "tool_input": {}}).encode()
        head = (f"POST /hook/claude HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer {HOOK}\r\n"
                f"Content-Type: application/json\r\nContent-Length: {len(body)}\r\n\r\n").encode()
        sock = socket.create_connection(("127.0.0.1", self.port), timeout=5)
        sock.sendall(head + body)
        self.wait_for_approval()
        sock.close()
        start = time.monotonic()
        while self.request("GET", "/approvals")[1]["approvals"] and time.monotonic() - start < 1.0:
            time.sleep(0.02)
        self.assertEqual(self.request("GET", "/approvals")[1], {"approvals": []})
        # Claude closes the hook when the user denies natively, then waits for input.
        self.assertEqual(self.server.registry.snapshot()["sessions"][0]["state"], "awaiting_input")

    def test_the_focus_recap_counts_a_session_once_and_not_a_turn_that_failed(self):
        self.server.focus.start(25)
        for session, end in (("A", "Stop"), ("A", "Stop"), ("B", "Stop"), ("C", "StopFailure")):
            self.log("UserPromptSubmit", session, prompt="go")
            self.log(end, session)
        self.assertIn("完成了 2 个智能体会话", self.server.focus.recap(self.server.focus.stop()))

    def test_forwarder_prints_the_card_decision(self):
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=sys.platform == "win32") as tmp:
            token_file = os.path.join(tmp, "hook.token")
            write_secret(token_file, HOOK + "\n")
            self.assertEqual(read_token(token_file), HOOK)
            argv = ["--url", f"http://127.0.0.1:{self.port}", "--token-file", token_file, "--endpoint", "/hook/claude",
                    "--timeout", str(support.HANG)]

            def run(payload):
                out = io.BytesIO()
                code = codex_hook_forward.main(argv, io.BytesIO(json.dumps(payload).encode()), out)
                return code, out.getvalue()

            ask = {"hook_event_name": "PermissionRequest", "session_id": "A", "cwd": "/w", "tool_name": "Bash",
                   "tool_input": {"command": "ls"}}
            answer = {}
            waiting = threading.Thread(target=lambda: answer.update(reply=run(ask)))
            waiting.start()
            card = self.wait_for_approval()
            self.assertEqual(self.request("POST", f"/approvals/{card['request_id']}/decision",
                                          {"decision": "allow", "generation": card["generation"]})[0], 200)
            waiting.join(support.HANG)
            code, out = answer["reply"]
            self.assertEqual((code, json.loads(out)), (0, {"hookSpecificOutput": {
                "hookEventName": "PermissionRequest", "decision": {"behavior": "allow"}}}))
            # Wrong token or dead server: print nothing so Claude asks natively.
            write_secret(token_file, "bad\n")
            self.assertEqual(run(ask), (0, b""))


class ArgsTest(unittest.TestCase):
    def test_outbound_masking_is_on_and_sharing_off_by_default(self):
        # Keys, emails and phones are masked unless the user turns it off in the control panel.
        args = parse_args([])
        self.assertTrue(args.redact)
        self.assertEqual((args.share_screen_text, args.share_screenshots, args.share_typed_text),
                         (False, False, False))

    def test_a_damaged_config_json_keeps_her_off_the_web(self):
        with tempfile.TemporaryDirectory() as directory:
            flags = support.saved_config(directory)
            self.assertEqual(parse_args(flags).web_access, "search")
            Path(flags[1]).write_text("{", encoding="utf-8")
            self.assertEqual(parse_args(flags).web_access, "off")

    def test_the_services_the_voice_and_the_plug_ins_come_from_config_json(self):
        away = "https://speech.example/v1"
        services = {"tts_api": {"mode": "local", "url": "http://127.0.0.1:9880", "command": ["serve"]},
                    "tts_openai": {"mode": "url", "url": away}, "tts_breeze": {"mode": "url", "url": "http://127.0.0.1:8090/"},
                    "motion": {"mode": "ssh", "url": "http://127.0.0.1:9/", "ssh_host": "gpu"}, "llm": {"mode": "url", "url": away + "/"}}
        voices = {"breeze_cpp": None, "gsv_api": "http://127.0.0.1:9880", "openai_speech": away, "breeze_api": "http://127.0.0.1:8090"}
        with tempfile.TemporaryDirectory() as directory:
            read = lambda *flags, **saved: parse_args([*support.saved_config(directory, **saved), *flags])  # noqa: E731
            for provider, active in voices.items():
                args = read(voice_provider=provider, services=services)
                # Her words go only to the service her voice speaks through.
                self.assertEqual(args.voice_url, active)
                self.assertEqual((args.voice_provider, args.motion_url, args.motion_app, args.mocap_url, args.mocap_app, args.llm_url),
                                 (provider, "http://127.0.0.1:9", False, None, True, away))
            # One that does not hold is off, and agentd starts.
            with self.assertLogs("daemon.arguments") as logs:
                args = read(voice_provider="whisper", services={
                    "llm": {"mode": "url", "url": "http://llm.example/v1"}, "motion": {"mode": "url", "url": "https://[gpu"}, "mocap": {"mode": "off"}})
            self.assertEqual((args.voice_provider, args.llm_url, args.motion_url, args.motion_app, args.mocap_app, len(logs.output)),
                             ("breeze_cpp", None, None, False, False, 2))
            for broken in ([], {"llm": [], "motion": {"mode": 1}}):
                args = read(services=broken)
                self.assertEqual((args.llm_url, args.motion_app, args.mocap_app), (None, True, True))
            args = read("--plugin-off", "voice", plugins={"voice": True, "dance": True, "light_ai": False})
            self.assertEqual((args.plugin_on, args.plugin_off), ({"dance"}, {"voice", "light_ai"}))


class FeedServerCase(unittest.TestCase):
    def setUp(self):
        support.enable_plugins(self)
        self.tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=sys.platform == "win32")
        self.server = AgentdServer(("127.0.0.1", 0), HOOK, UI)
        self.server.character = "aster"  # these fixtures start as aster and switch to birch
        support.give_stores(self, self.server)
        self.server.character_agent = KernelLines(self.server)
        self.thread = support.serve_in_thread(self.server)

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(2)
        self.tmp.cleanup()

    def start_line(self, text):
        # A rejected request never emits a final line. Report the actual refusal before waiting on the feed.
        status, reply = self.say(text)
        self.assertEqual(status, 202, reply)
        return reply

    def open_feed(self, headers=None):
        conn = http.client.HTTPConnection("127.0.0.1", self.server.server_port, timeout=support.HANG)
        conn.request("GET", "/feed", headers={"Authorization": f"Bearer {UI}", **(headers or {})})
        return conn, conn.getresponse()

    def next_event(self, response):
        """The next item past the `stream` frame each connect starts with."""
        while True:
            event = self.next_item(response)
            if event["event"] != "stream":
                return event

    def next_item(self, response):
        event = {}
        while True:
            line = response.fp.readline().decode()
            self.assertTrue(line, "event stream closed before the next item")
            if line.startswith(("id: ", "event: ", "data: ")):
                key, _, value = line.rstrip("\n").partition(": ")
                event[key] = value
            elif line == "\n" and "data" in event:
                return event


class FeedTest(FeedServerCase):
    def announce_end(self, kind):
        self.server.announce({"ts": 1.0, "level": "P1", "kind": kind, "headline": "h",
                              "project": "-Users-me-repo", "session_id": "S1", "detail": None})

    def test_feed_resumes_after_last_event_id(self):
        conn, response = self.open_feed()
        self.announce_end("task_interrupted")
        first = self.next_event(response)
        conn.close()
        self.announce_end("session_failed")
        conn, response = self.open_feed({"Last-Event-ID": first["id"]})
        second = self.next_event(response)
        conn.close()
        self.assertEqual(json.loads(second["data"])["kind"], "session_failed")
        epoch, _, seq = first["id"].rpartition("-")
        self.assertEqual(second["id"], f"{epoch}-{int(seq) + 1}")


class FakeMouth:
    facts = ()

    def __init__(self, chunks, delay=0.0, error=None):
        self.chunks, self.delay, self.error, self.calls = chunks, delay, error, []
        self.max_turns = 8

    def stream(self, text, context):
        self.calls.append((text, context))
        for chunk in self.chunks:
            time.sleep(self.delay)
            yield chunk
        if self.error:
            raise self.error


class MouthReply:
    """The server's mouth double as a character agent's reply: the line streams the mouth, and what the line sets
    on its reply (dispatch_allowed) reaches the mouth. Its stream gets the context prepare assembled."""
    final_item_id, guide_actions = None, ()

    def __init__(self, mouth, material):
        self.__dict__.update(_mouth=mouth, _material=material)

    def __getattr__(self, name):
        return getattr(self._mouth, name)

    def __setattr__(self, name, value):
        setattr(self._mouth, name, value)

    def stream(self, text, _context):
        return self._mouth.stream(text, self._material)


class KernelLines:
    """A ready character agent whose turns stream the server's mouth double (MouthReply)."""
    jobs = on_configured = observations = worklog = workspace = _embodied = None  # no prewarm here, the plug-ins of the others off

    @property
    def store(self):
        return self.server.runs

    def retention(self):
        return None

    def follow_choices(self, choices):
        pass

    def asked_scope(self):
        return None

    def __init__(self, server):
        self.server = server
        self._lock, self.runtime, self._runtime_config = threading.RLock(), None, None  # a conversation switch closes these
        self._side_runtimes = {}  # line_id -> (cancel, runtime) of the side lines a stop waits for
        self.settings = SimpleNamespace(snapshot=lambda: {"backend": "pi", "provider": "", "background": None, "interactive_tools": True, "approval_mode": "auto",
                                                          "reply_language": "zh-Hans", "scope_id": None})
        ready = {"ready": True, "error": None, "backend": "pi"}
        self.engine = SimpleNamespace(
            public=lambda discover=False, *, wait=True: {**ready, "routes": {"chat": ready, "background": ready}},
            capability=lambda: {"state": "unavailable", "reason": None}, mended=lambda: None)
        self.reply_language = ReplyLanguage()
        self.semantic = SimpleNamespace(reply=lambda: self.reply_language.current(self.settings.snapshot()["reply_language"]))
        self.interactions = SimpleNamespace(list=lambda: [], held=lambda: [])
        from tool_gateway.desktop import DesktopLeases
        self.tools = SimpleNamespace(desktop=DesktopLeases(lambda: None, lambda: None, lambda *args: None))

    def knowledge(self):
        return SimpleNamespace(known=lambda: "")

    def restart_lines(self):
        pass  # no spare runtime

    def drop_waiting(self):
        pass  # it asks no question

    def cancel_sides(self, events, reason):
        pass  # its lines end by themselves

    def refresh_presentation(self):
        pass

    def forget_facts(self, fact_ids):
        pass  # no background work here

    def end_waiting(self, conversation_id):
        pass

    def episode_shown(self, episode):
        return True

    def renew(self):
        pass

    def busy(self):
        return False

    def prepare(self, line_id, text, cancel, generation, source, trace, wait=None, refused=None, **options):
        """The line's material, else its context as the controller's own context(...) gives it; the kinds that
        context used are recorded as the controller records them."""
        used = []
        context = self.server.context(wait, refused, used)
        self.server.mouth.window = [turn for _, turn in self.server.window()]
        cancel.kinds = {kind for kind, _ in used}
        return MouthReply(self.server.mouth, cancel.material or context)

    def delivered(self, line_id):
        pass

    def cancel(self, reason="turn_cancelled", *args, **kwargs):
        if reason == "turn_cancelled":
            abort = getattr(self.server.mouth, "cancel_active", None)
            if abort is not None:
                abort()
        return set()

    def close(self):
        pass


class Script:
    """What a ScriptedMouth streams: chunks, delay seconds before each, then stop_reason and usage. calls: per
    stream, (text, context, the window it was sent). hold: an Event the chunks after the first wait for while the
    line is not cut, or None."""
    usage = SimpleNamespace(input_tokens=50, output_tokens=20)
    hold = None

    def __init__(self, chunks=(), delay=0.0, stop_reason="end_turn"):
        self.chunks, self.delay, self.stop_reason, self.calls = list(chunks), delay, stop_reason, []

    def past(self, index=-1):
        """The window the index-th stream was sent, then its text."""
        text, _, window = self.calls[index]
        return [m["content"] for turn in window for m in turn] + [text]


class ScriptedMouth(Mouth):
    """A Mouth (lore) whose stream plays a Script; window: the turns the line was prepared with.
    memory: a memory.Memory whose shared facts the line is given."""
    model = "scripted-model"

    def __init__(self, script, memory=None, character=None, **options):
        super().__init__(**{**support.dev_character(character), **options})
        self.script, self.dispatch_allowed, self.usage = script, lambda: True, None
        self.memory = memory

    @property
    def facts(self):
        return [] if self.memory is None else self.memory.visible(None)

    def stream(self, text, context):
        self.script.calls.append((text, context, self.window))
        reply = []
        for chunk in list(self.script.chunks):
            time.sleep(self.script.delay)
            while reply and self.script.hold is not None and not self.script.hold.wait(0.01) \
                    and self.dispatch_allowed():
                pass
            if not self.dispatch_allowed():
                return
            reply.append(chunk)
            yield chunk
        if self.script.stop_reason != "end_turn":
            raise RuntimeError(f"stop_reason={self.script.stop_reason}")
        self.usage = self.script.usage


class FakeRelay:
    """Records what the server asks: ("speak", turn_id, text) per clause sent to TTS, ("cancel", reason, immediate)."""
    language, epoch = "zh", "1"
    engine = SimpleNamespace(provider="gsv_api", wire_provider="gsv-api")  # names the voice; never asked

    def __init__(self):
        self.calls = []
        self.turns = {}  # utterance_id -> turn_id
        self.traces = {}  # utterance_id -> trace_id
        self.clauses = {}  # speech_id -> (utterance_id, clause index)
        self.languages = []  # each clause's own text language, None for the reply's
        self.emotions = []  # each clause's emotion marker, None for none

    def begin_utterance(self, turn_id, generation=None, trace_id=None, interrupt_policy="immediate"):
        utterance_id = f"u{len(self.turns) + 1}"
        self.turns[utterance_id] = turn_id
        self.traces[utterance_id] = trace_id
        return utterance_id

    def add_clause(self, utterance_id, text, text_language=None, *, emotion=None):
        self.calls.append(("speak", self.turns[utterance_id], text))
        self.languages.append(text_language)
        self.emotions.append(emotion)
        speech_id = f"s{len(self.calls)}"
        self.clauses[speech_id] = (utterance_id, sum(u == utterance_id for u, _ in self.clauses.values()))
        return speech_id

    def clause_ref(self, speech_id):
        utterance_id, index = self.clauses[speech_id]
        return {"utterance_id": utterance_id, "clause_id": f"{utterance_id}.c{index}", "spoken_text_revision": 1}

    def end_utterance(self, utterance_id):
        pass

    def cancel_utterance(self, utterance_id, reason="client_cancel", immediate=False):
        self.calls.append(("cancel", reason, immediate))

    def cancel(self, reason="client_cancel", immediate=False):
        self.calls.append(("cancel", reason, immediate))

    def close(self):
        return ()

    def release(self):
        pass

    def utterance(self, utterance_id):
        return ()

    def was_cut(self, utterance_id):
        return False

    def utterance_of(self, speech_id):
        return self.clauses.get(speech_id, (None,))[0]

    def clause_of(self, speech_id):
        return None

    def interrupted(self):
        return self.interrupted_turn

    def busy(self):
        return self.playing

    interrupted_turn = None
    playing = False


class SayTest(FeedServerCase):
    def setUp(self):
        super().setUp()
        self.server.mouth = FakeMouth(["[intent:gr", "eet]你来了", "，管理员。"])
        self.server.speech = FakeRelay()

    def test_a_reply_in_a_language_the_voice_cannot_speak_is_text_only(self):
        self.server.speech.engine = SimpleNamespace(provider="breeze_cpp", wire_provider="local-breeze")
        for language, spoken in (("ja", False), ("en", True)):
            self.server.reply_language_now = lambda: language
            conn, response = self.open_feed()
            self.start_line("你好")
            events = self.lines_until_final(response)
            conn.close()
            self.assertEqual({event["speak"] for event in events}, {spoken}, language)
            self.assertTrue(support.wait_for(lambda: not self.server._live_lines, timeout=support.HANG))
            self.assertEqual("speak" in [c[0] for c in self.server.speech.calls], spoken, language)

    def test_the_first_line_left_unspoken_for_its_language_is_told_once(self):
        self.server.speech.engine = SimpleNamespace(provider="breeze_cpp", wire_provider="local-breeze")
        told = lambda: [e["event"] for e in self.server.feed.since(0)].count("voice_unspoken")  # noqa: E731
        for language, muted, count in (("ja", True, 0), ("en", False, 0), ("ja", False, 1), ("ja", False, 1)):
            self.server.reply_language_now = lambda: language
            self.server.muted = muted
            conn, response = self.open_feed()
            self.start_line("你好")
            self.lines_until_final(response)
            conn.close()
            self.assertTrue(support.wait_for(lambda: not self.server._live_lines, timeout=support.HANG))
            self.assertEqual(told(), count, (language, muted))

    def test_stop_and_mute_cancel_speech(self):
        self.server.mouth = FakeMouth(["[intent:explain]一"] + ["二"] * 50, delay=0.05)
        conn, response = self.open_feed()
        self.start_line("说个长的")
        self.next_event(response)
        self.server.speech.calls.clear()
        self.assertEqual(self.say("停下"), (200, {"command": "stop"}))
        events = self.lines_until_final(response)
        conn.close()
        self.assertTrue(events[-1]["cancelled"])
        self.assertLess(len(events), 40)
        self.say("静音")
        self.assertEqual(self.server.speech.calls,
                         [("cancel", "client_cancel", True), ("cancel", "client_cancel", True)])
        conn, response = self.open_feed()
        self.start_line("你好")
        self.lines_until_final(response)
        conn.close()
        self.assertTrue(support.wait_for(lambda: not self.server._live_lines, timeout=support.HANG))
        self.assertNotIn("speak", [c[0] for c in self.server.speech.calls])

    def say(self, text, token=UI):
        return self.request("POST", "/say", {"text": text, "source": "text"}, token)

    def request(self, method, path, body=None, token=UI):
        conn = http.client.HTTPConnection("127.0.0.1", self.server.server_port, timeout=5)
        conn.request(method, path, body=None if body is None else json.dumps(body).encode(),
                     headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"})
        response = conn.getresponse()
        data = json.loads(response.read() or b"null")
        conn.close()
        return response.status, data

    def lines_until_final(self, response, line_id=None):
        """The /feed's events of line_id, or of whichever line comes next, up to its final one."""
        events = []
        while not events or not events[-1]["final"]:
            event = self.next_event(response)
            if event["event"] == "line":
                line = json.loads(event["data"])
                if line_id in (None, line["line_id"]):
                    events.append(line)
        return events

    def test_context_counts_sessions_and_cards_without_their_content_while_sessions_are_not_shared(self):
        from test_registry import claude  # noqa: E402
        self.server.registry.ingest(claude("SessionStart", time.time(), session="secretsession", cwd="/x/secretproj"))
        self.server.broker.open("claude", "secretsession", tool_name="Bash", tool_summary="cat ~/.ssh/id_rsa")
        ended = self.server.broker.open("claude", "secretsession", tool_name="Read", tool_summary="cat ~/.ssh/id_ed25519")
        self.server.broker.decide(ended.request_id, ended.generation, "allow")
        context = self.server.context()
        for secret in ("secretproj", "secretsession", "id_rsa", "id_ed25519", "Bash"):
            self.assertNotIn(secret, context)
        self.assertIn("Sessions: 1", context)
        self.assertIn("Pending approvals: 1", context)

    def test_barge_in_cuts_the_line_being_generated(self):
        self.server.mouth = FakeMouth(["[intent:explain]一"] + ["二"] * 50, delay=0.05)
        conn, response = self.open_feed()
        self.start_line("说个长的")
        self.next_event(response)
        self.assertEqual(self.request("POST", "/speech/cancel", {"reason": "barge_in"}), (202, {"ok": True}))
        events = self.lines_until_final(response)
        conn.close()
        self.assertTrue(events[-1]["cancelled"])
        self.assertLess(len(events), 40)
        self.assertTrue(support.wait_for(lambda: not self.server._live_lines, timeout=support.HANG))
        self.assertNotIn("speak", [c[0] for c in self.server.speech.calls])
        # Control: with the line over and no speech playing, nothing is cut.
        self.assertEqual(self.request("POST", "/speech/cancel", {"reason": "barge_in"}), (404, {"error": "no_speech"}))

    def test_voice_deny_rejects_the_single_pending_card(self):
        self.server.broker.window = 5.0
        status, body = self.say("拒绝")
        self.assertEqual(status, 202)
        self.assertNotIn("command", body)
        result = {}
        payload = {"hook_event_name": "PermissionRequest", "session_id": "A", "cwd": "/w",
                   "tool_name": "Bash", "tool_input": {"command": "rm -rf build"}}
        hook = threading.Thread(target=lambda: result.update(
            body=self.request("POST", "/hook/claude", payload, token=HOOK)[1]))
        hook.start()
        for _ in range(100):
            if self.request("GET", "/approvals")[1]["approvals"]:
                break
            time.sleep(0.01)
        status, body = self.say("不批准")
        hook.join(5)
        self.assertEqual((status, body["command"]), (200, "deny"))
        self.assertEqual(result["body"]["hookSpecificOutput"]["decision"]["behavior"], "deny")

    def test_mouth_error_ends_the_line(self):
        self.server.mouth = FakeMouth(["[intent:think]嗯"], error=RuntimeError("stop_reason=refusal"))
        conn, response = self.open_feed()
        self.start_line("x")
        events = self.lines_until_final(response)
        conn.close()
        self.assertEqual(events[-1]["error"], "RuntimeError")


class ReceiptStoreTest(unittest.TestCase):
    """A finished receipt answers a repeat of its Idempotency-Key after agentd restarts."""

    def setUp(self):
        support.enable_plugins(self)
        tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=sys.platform == "win32")
        self.addCleanup(tmp.cleanup)
        self.db = Path(tmp.name) / "agentd.sqlite"

    def start(self):
        """A server on the shared store, as agentd after a restart."""
        server = AgentdServer(("127.0.0.1", 0), HOOK, UI)
        support.give_stores(self, server)
        server.mouth = FakeMouth(["你来了，管理员。"])
        server.character_agent = KernelLines(server)
        server.load_receipts(open_store(self.db), server._receipts_lock)
        thread = support.serve_in_thread(server)

        def stop():
            server.shutdown()
            server.server_close()
            thread.join(2)
            server.receipts_db.close()
        self.addCleanup(stop)
        return server

    def keyed(self, server, body, key):
        conn = http.client.HTTPConnection("127.0.0.1", server.server_port, timeout=5)
        conn.request("POST", "/say", body=json.dumps(body).encode(),
                     headers={"Authorization": f"Bearer {UI}", "Content-Type": "application/json",
                              "Idempotency-Key": key})
        response = conn.getresponse()
        data = json.loads(response.read() or b"null")
        conn.close()
        return response.status, data

    def rows(self):
        with contextlib.closing(sqlite3.connect(self.db)) as db:
            return db.execute("SELECT key, * FROM idempotency_receipts").fetchall()

    def test_a_finished_receipt_outlives_a_restart_without_the_request_text(self):
        first_server = self.start()
        body = {"text": "我的银行卡密码是多少来着", "source": "text"}
        first = self.keyed(first_server, body, "k-say")
        self.assertEqual(first[0], 202)
        for _ in range(200):
            if not first_server._live_lines:
                break
            time.sleep(0.01)
        self.assertEqual(len(first_server.mouth.calls), 1)
        again = self.start()
        self.assertEqual(self.keyed(again, body, "k-say"), first)
        self.assertEqual((again._live_lines, again.mouth.calls), (set(), []))
        [row] = self.rows()
        self.assertEqual(row[0], "k-say")
        self.assertNotIn("银行卡", str(row))
        self.assertEqual(self.keyed(again, {**body, "text": "别的"}, "k-say"), (409, {"error": "idempotency_conflict"}))


class FakeProcess:
    """An own-session backend that only records; its turn ends when the test calls turn_ended."""

    def __init__(self, manager, session):
        self.sent, self.interrupted = [], 0
        self.approval = manager.approval(session)

    def alive(self):
        return True

    def send(self, text):
        self.sent.append(text)

    def interrupt(self):
        self.interrupted += 1

    def stop(self, timeout=0):
        pass


class AnnounceSlotTest(unittest.TestCase):
    """An admitted non-P0 announcement that comes while speech plays waits in its key's slot for a tick."""
    request = SayTest.request

    def setUp(self):
        support.enable_plugins(self)
        gate = Gate(enabled=True)
        # The ticker never runs by itself: each test runs the ticks it means.
        self.server = AgentdServer(("127.0.0.1", 0), HOOK, UI, gate=gate, tick_interval=3600)
        support.give_stores(self, self.server)
        self.thread = support.serve_in_thread(self.server)
        self.server.speech = FakeRelay()
        self.server.speech.playing = True

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(2)

    def announce(self, kind, session_id, headline):
        self.server.announce({"ts": 1.0, "level": "P1", "kind": kind, "headline": headline, "project": "/repo",
                              "session_id": session_id, "detail": None})
        return [i["data"] for i in self.server.feed.since(0) if i["event"] == "announce"][-1]

    def spoken(self):
        return [(turn_id, text) for what, turn_id, text in self.server.speech.calls if what == "speak"]

    def test_a_slot_is_dropped_when_the_gate_closes_before_it_is_voiced(self):
        a = self.announce("gate_fail", "A", "A 门禁失败")
        self.announce("ci_fail", "B", "B CI失败")
        self.server.speech.playing = False
        self.server._announce_due()
        self.assertEqual(self.spoken(), [(f"announce-{a['seq']}", "A 门禁失败")])
        self.assertEqual(self.request("PUT", "/observation/quiet", {"on": True})[0], 200)
        for _ in range(3):
            self.server._announce_due()
        self.assertEqual(self.spoken(), [(f"announce-{a['seq']}", "A 门禁失败")])


class AvatarVisibilityTest(FeedServerCase):
    """While the character is hidden only lines the user started are voiced; the rest are text only."""
    say, request, lines_until_final = SayTest.say, SayTest.request, SayTest.lines_until_final

    def setUp(self):
        super().setUp()
        self.server.mouth = FakeMouth(["[intent:gr", "eet]你来了", "，管理员。"])
        self.server.speech = FakeRelay()

    def test_hiding_stops_the_speech_of_a_proactive_line_only(self):
        hide = lambda: self.request("PUT", "/avatar/visibility", {"visible": False, "reason": "user"})[0]  # noqa: E731

        def hiding_mouth(text, context):
            yield "好久没动了。下"
            self.assertEqual(hide(), 200)  # while the line is still generated
            yield "次再说。"
        self.server.mouth = SimpleNamespace(stream=hiding_mouth, history=[], max_turns=8, facts=[])
        self.assertTrue(self.server.claim_line("p-1", "（主动搭话）"))
        self.assertTrue(support.wait_for(lambda: not self.server._live_lines, timeout=support.HANG))
        self.assertEqual(self.server.speech.calls, [("speak", "p-1", "好久没动了。"), ("cancel", "client_cancel", True)])
        # A line the user started is voiced while she is hidden.
        conn, response = self.open_feed()
        line_id = self.start_line("你好")["line_id"]
        self.lines_until_final(response)
        conn.close()
        self.assertTrue(support.wait_for(lambda: ("speak", line_id, "下次再说。") in self.server.speech.calls))


class ClauseIntentTest(FeedServerCase):
    """Each [intent:x] goes to /events as clause_intent on the clause it stood in, one per clause."""
    say, request, lines_until_final = SayTest.say, SayTest.request, SayTest.lines_until_final

    def setUp(self):
        super().setUp()
        self.server.speech = FakeRelay()

    def clause_intents(self):
        return [i for i in self.server.registry.intents_since(0) if i.get("event") == "clause_intent"]

    def test_code_is_shown_not_voiced_and_each_marker_keeps_its_clause(self):
        chunks = ["[intent:greet]好的，管理员。``", "`code`", "``\n[intent:explain]这样就行。"]
        self.server.mouth = FakeMouth(chunks)
        conn, response = self.open_feed()
        line_id = self.start_line("你好")["line_id"]
        lines = self.lines_until_final(response)
        conn.close()
        self.assertEqual("".join(line["text_delta"] for line in lines), "好的，管理员。```code```\n这样就行。")
        self.assertEqual([c[2] for c in self.server.speech.calls if c[0] == "speak"], ["好的，管理员。", "\n这样就行。"])
        self.assertEqual([(i["line_id"], i["clause_id"], i["intent"]) for i in self.clause_intents()],
                         [(line_id, "u1.c0", "greet"), (line_id, "u1.c1", "explain")])


class CharacterSwitchTest(FeedServerCase):
    """A switch swaps persona and voice at once; one that fails leaves the old character."""
    say, request, lines_until_final = SayTest.say, SayTest.request, SayTest.lines_until_final

    def setUp(self):
        super().setUp()
        self.server.mouth = FakeMouth(["[intent:greet]嗯。"])
        self.server.speech = FakeRelay()
        self.server.speech.character, self.server.speech.language = "voice_a", "zh"
        self.server.mouth_factory = lambda cid: FakeMouth(["[intent:greet]哼。"])

    def switch(self, cid="birch"):
        return self.request("POST", "/character", {"id": cid})

    def test_a_switch_swaps_persona_and_voice_and_a_repeat_changes_nothing(self):
        self.assertEqual(self.switch(), (200, {"id": "birch", "changed": True}))
        self.assertEqual(self.request("GET", "/state")[1]["character"], "birch")
        self.assertEqual((self.server.speech.character, self.server.speech.language), ("voice_b", "zh"))
        conn, response = self.open_feed()
        self.start_line("你好")
        events = self.lines_until_final(response)
        conn.close()
        self.assertEqual("".join(e["text_delta"] for e in events), "哼。")
        self.assertEqual(self.switch(), (200, {"id": "birch", "changed": False}))

    def said_while_switching(self, meanwhile=lambda: None, ends=True):
        """What a message sent while the line a switch cut still runs is answered; meanwhile runs after it."""
        cut, cut_done, said = self.server._switch_cut, threading.Event(), []
        def cutting():
            cut()
            with self.server._mouth_cv: self.server._streaming_lines += 1  # the line cut, which ends in a moment
            cut_done.set()
        with unittest.mock.patch.object(self.server, "_switch_cut", cutting):
            switching = threading.Thread(target=self.switch); switching.start(); cut_done.wait(5)
        saying = threading.Thread(target=lambda: said.append(self.say("你好")[0])); saying.start()
        time.sleep(0.2); meanwhile(); time.sleep(0.2)
        if ends:
            with self.server._mouth_cv: self.server._streaming_lines -= 1; self.server._mouth_cv.notify_all()
        switching.join(5); saying.join(5)
        return said

    def test_a_message_sent_while_she_switches_waits_for_the_one_who_stands_at_the_end(self):
        self.server.mouth_factory = lambda cid: FakeMouth([f"[intent:greet]{cid}。"])
        again = threading.Thread(target=self.switch, args=("aster",))
        for meanwhile, answered in ((lambda: None, "birch。"), (again.start, "aster。")):
            conn, response = self.open_feed()
            self.assertEqual(self.said_while_switching(meanwhile), [202])
            self.assertEqual("".join(e["text_delta"] for e in self.lines_until_final(response)), answered); conn.close()
            self.server.set_character("aster")
        again.join(5)

    def test_a_stop_ends_a_message_that_waits_for_a_switch(self):
        self.assertEqual(self.said_while_switching(lambda: self.server.cancel_turn("client_cancel")), [409])
        self.assertEqual((self.server.character, len(self.server._live_lines)), ("birch", 0))

    def test_a_line_that_never_ends_holds_up_neither_the_switch_nor_the_next_line(self):
        conn, response = self.open_feed()
        with unittest.mock.patch("daemon.character_switch.LAST_WORDS", 0.5): self.assertEqual(self.said_while_switching(ends=False), [202])
        self.assertEqual("".join(e["text_delta"] for e in self.lines_until_final(response)), "哼。"); conn.close()
        self.assertEqual(self.server.character, "birch")

    def test_a_failed_switch_keeps_the_old_character_and_the_next_one_goes_through(self):
        old = self.server.mouth
        cut = self.server.turn_generation
        self.assertEqual(self.switch("nobody"), (400, {"error": "unknown_character"}))
        with unittest.mock.patch.object(characters.Repository, "load_card", side_effect=ValueError("card")):
            self.assertEqual(self.switch(), (400, {"error": "invalid_persona_or_lore", "detail": "ValueError: card"}))
        self.assertEqual(self.server.turn_generation, cut, "a character that does not load cuts nothing")
        with unittest.mock.patch.object(characters.Repository, "voice", side_effect=RuntimeError("voice")):
            self.assertEqual(self.switch()[0], 500)
        self.assertEqual((self.server.character, self.server.speech.character), ("aster", "voice_a"))
        self.assertIs(self.server.mouth, old)
        self.assertEqual(self.say("静音"), (200, {"command": "mute"}))
        self.assertEqual(self.switch()[0], 200)


class SpeechStreamTest(FeedServerCase):
    def open_speech(self, query=""):
        conn = http.client.HTTPConnection("127.0.0.1", self.server.server_port, timeout=2)
        conn.request("GET", "/speech" + query, headers={"Authorization": f"Bearer {UI}"})
        return conn, conn.getresponse()

    def open_events(self):
        """An open /events stream: (response, read(event) -> the data of the next event of that name)."""
        conn = http.client.HTTPConnection("127.0.0.1", self.server.server_port, timeout=5)
        conn.request("GET", "/events", headers={"Authorization": f"Bearer {UI}"})
        response = conn.getresponse()

        def read(event):
            while (line := response.fp.readline()) != f"event: {event}\n".encode():
                self.assertTrue(line, "the stream ended")
            return json.loads(response.fp.readline()[len("data: "):])
        return response, read

    def relay(self, voice):
        from voice.speech import SpeechRelay
        return SpeechRelay("http://127.0.0.1:9", epoch=1, character=voice, language="zh", engine=unittest.mock.Mock())

    def follow(self, relay):
        """Her voice is rebuilt as a voice that speaks through relay."""
        self.server.bindings = SimpleNamespace(voice_provider="gsv_cpp", voice=lambda cid: ("voice_b", "zh"))
        self.server.voice_kind = "gsv_api"
        self.server.voice = SimpleNamespace(close=lambda: None)
        relay.lines = self.server.speech_lines
        self.server.rebuild_voice = lambda cid: setattr(self.server, "speech", relay)
        self.server._follow_voice()

    def test_a_voice_that_comes_or_is_replaced_goes_on_in_the_open_streams(self):
        conn, response = self.open_speech()
        self.assertEqual(response.status, 200)
        hello = json.loads(response.fp.readline())
        self.assertEqual((hello["event"], hello["latest_seq"]), ("stream.hello", 0))
        self.assertEqual(response.fp.readline(), b"\n")  # an idle stream shows at once that it is alive
        events, read = self.open_events()
        read("snapshot")
        for n, voice in enumerate(("voice_a", "voice_b"), 1):
            relay = self.relay(voice)
            self.follow(relay)
            relay.lines.publish(None, {"event": "speech.begin", "speech_id": voice, "seq": 0})
            self.assertEqual(json.loads(response.fp.readline()),
                             {"event": "speech.begin", "speech_id": voice, "seq": 0, "stream_seq": n})
        self.server.registry.publish_event("text_line", {"line_id": "l"})
        self.assertEqual(read("text_line")["line_id"], "l")
        conn.close()
        events.close()

    def test_a_cursor_of_another_process_or_over_lost_lines_is_answered_as_defined(self):
        definitions = Path(__file__).resolve().parents[3] / "protocol/C2-speech-stream/messages"
        lines = self.server.speech_lines
        for n in range(lines.items.maxlen + 1):
            lines.publish(None, {"event": "complete", "seq": n})
        for query, kind in (("?after=beef-1", "stream.reset"), (f"?after={lines.stream_epoch}-0", "stream.gap")):
            conn, response = self.open_speech(query)
            told = [json.loads(response.fp.readline()) for _ in range(2)]
            conn.close()
            self.assertEqual([line["event"] for line in told], ["stream.hello", kind])
            for line in told:
                definition = schema.load(definitions / f"{line['event']}.json")
                self.assertEqual(list(schema.problems(definition, line)), [])

    def test_the_open_events_stream_names_the_character_a_switch_brings(self):
        events, read = self.open_events()
        self.assertEqual(read("snapshot")["character"], "aster")
        self.assertTrue(self.server.set_character("birch"))
        told = read("snapshot")
        self.assertEqual((told["character"], told["state"], told["behaviors"]), ("birch", "idle", []))
        events.close()


# C6 local-only heartbeat fields with values that appear nowhere else, and those values as they would be written out.
RAW_SENSING = {"input": {"key_idle_s": 7193.5, "scroll_idle_s": 5839.75,
                         "click_idle_s": 4651.5, "keys_10s": 3917, "keys_60s": 9137,
                         "switches_60s": 6529},
               "mouse": {"app": "Finder", "bundle_id": "x.Finder", "pid": 2, "window_id": 5, "x": 4723, "y": 3187}}
RAW_SENSING_VALUES = [str(int(v)) for v in RAW_SENSING["input"].values()] + ["4723", "3187"]


class AttentionServerTest(FeedServerCase):
    request = SayTest.request
    say = SayTest.say

    def setUp(self):
        super().setUp()
        state = Path(self.tmp.name)
        self.server.attention = AttentionStore(state / "attention.sqlite", Blacklist(state / "blacklist.json"))
        self.addCleanup(self.server.attention.close)

    def beat(self, ts, app, title, **extra):
        body = {"ts": ts, "front": {"app": app, "bundle_id": f"x.{app}", "pid": 1, "window_id": hash(app) % 1000,
                                    "title": title},
                "mouse": None, "idle_s": 0.0, "locked": False, "asleep": False, "secure_input": False, **extra}
        status, answer = self.request("POST", "/user/coarse", support.user_beat(body))
        self.assertEqual(status, 200, answer)
        return answer["paused"]

    def coding_sessions(self):
        """Sessions and typed text shared, the blacklist hiding titles with "bank" and "payroll": vault-ledger (finished)
        hidden by its first prompt, payroll-sync (waiting) by the title it kept, garden-notes (finished) shown."""
        self.request("PUT", "/observation/quiet", {"on": False})
        self.server.attention.blacklist.path.write_text(json.dumps(DEFAULTS), encoding="utf-8")
        self.server.share_agent_sessions = self.server.share_typed_text = True
        hidden = set()
        self.server.session_logs = SimpleNamespace(
            running=True, title=lambda source, session_id: None, hidden=lambda *key: key in hidden,
            hide=lambda *key: hidden.add(key), start=lambda: None, stop=hidden.clear,
            join=lambda timeout: None)
        self.server.attention.blacklist.add("titles", "bank")
        asks = {"hook_event_name": "PreToolUse", "tool_name": "AskUserQuestion"}
        for session, cwd, prompt, end in (("A", "/w/vault-ledger", "bank transfer", {"hook_event_name": "Stop"}),
                                          ("B", "/w/payroll-sync", "payroll plan", asks),
                                          ("C", "/w/garden-notes", "garden notes", {"hook_event_name": "Stop"})):
            self.assertTrue(ServerTest.log(self, "UserPromptSubmit", session=session, cwd=cwd, prompt=prompt))
            self.assertTrue(ServerTest.log(self, end.pop("hook_event_name"), session=session, cwd=cwd, **end))
        self.server.attention.blacklist.add("titles", "payroll")

    def assert_names_no_hidden_session(self, context):
        for name in ("vault-ledger", "bank transfer", "payroll-sync", "payroll plan"):
            self.assertNotIn(name, context)

    def test_mouth_context_lists_no_coding_session_while_paused_or_with_unreadable_rules(self):
        unreadable = lambda: self.server.attention.blacklist.path.write_text("{", encoding="utf-8")  # noqa: E731
        for case, hide in (("paused", lambda: self.request("PUT", "/observation/quiet", {"on": True})),
                           ("unreadable blacklist", unreadable)):
            with self.subTest(case):
                self.coding_sessions()
                hide()
                context = self.server.context()
                self.assert_names_no_hidden_session(context)
                self.assertNotIn("garden", context)

    def test_mouth_context_names_no_hidden_coding_session_nor_its_approval_cards(self):
        self.coding_sessions()
        shown = {s["session_id"]: s["display_session"] for s in self.server.registry.snapshot()["sessions"]}

        def card(session, cwd, summary, **ended):
            return {"display_session": shown[session], "source": "claude", "session_id": session, "cwd": cwd,
                    "kind": "tool", "dispatch": None, "work": None, "tool_name": "Write", "tool_summary": summary, "dangerous": False,
                    **({"decision": "allow", "ended_by": "card", "ago_s": 60.0, **ended} if ended else {})}
        pending = [card("B", "/w/payroll-sync", "/w/payroll-sync/salaries.csv"),
                   card("C", "/w/garden-notes", "/w/garden-notes/todo.md")]
        ended = [card("A", "/w/vault-ledger", "/w/vault-ledger/iban.txt", decision="deny"),
                 card("C", "/w/garden-notes", "/w/garden-notes/plan.md", decision="allow")]
        with unittest.mock.patch.object(self.server.broker, "pending", lambda: pending), \
                unittest.mock.patch.object(self.server.broker, "recent", lambda seconds: ended):
            context = self.server.context()
        self.assertIn("Sessions: garden notes done", context)
        self.assertIn("Pending approvals (1): garden notes wants Write: /w/garden-notes/todo.md", context)
        self.assertIn("Recent approvals: garden notes wants Write: /w/garden-notes/plan.md: approved", context)
        self.assert_names_no_hidden_session(context)
        for summary in ("salaries.csv", "iban.txt"):
            self.assertNotIn(summary, context)

    def test_mouth_context_names_apps_and_durations_but_no_titles(self):
        self.server.mouth = FakeMouth(["好。"])
        now = time.time()
        for i in range(121):
            self.beat(now - 130 + i, "Safari", "某个私密标题")
        # Today starts before the beats even when the test runs just after midnight.
        with unittest.mock.patch("daemon.context.midnight", return_value=now - 3600):
            conn, response = self.open_feed()
            self.start_line("今天在哪花了多少时间")
            self.lines_until_final(response)
            conn.close()
        context = self.server.mouth.calls[0][1]
        self.assertIn("Safari 2 min", context)
        self.assertNotIn("某个私密标题", context)

    def test_attention_context_has_no_raw_input(self):
        self.server.mouth = FakeMouth(["好。"])
        self.server.share_screen_text = True
        now = time.time()
        for i in range(30):
            self.assertFalse(self.beat(now - 29 + i, "Code", "x", **RAW_SENSING))
        conn, response = self.open_feed()
        self.start_line("我刚才在干嘛")
        self.lines_until_final(response)
        conn.close()
        [(text, context)] = self.server.mouth.calls
        self.assertIn("Scene: ", context)
        for raw in RAW_SENSING_VALUES:
            self.assertNotIn(raw, text + context)

    lines_until_final = SayTest.lines_until_final


class ObservedCase(FeedServerCase):
    """An attention store; it and the server read the clock self.now."""
    request = SayTest.request

    def setUp(self):
        super().setUp()
        self.state = Path(self.tmp.name)
        self.now = time.time()
        self.server.clock = lambda: self.now
        self.server.attention = AttentionStore(
            self.state / "attention.sqlite", Blacklist(self.state / "blacklist.json"), clock=self.server.clock)
        self.addCleanup(self.server.attention.close)


class RecordServerTest(ObservedCase):
    """POST /context/timeline and the steps of the user's coding sessions."""
    log = ServerTest.log

    def setUp(self):
        super().setUp()
        support.open_timeline(self, self.state / "timeline.sqlite", self.server.attention.blacklist, self.server, clock=self.server.clock)

    def post(self, *agos):
        """What was typed so many seconds ago, sent now."""
        return self.request("POST", "/context/timeline", {"records": [support.typed(self.now - ago) for ago in agos]}, UI)

    def rows(self):
        return self.server.timeline.db.execute("SELECT text, value_len FROM timeline ORDER BY ts, id").fetchall()

    def test_do_not_disturb_drops_events_sent_after_it_ends(self):
        self.assertEqual(self.request("PUT", "/observation/quiet", {"on": True})[0], 200)
        self.now += 10
        self.assertEqual(self.post(0), (200, {"paused": True}))
        self.now += 20
        self.assertEqual(self.request("PUT", "/observation/quiet", {"on": False})[0], 200)
        self.now += 1
        self.assertEqual(self.post(25, 6, 0), (200, {"stored": 1, "dropped": 2}))
        self.assertEqual(len(self.rows()), 1)

    def test_a_hidden_span_drops_events_sent_after_she_is_shown(self):
        shown = lambda visible: self.request("PUT", "/avatar/visibility", {"visible": visible, "reason": "user"})[0]  # noqa: E731
        self.now -= 30
        self.assertEqual(shown(False), 200)
        self.now += 10
        self.assertEqual(shown(False), 200)  # hidden again: the span runs on
        self.now += 10
        self.assertEqual(shown(True), 200)
        self.now += 10
        self.assertEqual(self.post(25, 5, 0), (200, {"stored": 2, "dropped": 1}))
        self.assertEqual(len(self.rows()), 2)

    def test_typed_text_is_kept_only_while_it_is_shared_and_its_length_always(self):
        self.assertEqual(self.post(1), (200, {"stored": 1, "dropped": 0}))
        self.server.share_typed_text = True
        self.assertEqual(self.post(0), (200, {"stored": 1, "dropped": 0}))
        self.assertEqual(self.rows(), [(None, 3), ("写一半", 3)])

    def test_a_shared_session_prompt_is_kept_without_typed_text(self):
        self.server.share_agent_sessions = True
        self.assertTrue(self.log("UserPromptSubmit", prompt="帮我看看"))
        self.assertTrue(self.log("UserPromptSubmit", session="B", prompt="长" * 2600))
        self.assertTrue(self.log("UserPromptSubmit", session="C", prompt=""))
        self.assertEqual([(e["agent"], e["cwd"], e["text"]) for e in self.server.coding.prompts(0)],
                         [("claude", "/w", "帮我看看"), ("claude", "/w", "长" * 1500 + "…" + "长" * 500)])


class UserStateForgetTest(ObservedCase):
    """Deleting observations or revoking consent also drops the user state held in memory."""

    def before_away(self, state, absence=None):
        return self.server.before_away.update({"stuck": False, "thread": None, "on_mind": None, "blocker": None, **state}, self.now, absence)

    def held(self):
        self.before_away({"activity": "coding", "stuck": True, "thread": "repo"})
        return self.before_away({"activity": "away"}, {"id": "1-1", "since": self.now})

    def test_each_way_of_forgetting_drops_the_held_state(self):
        forget = {"observation": lambda: self.request("DELETE", "/observation?range=15m"),
                  "attention": lambda: self.request("DELETE", "/attention"),
                  "typed_text": lambda: (self.server.consent.revoke(["typed_text"]), self.server.sync_privacy()),
                  "blacklist": lambda: self.request("POST", "/blacklist",
                                                    {"field": "bundle_ids", "value": "x.Code", "delete_existing": True})}
        for name, call in forget.items():
            with self.subTest(name):
                self.assertIsNotNone(self.held())
                call()
                self.assertIsNone(self.before_away({"activity": "reading"}))


class HeldSceneTest(ObservedCase):
    """The scene is asked for many times a second; the stores are read again only for what may have changed it."""

    def setUp(self):
        super().setUp()
        self.server._stopped.set()  # its ticks would beat and ask by themselves
        self.server._ticker.join(2)
        s = self.server
        s.timeline = support.open_timeline(self, self.state / "timeline.sqlite", s.attention.blacklist, clock=s.clock)
        s.share_screen_text = s.share_typed_text = s.share_agent_sessions = True
        s.sync_privacy()
        read, self.reads = s.timeline.inputs, 0

        def counted(*args, **kwargs):
            self.reads += 1
            return read(*args, **kwargs)
        s.timeline.inputs = counted
        self.beat()

    def beat(self, title="server.py"):
        self.now += 0.01
        front = {"app": "Code", "bundle_id": "com.microsoft.VSCode", "pid": 1, "window_id": 3, "title": title}
        self.assertEqual(self.request("POST", "/user/coarse", {"ts": self.now, "idle_s": 0, "locked": False, "asleep": False, "window": {
            "front": front, "mouse": None, "secure_input": False}})[0], 200)

    def test_the_stores_are_read_once_until_something_they_give_changes(self):
        s = self.server
        for name, change in {
                "a beat": lambda: self.beat("other.py"),
                "a deletion": lambda: s.attention.clear(self.now - 60),
                "typed text off": s.timeline.clear_typed_text,
                "sessions off": lambda: setattr(s, "share_agent_sessions", False),
                "an exclusion": lambda: s.attention.blacklist.add("app_names", "Mail"),
                "a timeline deletion": s.timeline.clear,
                "a second": lambda: setattr(self, "now", self.now + 1)}.items():
            with self.subTest(name):
                s.activity()
                self.reads = 0
                for _ in range(10):
                    s.activity()
                self.assertEqual(self.reads, 0)
                change()
                self.reads = 0
                for _ in range(10):
                    s.activity()
                self.assertEqual(self.reads, 1)

    def test_where_the_input_is_and_what_was_typed_tell_the_folder_and_what_is_on_the_users_mind(self):
        repo = self.state / "garden"
        (repo / ".git").mkdir(parents=True)
        self.server.privacy_config = config = self.state / "config.json"
        config.write_text(json.dumps({"share_typed_text": True, "share_screen_text": True, "share_agent_sessions": True}), encoding="utf-8")
        where = {"bundle_id": "com.microsoft.VSCode", "doc": str(repo / "a.py")}
        focus = {**support.typed(self.now, None, **where), "kind": "focus", "target": None, "value_len": None, "shrink": None, "edits": None}
        said = support.typed(self.now, "先浇水。再剪枝", **where, target={"role": "AXTextField", "title": "Message"})
        self.assertEqual(self.request("POST", "/context/timeline", {"records": [focus, said]}, UI), (200, {"stored": 2, "dropped": 0}))
        scene = self.server.activity()
        self.assertEqual((Path(scene["thread"]).name, scene["on_mind"]["text"], scene["on_mind"]["source"]), ("garden", "再剪枝", "field"))

    def test_a_correction_and_a_pause_show_at_once(self):
        self.assertEqual(self.server.activity()["activity"], "other")
        self.assertEqual(self.request("PUT", "/context/activity", {"activity": "reading", "minutes": 5})[0], 200)
        scene = self.server.activity()
        self.assertEqual((scene["activity"], scene["corrected"]), ("reading", True))
        self.assertIsNotNone(scene["now"])
        self.server.set_quiet_until(self.now + 60)
        self.assertIsNone(self.server.activity()["now"])

    def test_a_correction_made_on_her_own_page_is_of_the_window_used_before_it(self):
        def front(seconds=5, **window):
            for _ in range(seconds):
                self.now += 1
                self.assertEqual(self.request("POST", "/user/coarse", {"ts": self.now, "idle_s": 0, "locked": False, "asleep": False, "window": {
                    "front": {"pid": 1, "window_id": 3, "title": "t", **window}, "mouse": None, "secure_input": False}})[0], 200)
            told = self.request("GET", "/diag/state")[1]["context"]["activity"]
            return self.server.activity()["activity"], told["activity"], told["corrected"]
        editor = {"app": "Code", "bundle_id": "com.microsoft.VSCode"}
        her = {"app": "Agentic Complex", "bundle_id": COMPANION_BUNDLE, "own": True}
        self.server.attention.blacklist.add("app_names", "Bank")
        self.assertEqual(front(**editor), ("coding", "coding", False))
        self.assertEqual(front(**her), ("other", "coding", False))
        self.assertEqual(self.request("PUT", "/context/activity", {"activity": "reading", "minutes": 60})[0], 200)
        self.assertEqual(front(**her), ("other", "reading", True))
        self.assertEqual(front(app="Bank", bundle_id="x.bank")[0], "other")
        self.assertEqual(front(**editor), ("reading", "reading", True))
        front(**her)
        self.assertEqual(self.request("PUT", "/context/activity", {"activity": None})[0], 200)
        self.assertEqual(front(**her), ("other", "coding", False))


class AwarenessOffDeleteTest(FeedServerCase):
    """With screen awareness off, the deletes take from the stores' files it left."""
    request = SayTest.request

    def test_a_delete_whose_file_a_reader_kept_is_not_reported_done(self):
        self.server.state_dir = state = Path(self.tmp.name)
        with contextlib.closing(AttentionStore(state / "attention.sqlite",
                                               Blacklist(state / "blacklist.json"))) as attention:
            attention.ingest({"ts": time.time(), "idle_s": 0, "front": {"app": "Xcode", "window_id": 7}})
        for path in ("/observation?range=15m", "/attention"):
            with self.subTest(path), unittest.mock.patch("api.observation.checkpoint", return_value=False):
                self.assertEqual(self.request("DELETE", path), (500, {"error": "delete_incomplete"}))


class EpisodeServerTest(ObservedCase):
    def test_a_title_pattern_takes_the_episodes_whose_text_or_source_windows_it_matches_when_asked_to(self):
        db = open_store(self.state / "agentd.sqlite")
        self.addCleanup(db.close)
        episodes = self.server.episodes = Episodes(db)
        for title, windows in (("写代码", ["server.py"]), ("看招商银行账单", []), ("看账单", ["招商银行 - 账单"])):
            support.add_episode(episodes, self.now - 900, self.now - 300, title, apps=["x.Chrome"], titles=windows)
        for delete, kept in ((False, ["写代码", "看招商银行账单", "看账单"]), (True, ["写代码"])):
            body = {"field": "titles", "value": "银行", "delete_existing": delete}
            self.assertEqual(self.request("POST", "/blacklist", body)[0], 200)
            self.assertEqual([row["title"] for row in episodes.between(0, self.now)], kept)


class ObservationControlTest(ObservedCase):
    """Observation pause and blacklist over HTTP."""
    beat = AttentionServerTest.beat

    def setUp(self):
        super().setUp()
        self.server.share_screen_text = True
        self.server.capture = CaptureManager(self.server.feed, self.server.attention.blacklist,
                                             lambda: {"window_id": 2, "app": "Code", "bundle_id": "x.Code"}, support.budget_store(self),
                                             clock=self.server.clock, vision=SimpleNamespace(describe=lambda png, user: "代码"))

    def test_pause_stores_nothing_refuses_looks_and_ends_by_itself(self):
        self.assertFalse(self.beat(self.now, "Code", "x"))
        status, body = self.request("PUT", "/observation/quiet", {"on": True, "until": self.now + 3600})
        self.assertEqual(status, 200)
        self.assertEqual(self.request("GET", "/state")[1]["observation"],
                         {"quiet": True, "quiet_until": body["quiet_until"], "off": False})
        self.assertEqual([i["data"]["quiet_until"] for i in self.server.feed.since(0) if i["event"] == "observation_state"],
                         [body["quiet_until"]])
        stored = len(self.server.attention.events("window"))
        self.now += 1
        self.assertTrue(self.beat(self.now, "Safari", "新闻"))
        self.assertEqual(self.request("POST", "/context/text", {"window_id": 2, "app": "Code", "text": "x",
                                                                "source": "ax"}), (200, {"paused": True}))
        self.assertEqual(len(self.server.attention.events("window")), stored)
        self.assertEqual(self.server.look(),
                         (409, {"error": "paused", "reason": "paused", "status": "unavailable"}))
        self.assertEqual(self.server.capture.observations, {})
        self.now += 3600
        self.assertFalse(self.beat(self.now, "Safari", "新闻"))
        self.assertEqual(len(self.server.attention.events("window")), stored + 1)
        self.assertEqual(self.server.look()[0], 202)
        self.assertEqual(self.request("GET", "/state")[1]["observation"],
                         {"quiet": False, "quiet_until": None, "off": False})

    def test_a_lock_counts_and_the_window_is_dropped_when_its_host_is_no_host(self):
        window = {"front": {"app": "Safari", "window_id": 3, "title": "x", "url_host": "https://bank.example/private"}}
        status, answer = self.request("POST", "/user/coarse", {"ts": self.now, "idle_s": 0, "edge": "lock", "locked": True, "window": window})
        self.assertEqual((status, answer["presence"]), (200, "locked"))
        self.assertEqual(self.server.attention.events("window"), [])

    def test_hidden_stores_nothing_and_leaves_do_not_disturb_as_it_is(self):
        shown = lambda visible: self.request("PUT", "/avatar/visibility", {"visible": visible, "reason": "user"})[0]  # noqa: E731
        observation = {"quiet": False, "quiet_until": None, "off": False}
        self.assertEqual(shown(False), 200)
        self.assertTrue(self.beat(self.now, "Code", "x"))
        self.assertEqual(self.request("POST", "/context/text", {"window_id": 2, "app": "Code", "text": "x",
                                                                "source": "ax"}), (200, {"paused": True}))
        self.assertEqual(self.server.look(),
                         (409, {"error": "paused", "reason": "paused", "status": "unavailable"}))
        self.assertEqual((self.server.attention.events("window"), self.server.capture.observations), ([], {}))
        self.assertEqual(self.request("GET", "/state")[1]["observation"], observation)
        # Do not disturb outlives her showing again, and its end does not resume observation while she is hidden.
        self.assertEqual(self.request("PUT", "/observation/quiet", {"on": True})[0], 200)
        self.assertEqual(shown(True), 200)
        self.assertEqual(self.request("GET", "/state")[1]["observation"], {**observation, "quiet": True})
        self.assertTrue(self.beat(self.now, "Code", "x"))
        self.assertEqual(shown(False), 200)
        self.assertEqual(self.request("PUT", "/observation/quiet", {"on": False})[0], 200)
        self.assertTrue(self.beat(self.now, "Code", "x"))
        self.assertEqual(shown(True), 200)
        self.assertFalse(self.beat(self.now, "Code", "x"))
        self.assertEqual(len(self.server.attention.events("window")), 1)
        self.assertEqual(self.request("GET", "/state")[1]["observation"], observation)

    def test_blacklist_delete_takes_every_stored_spelling_of_the_host(self):
        file = Path(self.tmp.name) / "blacklist.json"
        data = json.loads(file.read_text(encoding="utf-8"))
        data["domains"] += ["Mail.Example.com", "München.DE."]
        file.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
        for body in ({"field": "domains", "value": "mail.example.com"}, {"field": "domains", "value": "xn--mnchen-3ya.de"}):
            with self.subTest(body=body):
                self.assertEqual(self.request("DELETE", "/blacklist", body), (200, {"removed": True}))
        data = self.request("GET", "/blacklist")[1]
        self.assertFalse({"Mail.Example.com", "München.DE."} & set(data["domains"]))
        for value in ("[::1]", "Build_Box.local"):
            with self.subTest(value=value):
                self.assertEqual(self.request("POST", "/blacklist", {"field": "domains", "value": value,
                                                                     "delete_existing": False})[0], 200)
                self.assertTrue(self.server.attention.blacklist.hides_domain(value.lower()))
                self.assertEqual(self.request("DELETE", "/blacklist", {"field": "domains", "value": value.upper()}),
                                 (200, {"removed": True}))

    def test_a_windows_program_name_typed_in_any_case_hides_the_program(self):
        entry = {"field": "bundle_ids", "value": "Notepad.EXE"}
        self.assertEqual(self.request("POST", "/blacklist", {**entry, "delete_existing": False})[0], 200)
        blacklist = self.server.attention.blacklist
        self.assertTrue(blacklist.hides({"app": "Editor", "bundle_id": "notepad.exe"}))
        self.assertEqual(self.request("DELETE", "/blacklist", entry), (200, {"removed": True}))
        self.request("POST", "/blacklist", {"field": "bundle_ids", "value": "com.example.Editor", "delete_existing": False})
        self.assertTrue(blacklist.hides({"app": "Editor", "bundle_id": "com.example.Editor"}))


class ContextEditTest(ObservedCase):
    """Deleting what a line used ends the line."""
    say = SayTest.say
    lines_until_final = SayTest.lines_until_final

    def test_deleting_what_she_saw_cancels_the_live_line_that_used_it(self):
        self.server.speech = FakeRelay()
        self.server.capture = CaptureManager(self.server.feed, self.server.attention.blacklist,
                                             lambda: {"window_id": 2, "app": "Code", "bundle_id": "x.Code"}, support.budget_store(self),
                                             clock=self.server.clock, share_text=True)
        for path in ("/attention", "/observation?range=15m", "/context/items/window_text"):
            with self.subTest(path=path):
                self.now += 1
                self.assertEqual(self.request("POST", "/context/text", {"window_id": 2, "app": "Code", "bundle_id": "x.Code",
                                                                        "text": f"正文 {path}", "source": "ax"})[0], 202)
                self.server.mouth = FakeMouth(["[intent:explain]一"] + ["二"] * 50, delay=0.05)
                conn, response = self.open_feed()
                self.start_line("说个长的")
                self.assertEqual(self.next_event(response)["event"], "turn_accepted")
                self.next_event(response)
                self.assertEqual(self.request("DELETE", path)[0], 200)
                events = self.lines_until_final(response)
                conn.close()
                self.assertEqual((events[-1]["cancelled"], events[-1]["error"]), (True, "context_cleared"))
                self.assertLess(len(events), 40)
                self.assertTrue(support.wait_for(lambda: not self.server._live_lines, timeout=support.HANG))


if __name__ == "__main__":
    unittest.main()
