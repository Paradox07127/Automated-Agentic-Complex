import contextlib
import datetime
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
import test_route_registry

from sessions.approvals import ApprovalBroker  # noqa: E402
from sessions.events import normalize_claude  # noqa: E402
from observation.attention import AttentionStore  # noqa: E402
from observation.capture import CaptureManager  # noqa: E402
from character.character_state import CharacterState  # noqa: E402
from character.feed import Feed  # noqa: E402
from character.gate import Gate  # noqa: E402
from observation.blacklist import DEFAULTS, Blacklist  # noqa: E402
from brain import characters  # noqa: E402
from brain.provider import Mouth  # noqa: E402
from brain.language import ReplyLanguage  # noqa: E402
import c1  # noqa: E402
import codex_hook_forward  # noqa: E402
from personal.episodes import Episodes  # noqa: E402
from personal.memory import Memory  # noqa: E402
from daemon.error_record import ErrorLog  # noqa: E402
from daemon.agentd_server import AgentdServer  # noqa: E402
from daemon.main import parse_args  # noqa: E402
from infra.tokens import read_token, write_secret  # noqa: E402
from observation import spatial  # noqa: E402
from infra.platform import make_private_dir  # noqa: E402
from infra.store import open_store  # noqa: E402
from brain.egress import EgressPolicy  # noqa: E402

HOOK, UI, EVENTS = "hook-token", "ui-token", "events-token"
WINDOW = 0.3


def attention_context(attention):
    """The context rows of an AttentionStore, oldest first."""
    with attention.lock:
        rows = attention.db.execute("SELECT ts, kind, url_host, title, text FROM context ORDER BY ts").fetchall()
    return [dict(zip(("ts", "kind", "url_host", "title", "text"), row)) for row in rows]


def stored(state, character_id, db=None):
    """The snapshot a fresh CharacterState on state's store (or db) loads for character_id."""
    fresh = CharacterState(db or state.db, state.profiles, state.clock)
    fresh.use(character_id)
    return fresh.snapshot()


class UserRoutesTest(unittest.TestCase):
    request = test_route_registry.ProactiveRoutesTest.request

    def setUp(self):
        with unittest.mock.patch.object(AgentdServer, "server_bind"), \
                unittest.mock.patch.object(AgentdServer, "server_activate"):
            self.server = AgentdServer(("127.0.0.1", 48810), HOOK, UI, events_token=EVENTS)
        self.server.server_port = 48810
        self.addCleanup(self.server.server_close)

    def test_coarse_rejects_content_keys(self):
        with tempfile.TemporaryDirectory() as directory:
            policy = Path(directory) / "privacy.json"
            policy.write_text('{"sense_input_counts": true}', encoding="utf-8")
            self.server.privacy_config = policy
            beat = {"ts": time.time(), "idle_s": 0}
            for field, value in (("front", {"app": "Code"}), ("title", "notes.txt"), ("app", "Code"),
                                 ("url_host", "example.com"), ("text", "hi")):
                with self.subTest(field=field):
                    self.assertEqual(self.request("POST", "/user/coarse", {**beat, field: value}),
                                     (400, {"error": "invalid_payload", "path": field}))
            self.assertEqual(self.request("POST", "/user/coarse", {**beat, "input": {"keys_10s": 3, "app": "Code"}}),
                             (400, {"error": "invalid_payload", "path": "input.app"}))
            self.assertEqual(self.server.user_now.snapshot()["revision"], 0)


class UserNowReadersTest(unittest.TestCase):
    """Each reader of presence, return, meeting, typing, fullscreen and stage takes user_now's judgment; screen awareness
    is on, as with it off a beat judges presence alone."""
    request = test_route_registry.ProactiveRoutesTest.request

    def setUp(self):
        with unittest.mock.patch.object(AgentdServer, "server_bind"), \
                unittest.mock.patch.object(AgentdServer, "server_activate"):
            self.server = AgentdServer(("127.0.0.1", 48810), HOOK, UI, events_token=EVENTS, gate=Gate(enabled=True))
        self.server.server_port = 48810
        self.addCleanup(self.server.server_close)
        patcher = unittest.mock.patch.dict("infra.plugins.resolved", screen_awareness=True)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.ts = time.time()
        self.server.clock = lambda: self.ts

    def beat(self, step=1, idle_s=0, **fields):
        self.ts += step
        return self.request("POST", "/user/coarse", {"ts": self.ts, "idle_s": idle_s, **fields})

    def test_the_answer_says_paused_while_observation_is_paused_or_she_is_hidden(self):
        support.enable_plugins(self, "screen_awareness")
        shown = lambda visible: self.request("PUT", "/avatar/visibility", {"visible": visible, "reason": "user"})[0]  # noqa: E731
        self.assertIs(self.beat()[1]["paused"], False)
        self.assertEqual(self.request("PUT", "/observation/paused", {"minutes": 5})[0], 200)
        self.assertIs(self.beat()[1]["paused"], True)
        self.assertEqual(self.request("PUT", "/observation/paused", {"minutes": 0})[0], 200)
        self.assertIs(self.beat()[1]["paused"], False)
        self.assertEqual(shown(False), 200)
        self.assertIs(self.beat()[1]["paused"], True)
        self.assertEqual(shown(True), 200)
        self.assertIs(self.beat()[1]["paused"], False)


class ServerTest(unittest.TestCase):
    def setUp(self):
        support.enable_plugins(self)
        broker = ApprovalBroker(hook_timeout=WINDOW + 0.5, margin=0.5)
        self.server = AgentdServer(("127.0.0.1", 0), HOOK, UI, broker=broker, events_token=EVENTS)
        # Lists that read and hide no coding session: without lists to read, every session is hidden.
        self.server.state_dir = Path(self.enterContext(tempfile.TemporaryDirectory()))
        support.deny_blacklist(self.server.state_dir / "blacklist.json")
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

    def test_hook_events_leave_the_runtime_notice_alone_and_a_write_still_pokes_it(self):
        self.server.runtime_notice = unittest.mock.Mock()
        control = ("POST", "/approvals/abcd/decision", {"decision": "allow", "generation": 1})
        self.request(*control)
        support.until(self, lambda: self.server.runtime_notice.poke.call_count == 1, support.HANG, "a write never poked")
        for _ in range(3):
            self.hook("claude", "Stop")
        self.request(*control)
        support.until(self, lambda: self.server.runtime_notice.poke.call_count >= 2, support.HANG, "a write never poked")
        self.assertEqual(self.server.runtime_notice.poke.call_count, 2)

    def test_a_refused_request_body_is_read_before_the_connection_closes(self):
        # A close with the body unread resets the connection; Windows then drops the reply the client has not read.
        body = json.dumps({"session_id": "A"}).encode()
        with socket.create_connection(("127.0.0.1", self.port), timeout=5) as client:
            client.sendall(b"POST /hook/claude HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer bad\r\n"
                           b"Content-Type: application/json\r\nContent-Length: %d\r\n\r\n" % len(body))
            reply = b""
            while not reply.endswith(b'{"error": "unauthorized"}'):
                reply += client.recv(4096)
            self.assertTrue(reply.startswith(b"HTTP/1.1 401 "))
            client.settimeout(0.2)
            with self.assertRaises(TimeoutError):  # no close yet: the server waits for the body it was told of
                client.recv(1)
            client.settimeout(5)
            client.sendall(body)
            self.assertEqual(client.recv(4096), b"")

    def test_events_token_reads_events_and_state_only(self):
        self.assertEqual(self.request("GET", "/state", token=EVENTS)[0], 200)
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        conn.request("GET", "/events", headers={"Authorization": f"Bearer {EVENTS}"})
        response = conn.getresponse()
        self.assertEqual(response.status, 200)
        conn.close()
        for method, path, body in (("GET", "/approvals", None), ("GET", "/feed", None),
                                   ("POST", "/approvals/ab/decision", {"decision": "allow", "generation": 1}),
                                   ("POST", "/say", {"text": "停下"}),
                                   ("POST", "/hook/claude", {"hook_event_name": "Stop", "session_id": "A"})):
            self.assertEqual(self.request(method, path, body, token=EVENTS)[0], 401, path)

    def test_fixed_text_follows_the_display_language_under_auto(self):
        self.server.ui_language = "en"
        self.addCleanup(setattr, self.server, "ui_language", "zh-Hans")
        self.assertEqual(self.server.reply_language_code(), "en", "no character agent")
        settings = {"reply_language": "auto"}
        self.server.character_agent = SimpleNamespace(settings=SimpleNamespace(snapshot=lambda: dict(settings)),
                                                      reply_language=ReplyLanguage(), close=lambda: None)
        self.addCleanup(setattr, self.server, "character_agent", None)
        self.server.character_agent.reply_language.observe("auto", "日本語で話して")
        self.assertEqual(self.server.reply_language_code(), "en")
        settings["reply_language"] = "ja"
        self.assertEqual(self.server.reply_language_code(), "ja")
        settings["reply_language"] = "harness"
        self.assertIsNone(self.server.reply_language_code())

    def test_character_reset_requires_identity_and_refuses_a_stale_card(self):
        self.server.character = "aster"
        state = self.server.state = SayTest.her_state(self, 12)
        state.on_event("dispatch_done")
        for body in (None, {}, {"character_id": ""}, {"character_id": 3}):
            self.assertEqual(self.request("DELETE", "/character/state", body)[0], 400)
        # The UI read aster, then a different character committed before its DELETE arrived.
        self.assertEqual(self.request("GET", "/character/state")[1]["character_id"], "aster")
        self.server.set_character("birch")
        state.on_event("dispatch_done")
        before = state.snapshot()
        status, reply = self.request("DELETE", "/character/state", {"character_id": "aster"})
        self.assertEqual((status, reply), (409, {"error": "character_changed", "character_id": "birch"}))
        self.assertEqual(state.snapshot(), before)
        self.server.set_character("aster")
        self.assertEqual(state.snapshot()["causes"][-1]["cause"], "dispatch_done")

    def test_delete_a_characters_state_by_id_leaves_the_others(self):
        self.server.character = "aster"
        state = self.server.state = SayTest.her_state(self, 12)
        state.on_event("dispatch_done"); state.flush()
        self.server.set_character("birch")
        state.on_event("dispatch_done"); state.flush()
        self.server.set_character("aster")
        causes = lambda cid: [c["cause"] for c in stored(state, cid)["causes"]]  # noqa: E731
        self.assertEqual(self.request("DELETE", "/characters/birch/state", token=EVENTS)[0], 401)
        self.assertEqual(self.request("DELETE", "/characters/birch/state"), (200, {"deleted": 1}))
        self.assertEqual((causes("birch"), causes("aster")), ([], ["dispatch_done"]))
        # Hers while she is current: she starts afresh, as DELETE /character/state does.
        self.assertEqual(self.request("DELETE", "/characters/aster/state"), (200, {"deleted": 1}))
        self.assertEqual((causes("aster"), state.snapshot()["causes"]), ([], []))

    def test_a_character_switch_drops_the_thought_asked_for_before_it(self):
        from character.thoughts import Thoughts
        from test_thoughts import FakeSemantic
        jobs, published = [], []
        self.server.character = "aster"
        self.server.thoughts = Thoughts(Gate(enabled=True), lambda event, data: published.append(data), FakeSemantic(),
                                        egress=EgressPolicy(), log=support.NO_LOG, spawn=jobs.append,
                                        presence=lambda: "present")
        self.server.thoughts.notice("started")
        self.assertTrue(self.server.set_character("birch"))
        jobs.pop()()  # the old character's thought
        self.assertEqual(published, [])
        self.server.thoughts.notice("started")
        status, opened = self.server.prepare_switch("aster")
        self.assertEqual(status, 200, opened)
        self.assertEqual(self.server.commit_switch(opened["switch_id"])[0], 200)
        jobs.pop()()
        self.assertEqual(published, [])

    def test_permission_request_with_decision_returns_allow(self):
        self.server.broker.window = 5.0
        result = {}
        hook = threading.Thread(target=lambda: result.update(
            zip(("status", "body"), self.hook("claude", "PermissionRequest", tool_name="Write",
                                              tool_input={"file_path": "/w/a.txt", "content": "x"}))))
        hook.start()
        card = self.wait_for_approval()
        self.assertEqual(card["display_session"], "claude:A")
        self.assertEqual(card["tool_summary"], "/w/a.txt")
        _, state = self.request("GET", "/state")
        self.assertEqual(state["focus"]["state"], "awaiting_approval")
        decision = {"decision": "allow", "generation": card["generation"]}
        self.assertEqual(self.request("POST", f"/approvals/{card['request_id']}/decision", decision),
                         (200, {"ok": True}))
        hook.join(5)
        self.assertEqual(result["status"], 200)
        self.assertEqual(result["body"], {"hookSpecificOutput": {
            "hookEventName": "PermissionRequest", "decision": {"behavior": "allow"}}})
        status, body = self.request("POST", f"/approvals/{card['request_id']}/decision", decision)
        self.assertEqual((status, body["error"]), (409, "already_decided"))
        status, body = self.request("POST", "/approvals/abcd/decision", decision)
        self.assertEqual(status, 404)

    def test_shutdown_refuses_new_work_retires_cards_and_keeps_reads(self):
        self.server.broker.window = 5.0
        closing, release, closed = threading.Event(), threading.Event(), []

        class Sessions:  # holds shutdown_cleanly in its sessions step
            sessions = {}

            def native_ids(self):
                return {}

            def reap(self):
                pass

            def close(self, timeout):
                closed.append(timeout)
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
        self.assertEqual(self.request("POST", "/sessions/own:ab/messages", {"text": "x"}), refused)
        self.assertEqual(self.request("POST", "/sessions/own:ab/interrupt"), refused)
        self.assertEqual(self.request("POST", "/say", {"text": "你好"}), refused)
        self.assertEqual(self.hook("claude", "PermissionRequest", tool_name="Bash", tool_input={}), refused)
        self.assertEqual(self.request("GET", "/state")[0], 200)
        self.assertEqual(self.request("GET", "/approvals"), (200, {"approvals": []}))
        release.set()
        stopper.join(5)
        self.assertFalse(stopper.is_alive())
        self.server.shutdown_cleanly()
        self.assertEqual(closed, [3.0])

    def test_shutdown_writes_her_state(self):
        tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=sys.platform == "win32")
        self.addCleanup(tmp.cleanup)
        path = Path(tmp.name) / "agentd.sqlite"
        db = open_store(path)
        self.addCleanup(db.close)
        state = self.server.state = CharacterState(db, lambda cid: None, clock=lambda: 1_800_000_000.0)
        state.use("aster")
        state.on_event("dispatch_done")  # the first change is written at once
        state.on_event("session_done")  # within 60 s of it: not yet
        reader = open_store(path)
        self.addCleanup(reader.close)
        valence = lambda: stored(state, "aster", reader)["valence"]  # noqa: E731
        self.assertAlmostEqual(valence(), 0.35)
        self.server.shutdown_cleanly()
        self.assertAlmostEqual(valence(), 0.45)

    def test_shutdown_closes_the_attention_store_so_its_open_spans_are_written(self):
        closed = []
        self.server.attention = SimpleNamespace(close=lambda: closed.append(True))
        self.server.shutdown_cleanly()
        self.assertEqual(closed, [True])

    def test_stale_card_cannot_approve_next_request(self):
        self.hook("claude", "PermissionRequest", tool_name="Bash")
        _, data = self.request("GET", "/approvals")
        self.assertEqual(data["approvals"], [])
        self.server.broker.window = 5.0
        result = {}
        hook = threading.Thread(target=lambda: result.update(
            zip(("status", "body"), self.hook("claude", "PermissionRequest", tool_name="Bash"))))
        hook.start()
        card = self.wait_for_approval()
        stale = {"decision": "allow", "generation": card["generation"] - 1}
        status, body = self.request("POST", f"/approvals/{card['request_id']}/decision", stale)
        self.assertEqual((status, body["error"]), (409, "generation_mismatch"))
        deny = {"decision": "deny", "generation": card["generation"]}
        self.assertEqual(self.request("POST", f"/approvals/{card['request_id']}/decision", deny)[0], 200)
        hook.join(5)
        self.assertEqual(result["body"]["hookSpecificOutput"]["decision"]["behavior"], "deny")

    def test_a_bad_decision_body_is_refused_and_the_card_stays_pending(self):
        hook, result, card = self.ask_in_background("rm -rf build/", None)
        url, deny = f"/approvals/{card['request_id']}/decision", {"decision": "deny", "generation": card["generation"]}
        self.assertEqual(self.request("POST", url, {**deny, "reason": "build/ is mine"}),
                         (400, {"error": "invalid_payload", "path": "reason"}))
        self.assertEqual(self.request("POST", url, {**deny, "message": 3}),
                         (400, {"error": "invalid_payload", "path": "message"}))
        self.assertEqual(self.decide(card, "deny")[0], 200)
        hook.join(5)

    def ask_in_background(self, command, suggestions):
        self.server.broker.window = 5.0
        result = {}
        hook = threading.Thread(target=lambda: result.update(zip(("status", "body"), self.hook(
            "claude", "PermissionRequest", tool_name="Bash", tool_input={"command": command},
            permission_suggestions=suggestions))))
        hook.start()
        return hook, result, self.wait_for_approval()

    def decide(self, card, decision):
        return self.request("POST", f"/approvals/{card['request_id']}/decision",
                            {"decision": decision, "generation": card["generation"]})

    def test_allow_for_the_session_returns_session_rules(self):
        rule = {"type": "addRules", "rules": [{"toolName": "Bash", "ruleContent": "npm test"}], "behavior": "allow",
                "destination": "localSettings"}
        hook, result, card = self.ask_in_background("npm test", [rule])
        self.assertEqual(card["options"], ["allow", "allow_session", "deny"])
        self.assertEqual(card["session_scope"], {"kind": "rule", "detail": "Bash(npm test)"})
        self.assertEqual(self.decide(card, "allow_session"), (200, {"ok": True}))
        hook.join(5)
        self.assertEqual(result["body"], {"hookSpecificOutput": {"hookEventName": "PermissionRequest", "decision": {
            "behavior": "allow", "updatedPermissions": [{**rule, "destination": "session"}]}}})

    def test_an_owned_claude_session_offers_no_session_allow_its_ask_rules_would_outrank(self):
        self.server.broker.window = 5.0
        own = SimpleNamespace(session_id="own:ab", mode="read_only")
        self.server.sessions = SimpleNamespace(sessions={}, native_ids=lambda: {"A": own}, reap=lambda: None,
                                               close=lambda timeout: None)
        for mode, tool, offered in (("read_only", "Bash", False), ("read_only", "Edit", False),
                                    ("read_only", "WebFetch", True), ("workspace_write", "Bash", True),
                                    ("workspace_write", "Edit", True)):
            with self.subTest(mode=mode, tool=tool):
                own.mode = mode
                rule = {"type": "addRules", "rules": [{"toolName": tool, "ruleContent": "x"}], "behavior": "allow",
                        "destination": "localSettings"}
                result = {}
                hook = threading.Thread(target=lambda: result.update(zip(("status", "body"), self.hook(
                    "claude", "PermissionRequest", tool_name=tool,
                    tool_input={"command": "npm test", "file_path": "notes.txt"},
                    permission_suggestions=[rule]))))
                hook.start()
                card = self.wait_for_approval()
                self.assertEqual(card["options"], ["allow", "allow_session", "deny"] if offered else ["allow", "deny"])
                self.assertEqual(self.decide(card, "allow")[0], 200)
                hook.join(5)
                self.assertEqual(result["body"]["hookSpecificOutput"]["decision"], {"behavior": "allow"})

    def test_an_owned_claude_session_asks_once_when_the_users_approval_hook_also_fires(self):
        # Its own --settings http hook and the user-level forwarder (which adds agentd_origin) both deliver the request.
        self.server.sessions = SimpleNamespace(sessions={}, native_ids=lambda: {"A": SimpleNamespace(session_id="own:ab", mode="workspace_write")},
                                               reap=lambda: None, close=lambda timeout: None)
        self.server.broker.window = 5.0
        result = {}
        hook = threading.Thread(target=lambda: result.update(zip(("status", "body"), self.hook(
            "claude", "PermissionRequest", tool_name="Bash", tool_input={"command": "npm test"}, agentd_origin={"terminal": "x"}))))
        hook.start()
        hook.join(1)
        self.assertEqual(self.request("GET", "/approvals"), (200, {"approvals": []}))
        hook.join(6)
        self.assertEqual(result, {"status": 200, "body": {}})

    def test_bypass_suggestion_offers_no_session_choice(self):
        bypass = {"type": "setMode", "mode": "bypassPermissions", "destination": "session"}
        hook, result, card = self.ask_in_background("npm test", [bypass])
        self.assertEqual((card["options"], card["session_scope"]), (["allow", "deny"], None))
        self.assertEqual(self.decide(card, "allow_session"), (400, {"ok": False, "error": "scope_unavailable"}))
        self.assertEqual(self.decide(card, "deny")[0], 200)
        hook.join(5)

    def test_danger_past_the_clipped_summary_is_still_judged(self):
        tail = "; rm -rf ~"
        command = "echo " + "a" * (2500 - len("echo ") - len(tail)) + tail
        hook, result, card = self.ask_in_background(command, [])
        self.assertNotIn(tail, card["tool_summary"])
        self.assertEqual((card["dangerous"], card["options"]), (True, ["allow", "deny"]))
        self.assertEqual(self.decide(card, "deny")[0], 200)
        hook.join(5)

    def test_post_tool_use_retires_card_answered_natively(self):
        self.server.broker.window = 4.0
        command = {"command": "echo hi"}
        result = {}
        start = time.monotonic()
        hook = threading.Thread(target=lambda: result.update(zip(("status", "body"), self.hook(
            "claude", "PermissionRequest", tool_name="Bash", tool_input=command, prompt_id="P"))))
        hook.start()
        self.wait_for_approval()
        self.assertTrue(self.log("PostToolUse", tool_name="Bash", tool_input=command,
                                 tool_use_id="t1", prompt_id="P", tool_response={}))
        hook.join(5)
        self.assertLess(time.monotonic() - start, 2.0)
        self.assertEqual(result, {"status": 200, "body": {}})
        self.assertEqual(self.request("GET", "/approvals")[1], {"approvals": []})
        _, state = self.request("GET", "/state")
        self.assertNotEqual(state["sessions"][0]["state"], "awaiting_approval")

    @unittest.skipIf(sys.platform == "win32", "Windows' select() limits how many sockets one call watches, not their numbers")
    def test_closed_hook_connection_abandons_card_past_fd_1024(self):
        # A long-running agentd can hold more than FD_SETSIZE (1024) descriptors; select() refuses those.
        import resource
        limit = resource.getrlimit(resource.RLIMIT_NOFILE)
        if limit[0] < 1200:  # a default macOS shell allows only 256
            resource.setrlimit(resource.RLIMIT_NOFILE, (min(1200, limit[1]), limit[1]))
            self.addCleanup(resource.setrlimit, resource.RLIMIT_NOFILE, limit)
        pad = [os.open(os.devnull, os.O_RDONLY) for _ in range(1100)]
        self.addCleanup(lambda: [os.close(fd) for fd in pad])
        self.test_closed_hook_connection_abandons_card()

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
        self.assertEqual(self.request("GET", "/state")[1]["sessions"][0]["state"], "awaiting_input")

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
        self.assertEqual((args.share_page_text, args.share_window_text, args.share_screenshots, args.share_typed_text),
                         (False, False, False, False))

    def test_breeze_uses_its_own_tunnel_and_credential(self):
        with contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
            parse_args(["--tts_breeze-ssh-host", "voice-host"])
        args = parse_args(["--voice-provider", "breeze_api", "--tts_breeze-url", "http://127.0.0.1:8090",
                           "--tts_breeze-ssh-host", "voice-host", "--tts_breeze-token-file", "breeze-slot",
                           "--tts_breeze-ensure-host", "voice-host", "--tts_breeze-ensure-script", "/srv/breeze.sh",
                           "--tts_openai-token-file", "other-slot"])
        self.assertEqual((args.voice_provider, args.tts_breeze_url, args.tts_breeze_ssh_host),
                         ("breeze_api", "http://127.0.0.1:8090", "voice-host"))
        self.assertEqual((args.tts_breeze_token_file, args.tts_openai_token_file), ("breeze-slot", "other-slot"))

    def test_the_component_index_is_https_or_http_to_this_machine(self):
        self.assertEqual(parse_args(["--component-index", "https://cdn.example/index.json"]).component_index,
                         "https://cdn.example/index.json")
        self.assertEqual(parse_args(["--component-index", "http://127.0.0.1:8000/index.json"]).component_index,
                         "http://127.0.0.1:8000/index.json")
        for url in ("http://example.com/index.json", "ftp://host/index.json", "https://u:p@host/index.json"):
            with self.subTest(url=url), contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
                parse_args(["--component-index", url])


class FeedServerCase(unittest.TestCase):
    def setUp(self):
        support.enable_plugins(self)
        self.tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=sys.platform == "win32")
        self.server = AgentdServer(("127.0.0.1", 0), HOOK, UI)
        self.server.character = "aster"  # these fixtures start as aster and switch to birch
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
    def announce_dispatch(self, kind):
        self.server.announce({"ts": 1.0, "level": "P1", "kind": kind, "headline": "h",
                              "project": "-Users-me-repo", "session_id": "S1", "detail": None})

    def test_feed_resumes_after_last_event_id(self):
        conn, response = self.open_feed()
        self.announce_dispatch("dispatch_failed")
        first = self.next_event(response)
        conn.close()
        self.announce_dispatch("dispatch_done")
        conn, response = self.open_feed({"Last-Event-ID": first["id"]})
        second = self.next_event(response)
        conn.close()
        self.assertEqual(json.loads(second["data"])["kind"], "dispatch_done")
        epoch, _, seq = first["id"].rpartition("-")
        self.assertEqual(second["id"], f"{epoch}-{int(seq) + 1}")

    def test_a_feed_reset_ends_the_streams_open_on_its_old_epoch(self):
        feed = self.server.feed
        conn, response = self.open_feed()
        feed.publish("announce", {"kind": "before"}); self.next_event(response)
        feed.reset(); feed.publish("announce", {"kind": "after"})
        rest = response.fp.read().decode()
        conn.close()
        self.assertNotIn('"after"', rest)

    def test_reconnect_past_the_buffer_gets_a_gap_then_every_held_item(self):
        feed = self.server.feed
        conn, response = self.open_feed()
        for i in range(3):
            feed.publish("announce", {"kind": f"early{i}"})
        first = self.next_event(response)
        conn.close()
        for i in range(300):
            feed.publish("announce", {"kind": f"late{i}"})
        conn, response = self.open_feed({"Last-Event-ID": first["id"]})
        gap = self.next_event(response)
        self.assertEqual(gap["event"], "gap")
        held = [self.next_event(response) for _ in range(256)]
        conn.close()
        cursor, latest = int(first["id"].rpartition("-")[2]), feed.seq
        self.assertEqual(json.loads(gap["data"]),
                         {"reason": "cursor_expired", "from": cursor + 1, "to": latest - 256,
                          "stream_epoch": feed.stream_epoch, "oldest_seq": latest - 255, "latest_seq": latest})
        self.assertEqual([i["id"] for i in held], [f"{feed.stream_epoch}-{s}" for s in range(latest - 255, latest + 1)])

    def test_cursor_of_another_process_resets_without_replay(self):
        feed = self.server.feed
        for i in range(3):
            feed.publish("announce", {"kind": f"early{i}"})
        base = feed.seq
        conn, response = self.open_feed({"Last-Event-ID": "0badc0de-1"})
        self.assertEqual(response.status, 200)
        feed.publish("announce", {"kind": "live"})
        reset, live = self.next_event(response), self.next_event(response)
        conn.close()
        self.assertEqual((reset["event"], json.loads(reset["data"])),
                         ("reset", {"reason": "other_process", "stream_epoch": feed.stream_epoch,
                                    "oldest_seq": 1, "latest_seq": base}))
        self.assertEqual(json.loads(live["data"])["kind"], "live")
        conn = http.client.HTTPConnection("127.0.0.1", self.server.server_port, timeout=5)
        conn.request("GET", "/feed?after=nope", headers={"Authorization": f"Bearer {UI}"})
        response = conn.getresponse()
        body = json.loads(response.read())
        conn.close()
        self.assertEqual((response.status, body), (400, {"error": "invalid_cursor"}))


class FakeMouth:
    def __init__(self, chunks, delay=0.0, error=None):
        self.chunks, self.delay, self.error, self.calls = chunks, delay, error, []
        self.refreshed, self.binding = 0, None
        self.history = []

    def refresh_system(self, binding=None, *, service_available=True):
        self.refreshed, self.binding = self.refreshed + 1, binding

    def pick_facts(self, *_args, **_kwargs):
        return {"trusted": [], "low_trust": []}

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
    final_item_id = None

    def __init__(self, mouth, material):
        self.__dict__.update(_mouth=mouth, _material=material)

    def __getattr__(self, name):
        return getattr(self._mouth, name)

    def __setattr__(self, name, value):
        setattr(self._mouth, name, value)

    def stream(self, text, _context):
        self._mouth.turn = None  # as each PreparedReply: a stream that adds no turn to the window names none
        return self._mouth.stream(text, self._material)


class KernelLines:
    """A ready character agent whose turns stream the server's mouth double (MouthReply)."""
    jobs = on_configured = observations = observation_briefs = _embodied = None  # no prewarm here, the observation plug-in off

    def __init__(self, server):
        self.server = server
        self._lock, self.runtime, self._runtime_config = threading.RLock(), None, None  # a conversation switch closes these
        self._side_runtimes = {}  # line_id -> (cancel, runtime) of the side lines a stop waits for
        self.settings = SimpleNamespace(snapshot=lambda: {"reply_language": "zh-Hans"})
        self.reply_language = ReplyLanguage()
        self.semantic = SimpleNamespace(reply=lambda: self.reply_language.current(self.settings.snapshot()["reply_language"]))
        # each turn the user starts is heard
        self.memory_pipeline = SimpleNamespace(heard=lambda text, line_id: None)
        self.interactions = SimpleNamespace(list=lambda: [])
        from tool_gateway.desktop import DesktopLeases
        self.tools = SimpleNamespace(desktop=DesktopLeases(lambda: None, lambda: None, lambda *args: None))

    def character_switched(self):
        pass  # no spare runtime

    def refresh_presentation(self):
        pass

    def public(self, discover=False, *, wait=True):
        ready = {"ready": True, "error": None, "backend": "pi"}
        return {**ready, "routes": {"chat": ready, "background": ready}}

    def busy(self):
        return False

    def prepare(self, line_id, text, cancel, generation, source, trace, wait=None, refused=None, **options):
        """The line's material, else its context as the controller's own context(...) gives it; the kinds that
        context used are recorded as the controller records them."""
        used = []
        context = self.server.context(text, wait, refused, used)
        material = self.server._line_material.pop(cancel, None)
        self.server._line_context[cancel] = (line_id, {kind for kind, _ in used})
        return MouthReply(self.server.mouth, material or context)

    def delivered(self, history, line_id):
        pass

    def cancel(self, reason="turn_cancelled", *args, **kwargs):
        if reason == "turn_cancelled":
            abort = getattr(self.server.mouth, "cancel_active", None)
            if abort is not None:
                abort()

    def forget(self):
        pass

    def data_counts(self):
        return {}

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


def picked_facts(memory, query, derived=False, character_id=None):
    """The facts a character agent reply carries for query, split as its runtime splits the memory it read: the turn's
    profile and related facts, and with derived the unconfirmed facts a search for query finds."""
    from character_agent.services.knowledge import KnowledgeService
    from character_agent.turn_context import PROFILE_CHARS, PROFILE_LIMIT, RELATED_FACTS, RELATED_FACTS_CHARS
    from personal.memory import TRUSTED
    knowledge = KnowledgeService(memory=memory, permitted=lambda source, row: True, character_id=character_id)
    profile = knowledge.call("personal_profile", {"limit": PROFILE_LIMIT, "max_chars": PROFILE_CHARS})["items"]
    read = profile + knowledge.related_facts(query, {item["id"] for item in profile}, limit=RELATED_FACTS,
                                             max_chars=RELATED_FACTS_CHARS)
    if derived and query.strip():
        read += [item for item in knowledge.call("knowledge_search", {"query": query, "sources": ["memory"]})["items"]
                 if item["authority"] not in TRUSTED and "quiet" not in item["details"]]
    ids = {item["id"] for item in read}
    facts = [fact for fact in memory.visible(character_id) if fact["fact_id"] in ids]
    return {"trusted": [f for f in facts if f["source"] in TRUSTED], "low_trust": [f for f in facts if f["source"] not in TRUSTED]}


class ScriptedMouth(Mouth):
    """A Mouth (persona, lore, window) whose stream plays a Script; a finished stream adds its turn to the window.
    memory: a memory.Memory whose facts the line picks (picked_facts), as the character agent's reply carries them."""
    model = "scripted-model"

    def __init__(self, script, memory=None, character=None, **options):
        super().__init__(**{**support.dev_character(character), **options})
        self.script, self.dispatch_allowed, self.usage = script, lambda: True, None
        self.pick_facts = lambda query, derived=False, character_id=None: \
            picked_facts(memory, query, derived, character_id) if memory is not None else {"trusted": [], "low_trust": []}

    def stream(self, text, context):
        self.script.calls.append((text, context, json.loads(json.dumps(self.history))))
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
        self.turn = [{"role": "user", "content": text}, {"role": "assistant", "content": "".join(reply)}]
        self.history.append(self.turn)
        del self.history[:-self.max_turns]


class FakeRelay:
    """Records what the server asks: ("speak", turn_id, text) per clause sent to TTS, ("cancel", reason, immediate)."""
    language, epoch = "zh", "1"
    engine = SimpleNamespace(provider="gsv_remote", wire_provider="remote-ws")  # names the voice; never asked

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

    def test_a_voice_replaced_while_a_line_speaks_ends_its_utterance_and_keeps_the_line(self):
        class Ending(FakeRelay):
            def end_utterance(self, utterance_id):
                self.calls.append(("end", self.turns[utterance_id]))
        old, new = Ending(), Ending()
        server, rows = self.server, []
        server.speech = old
        server.history = support.history_double(rows)

        class Swapping(FakeMouth):
            def stream(self, text, context):
                yield "你来了，今天的构建已经全部跑完了。"
                server.speech = new  # the interface voice saved meanwhile
                yield "管理员，测试也都过了。"
        server.mouth = Swapping([])
        line_id = self.start_line("你好")["line_id"]
        self.assertTrue(support.wait_for(lambda: not server._live_lines and rows, timeout=support.HANG))
        self.assertEqual([(row["turn_id"], row["state"]) for row in rows], [(line_id, "completed")])
        self.assertEqual(old.calls[-2:], [("speak", line_id, "你来了，今天的构建已经全部跑完了。"), ("end", line_id)])
        self.assertEqual(new.calls, [])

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

    def lines_until_final(self, response):
        events = []
        while not events or not events[-1]["final"]:
            event = self.next_event(response)
            if event["event"] == "line":
                events.append(json.loads(event["data"]))
        return events

    def test_say_streams_a_line_with_its_intent(self):
        conn, response = self.open_feed()
        status, body = self.say("你好")
        self.assertEqual(status, 202)
        events = self.lines_until_final(response)
        conn.close()
        self.assertEqual({e["line_id"] for e in events}, {body["line_id"]})
        self.assertEqual("".join(e["text_delta"] for e in events), "你来了，管理员。")
        self.assertEqual([i for e in events for i in e["intents"]], ["greet"])
        self.assertEqual(set(events[0]), {"seq", "line_id", "text_delta", "intents", "points", "final",
                                          "speak", "cancelled", "error", "generation", "reason", "remembered",
                                          "run_id", "lane", "conversation_id", "utterance_id"})
        self.assertEqual({e["reason"] for e in events}, {None})  # only proactive lines carry a reason
        self.assertEqual((events[-1]["cancelled"], events[-1]["error"]), (False, None))
        text, context = self.server.mouth.calls[0]
        self.assertEqual(text, "你好")
        self.assertIn("Sessions: ", context)

    def test_context_counts_sessions_and_cards_without_their_content_while_sessions_are_not_shared(self):
        from test_registry import claude  # noqa: E402
        self.server.registry.ingest(claude("SessionStart", time.time(), session="secretsession", cwd="/x/secretproj"))
        self.server.broker.open("claude", "secretsession", tool_name="Bash", tool_summary="cat ~/.ssh/id_rsa")
        ended = self.server.broker.open("claude", "secretsession", tool_name="Read", tool_summary="cat ~/.ssh/id_ed25519")
        self.server.broker.decide(ended.request_id, ended.generation, "allow")
        context = self.server.context("hi")
        for secret in ("secretproj", "secretsession", "id_rsa", "id_ed25519", "Bash"):
            self.assertNotIn(secret, context)
        self.assertIn("Sessions: 1", context)
        self.assertIn("Pending approvals: 1", context)
        # Without an attention store (awareness off) no blacklist clears a session to be named.
        self.server.attention = AttentionStore(Path(self.tmp.name) / "attention.sqlite",
                                               Blacklist(support.deny_blacklist(Path(self.tmp.name) / "blacklist.json")))
        self.addCleanup(self.server.attention.close)
        self.server.share_agent_sessions = True
        self.server.sync_privacy()
        context = self.server.context("hi")
        self.assertIn("secretproj", context)
        self.assertIn("id_rsa", context)

    def her_state(self, hour, walks=0):
        """A CharacterState at a local hour today, after `walks` finished short walks."""
        tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=sys.platform == "win32")
        self.addCleanup(tmp.cleanup)
        db = open_store(Path(tmp.name) / "agentd.sqlite")
        self.addCleanup(db.close)
        now = time.mktime(datetime.datetime.now().replace(hour=hour, minute=0, second=0, microsecond=0).timetuple())
        state = CharacterState(db, lambda cid: None, clock=lambda: now)
        state.use("aster")
        for i in range(walks):
            state.on_event("behavior_sent", behavior_id=f"w{i}", type="short_walk", priority=1)
            state.on_event("behavior_ended", behavior_id=f"w{i}", type="short_walk", outcome="done")
        return state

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

    def test_dispatch_result_is_announced_and_spoken(self):
        conn, response = self.open_feed()
        self.server.announce({"ts": 1.0, "level": "P0", "kind": "dispatch_done", "headline": "codex 的任务完成了",
                              "project": "/repo", "session_id": None, "detail": "用 make test。"})
        data = json.loads(self.next_event(response)["data"])
        conn.close()
        self.assertEqual((data["kind"], data["detail"], data["speak"]), ("dispatch_done", "用 make test。", True))

    def announce(self, level="P0", headline="codex 的任务完成了"):
        self.server.announce({"ts": 1.0, "level": level, "kind": "dispatch_done", "headline": headline,
                              "project": "/repo", "session_id": None, "detail": None})
        return [i["data"] for i in self.server.feed.since(0) if i["event"] == "announce"][-1]

    def test_announce_while_speaking_only_p0_supersedes(self):
        self.server.gate.enabled = True
        self.server.speech.playing = True
        self.assertTrue(self.announce("P1")["speak"])
        self.assertEqual(self.server.speech.calls, [])  # admitted, but the running speech is not cut
        data = self.announce("P0")
        self.assertEqual(self.server.speech.calls, [("speak", f"announce-{data['seq']}", "codex 的任务完成了")])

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
            return [row[0] for row in db.execute("SELECT key FROM idempotency_receipts ORDER BY rowid")]

    def test_a_finished_receipt_outlives_a_restart(self):
        first_server = self.start()
        body = {"text": "你好", "source": "text"}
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
        self.assertEqual(self.keyed(again, {**body, "text": "别的"}, "k-say"), (409, {"error": "idempotency_conflict"}))

    def dump(self):
        with contextlib.closing(sqlite3.connect(self.db)) as db:
            return json.dumps(db.execute("SELECT * FROM idempotency_receipts").fetchall(), ensure_ascii=False)

    def test_the_store_keeps_no_request_text(self):
        server = self.start()
        body = {"text": "我的银行卡密码是多少来着", "source": "text"}
        self.assertEqual(self.keyed(server, body, "k-secret")[0], 202)
        self.assertEqual(self.rows(), ["k-secret"])
        self.assertNotIn("银行卡", self.dump())
        self.assertEqual(self.keyed(self.start(), {**body, "text": "别的"}, "k-secret"), (409, {"error": "idempotency_conflict"}))

    def test_a_no_memory_request_keeps_its_receipt_in_memory_only(self):
        server = self.start()
        body = {"text": "这句别记", "source": "text", "no_memory": True}
        first = self.keyed(server, body, "k-private")
        self.assertEqual(first[0], 202)
        self.assertEqual(self.keyed(server, body, "k-private"), first)
        self.assertEqual(self.rows(), [])


class FakeProcess:
    """An own-session backend that only records; its turn ends when the test calls turn_ended."""

    def __init__(self, manager, session):
        self.sent, self.interrupted = [], 0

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
        self.thread = support.serve_in_thread(self.server)
        self.server.speech = FakeRelay()
        self.server.speech.playing = True
        self.now = [1000.0]
        self.server.clock = lambda: self.now[0]

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(2)

    def announce(self, kind, session_id, headline, level="P1"):
        self.server.announce({"ts": 1.0, "level": level, "kind": kind, "headline": headline, "project": "/repo",
                              "session_id": session_id, "detail": None})
        return [i["data"] for i in self.server.feed.since(0) if i["event"] == "announce"][-1]

    def spoken(self):
        return [(turn_id, text) for what, turn_id, text in self.server.speech.calls if what == "speak"]

    def test_reset_clears_the_slots(self):
        self.server.speech.lines = Feed()
        self.announce("gate_fail", "A", "A 门禁失败")
        self.assertEqual(self.server.reset()[0], 200)
        self.server.speech.playing = False
        for _ in range(3):
            self.server._announce_due()
        self.assertEqual(self.spoken(), [])

    def visibility(self, visible):
        return self.request("PUT", "/avatar/visibility", {"visible": visible, "reason": "user"})[0]

    def test_announcements_are_cards_only_while_hidden(self):
        self.server.speech.playing = False
        self.assertEqual(self.visibility(False), 200)
        cards = [self.announce("session_failed", "A", "A 失败了", level="P0"), self.announce("gate_fail", "B", "B 门禁失败")]
        # Hidden is the offstage stage: only P0 passes the gate.
        self.assertEqual([(card["speak"], card["gate"]) for card in cards], [(True, None), (False, "offstage")])
        self.assertEqual(self.spoken(), [])
        self.assertEqual(self.visibility(True), 200)
        for _ in range(3):
            self.server._announce_due()
        self.assertEqual(self.spoken(), [])

    def test_a_slotted_p0_is_dropped_once_the_screen_locks(self):
        self.server.speech.playing = False
        self.server.switch = object()  # a character switch is open: every announcement waits in its slot
        self.announce("dispatch_done", "A", "A 完成了", level="P0")
        self.server.user_now.coarse({"ts": self.now[0], "idle_s": 0, "edge": "lock"})
        self.server.switch = None
        for _ in range(3):
            self.server._announce_due()
        self.assertEqual(self.spoken(), [])

    def test_a_slot_is_dropped_when_the_gate_closes_before_it_is_voiced(self):
        a = self.announce("gate_fail", "A", "A 门禁失败")
        self.announce("ci_fail", "B", "B CI失败")
        self.server.speech.playing = False
        self.server._announce_due()
        self.assertEqual(self.spoken(), [(f"announce-{a['seq']}", "A 门禁失败")])
        self.assertEqual(self.request("PUT", "/observation/meeting", {"on": True})[0], 200)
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
        self.server.events_token = EVENTS
        self.server.character_agent = KernelLines(self.server)

    def visibility(self, visible, reason="user", token=UI):
        return self.request("PUT", "/avatar/visibility", {"visible": visible, "reason": reason}, token)

    def test_a_line_the_user_started_is_voiced_while_hidden(self):
        self.assertEqual(self.visibility(False)[0], 200)
        for source in ("text", "voice"):
            with self.subTest(source=source):
                conn, response = self.open_feed()
                status, body = self.request("POST", "/say", {"text": "你好", "source": source})
                self.assertEqual(status, 202)
                events = self.lines_until_final(response)
                conn.close()
                self.assertEqual({e["speak"] for e in events}, {True})
                self.assertTrue(support.wait_for(
                    lambda: ("speak", body["line_id"], "你来了，管理员。") in self.server.speech.calls, timeout=2.0))

    def test_hiding_stops_the_speech_of_a_proactive_line_only(self):
        relay = self.server.speech
        relay.cancel = lambda reason="client_cancel", immediate=False: relay.calls.append(
            ("cancel", reason, immediate)) or "s-cut"
        cuts = lambda: [i for i in self.server.registry.intents_since(0)  # noqa: E731
                        if i.get("event") == "speech_cancelled"]

        def hiding_mouth(text, context):
            yield "好久没动了。下"
            self.assertEqual(self.visibility(False)[0], 200)  # while the line is still generated
            yield "次再说。"
        self.server.mouth = SimpleNamespace(stream=hiding_mouth, history=[],
                                            pick_facts=lambda *_a, **_k: {"trusted": [], "low_trust": []})
        self.assertTrue(self.server.claim_line("p-1", "（主动搭话）"))
        self.assertTrue(support.wait_for(lambda: not self.server._live_lines, timeout=support.HANG))
        self.assertEqual(relay.calls, [("speak", "p-1", "好久没动了。"), ("cancel", "client_cancel", True)])
        [cut] = cuts()
        self.assertEqual((cut["speech_id"], cut["reason"]), ("s-cut", "client_cancel"))
        lines = [i["data"] for i in self.server.feed.since(0) if i["event"] == "line"]
        self.assertEqual([(line["text_delta"], line["speak"]) for line in lines],
                         [("好久没动了。下", True), ("次再说。", False), ("", False)])
        self.assertFalse(lines[-1]["cancelled"])
        # A user's line: hiding while it is generated or after it was voiced cuts nothing.
        self.assertEqual(self.visibility(True)[0], 200)
        del relay.calls[:]
        conn, response = self.open_feed()
        line_id = self.start_line("你好")["line_id"]
        events = self.lines_until_final(response)
        conn.close()
        self.assertEqual({e["speak"] for e in events}, {True})
        self.assertEqual((self.visibility(True)[0], self.visibility(False)[0]), (200, 200))
        self.assertEqual(relay.calls, [("cancel", "superseded", False), ("speak", line_id, "好久没动了。"),
                                       ("speak", line_id, "下次再说。")])
        self.assertEqual(len(cuts()), 1)


class RitualTapTest(FeedServerCase):
    """A tap on the character says the highest pending ritual, outside the proactive gate."""
    request = SayTest.request

    def setUp(self):
        super().setUp()
        from personal.rituals import Rituals
        self.server.mouth = FakeMouth(["[intent:greet]早", "上好，管理员。"])
        self.server.speech = FakeRelay()
        self.server.gate = Gate(enabled=True)
        self.server.character_agent = KernelLines(self.server)
        self.rows = []
        self.server.history = SimpleNamespace(record=lambda **row: self.rows.append(row), conversations=SimpleNamespace(active=None))
        self.db = open_store(Path(self.tmp.name) / "agentd.sqlite")
        self.addCleanup(self.db.close)
        self.now = time.mktime(datetime.datetime.now().replace(hour=8, minute=0, second=0, microsecond=0).timetuple())
        self.server.rituals = Rituals(self.db, clock=lambda: self.now, summary=lambda day: None, memory=Memory(self.db),
                                      character=lambda: self.server.character, on_change=self.server.ritual_check,
                                      greeted=lambda day: False)

    def tap(self, token=UI, **extra):
        return self.request("POST", "/interaction/tap", {"at": "2026-10-22T08:00:00+08:00", **extra}, token)

    def test_a_failing_ritual_log_does_not_leave_the_line_live(self):
        def broken(line_id, state):
            raise sqlite3.OperationalError("database is locked")
        self.server.rituals.settled = broken
        self.server.egress = SimpleNamespace(authored=lambda part, text: text, redactions={})
        status, _ = self.tap()
        self.assertEqual(status, 202)
        self.assertTrue(support.wait_for(lambda: not self.server._live_lines and self.rows, timeout=support.HANG))


class ClauseIntentTest(FeedServerCase):
    """Each [intent:x] goes to /events as clause_intent on the clause it stood in, one per clause."""
    say, request, lines_until_final = SayTest.say, SayTest.request, SayTest.lines_until_final

    def setUp(self):
        super().setUp()
        self.server.speech = FakeRelay()

    def line(self, chunks, delay=0.0):
        """Say something to a mouth answering `chunks`; the line_id and the clause_intents once the line is over."""
        self.server.mouth = FakeMouth(chunks, delay)
        conn, response = self.open_feed()
        line_id = self.start_line("你好")["line_id"]
        self.lines_until_final(response)
        conn.close()
        return line_id, self.clause_intents()

    def clause_intents(self):
        return [i for i in self.server.registry.intents_since(0) if i.get("event") == "clause_intent"]

    def expected(self, line_id, *clauses):
        relay, generation = self.server.speech, self.server.turn_generation
        return [{"seq": seq, "event": "clause_intent", "line_id": line_id, "utterance_id": "u1",
                 "clause_id": f"u1.c{index}", "spoken_text_revision": 1, "intent": intent, "emotion": None,
                 "turn_generation": generation, "trace_id": relay.traces["u1"]} for seq, index, intent in clauses]

    def test_code_is_shown_not_voiced_and_each_marker_keeps_its_clause(self):
        chunks = ["[intent:greet]好的，管理员。``", "`code`", "``\n[intent:explain]这样就行。"]
        self.server.mouth = FakeMouth(chunks)
        conn, response = self.open_feed()
        line_id = self.start_line("你好")["line_id"]
        lines = self.lines_until_final(response)
        conn.close()
        self.assertEqual("".join(line["text_delta"] for line in lines), "好的，管理员。```code```\n这样就行。")
        self.assertEqual([c[2] for c in self.server.speech.calls if c[0] == "speak"], ["好的，管理员。", "\n这样就行。"])
        events = self.clause_intents()
        self.assertEqual(events, self.expected(line_id, (events[0]["seq"], 0, "greet"), (events[-1]["seq"], 1, "explain")))


class CharacterStateServerTest(unittest.TestCase):
    def setUp(self):
        with unittest.mock.patch("daemon.agentd_server.ThreadingHTTPServer.__init__"):
            self.server = AgentdServer(("127.0.0.1", 0), HOOK, UI)
        self.server.character = "aster"  # these fixtures start as aster and switch to birch
        self.addCleanup(self.server._ticker.join, 2)
        self.addCleanup(self.server._stopped.set)

    def test_feedback_retry_is_idempotent_for_character_state_and_judge(self):
        self.server.state = SayTest.her_state(self, 12)
        self.server.proactive = unittest.mock.Mock()
        self.server._proactive_lines.append("line")
        self.assertTrue(self.server.feedback("line", "useful"))
        before = self.server.state.snapshot()
        self.assertTrue(self.server.feedback("line", "useful"))
        self.assertTrue(self.server.feedback("line", "dont_disturb"))
        self.server.proactive.feedback.assert_called_once_with("line", "useful", "line")
        self.assertEqual(self.server.state.snapshot(), before)

    def test_reset_holds_the_switch_lock_through_the_reply(self):
        state = self.server.state = SayTest.her_state(self, 12)
        entered, release, switched = threading.Event(), threading.Event(), threading.Event()
        replies, errors = [], []
        clear = state.clear

        def held_clear(*args):
            entered.set()
            if not release.wait(3):
                raise AssertionError("reset was not released")
            return clear(*args)

        def reset():
            try:
                replies.append(self.server.reset_character_state("aster"))
            except Exception as error:
                errors.append(error)

        def switch():
            try:
                self.server.set_character("birch")
            except Exception as error:
                errors.append(error)
            finally:
                switched.set()

        with unittest.mock.patch.object(state, "clear", held_clear):
            resetter = threading.Thread(target=reset)
            resetter.start()
            self.assertTrue(entered.wait(2))
            switcher = threading.Thread(target=switch)
            switcher.start()
            try:
                self.assertFalse(switched.wait(0.1))
            finally:
                release.set()
                resetter.join(3)
                switcher.join(3)
        self.assertFalse(resetter.is_alive() or switcher.is_alive())
        self.assertEqual(errors, [])
        self.assertEqual((replies[0][0], replies[0][1]["character_id"]), (200, "aster"))
        self.assertEqual(self.server.character_state()["character_id"], "birch")

    def test_reset_waits_for_an_event_writer_and_keeps_its_reference_fresh(self):
        state = self.server.state = SayTest.her_state(self, 12)
        state.use("birch")
        state.on_event("session_done")
        state.flush()
        other = stored(state, "birch")
        state.use("aster")
        writing, release, reset_done = threading.Event(), threading.Event(), threading.Event()
        errors = []
        write = state._write

        def held_write():
            writing.set()
            if not release.wait(5):
                raise AssertionError("writer was not released")
            write()

        def event():
            try:
                state.on_event("dispatch_done")
            except Exception as error:
                errors.append(error)

        def reset():
            try:
                self.server.clear_state()
            except Exception as error:
                errors.append(error)
            finally:
                reset_done.set()

        with unittest.mock.patch.object(state, "_write", held_write):
            writer = threading.Thread(target=event)
            writer.start()
            try:
                self.assertTrue(writing.wait(2))
                resetter = threading.Thread(target=reset)
                resetter.start()
                reset_done.wait(0.2)
            finally:
                release.set()
                writer.join(2)
            resetter.join(2)
        self.assertFalse(writer.is_alive())
        self.assertFalse(resetter.is_alive())
        self.assertEqual(errors, [])
        state.advance(state.clock() + 60)
        state.flush()
        kept = stored(state, "aster")
        self.assertEqual((kept["valence"], kept["causes"]), (0.2, []))
        self.assertEqual(stored(state, "birch"), other)
        self.assertEqual(self.server.character_state()["causes"], [])


class CharacterTest(FeedServerCase):
    """POST /character swaps card, lore and voice; sessions, attention and history stay."""
    say, request, lines_until_final = SayTest.say, SayTest.request, SayTest.lines_until_final

    def setUp(self):
        super().setUp()
        self.server.mouth = FakeMouth(["[intent:greet]嗯。"])
        self.server.mouth.history = [["u", "live", "a"]]
        self.server.speech = FakeRelay()
        self.server.speech.character, self.server.speech.language = "voice_a", "zh"
        self.server.events_token = EVENTS
        self.built = []

        def factory(cid):
            self.built.append(cid)
            return FakeMouth(["[intent:greet]哼。"])
        self.server.mouth_factory = factory

    def test_switch_ends_the_running_line_and_speech(self):
        self.server.mouth = FakeMouth(["[intent:explain]一"] + ["二"] * 50, delay=0.05)
        self.server.mouth.history = []
        conn, response = self.open_feed()
        self.start_line("说点什么")
        time.sleep(0.1)
        self.assertEqual(self.request("POST", "/character", {"id": "birch"})[0], 200)
        events = self.lines_until_final(response)
        conn.close()
        self.assertTrue(events[-1]["cancelled"])
        self.assertEqual(self.server.speech.calls, [("cancel", "superseded", False), ("cancel", "superseded", True)])

    def test_events_token_cannot_switch(self):
        self.assertEqual(self.request("POST", "/character", {"id": "birch"}, token=EVENTS)[0], 401)
        self.assertEqual(self.built, [])


class CharacterSwitchTest(FeedServerCase):
    """Prepare cuts the turn and holds new input, commit swaps persona and voice, abort or the lease leave O."""
    say, request, lines_until_final = SayTest.say, SayTest.request, SayTest.lines_until_final
    QUIET = {"fullscreen": False, "user_speaking": False, "speaking": False, "voicing": False, "line_id": None, "typing": False,
             "session": None, "state": "idle", "needs_user": False, "related": [], "window_id": None}

    def setUp(self):
        super().setUp()
        self.server.mouth = FakeMouth(["[intent:greet]嗯。"])
        self.server.mouth.history = [["u", "live", "a"]]
        self.server.speech = FakeRelay()
        self.server.speech.character, self.server.speech.language = "voice_a", "zh"
        self.built = []

        def factory(cid):
            self.built.append(cid)
            return FakeMouth(["[intent:greet]哼。"])
        self.server.mouth_factory = factory
        self.now = [1760900000.0]
        self.server.clock = lambda: self.now[0]

    def prepare(self, body=None):
        return self.request("POST", "/character/prepare", {"id": "birch"} if body is None else body)

    def commit(self, switch_id):
        return self.request("POST", "/character/commit", {"switch_id": switch_id})

    def abort(self, switch_id):
        return self.request("POST", "/character/abort", {"switch_id": switch_id})

    def state(self):
        return self.request("GET", "/state")[1]

    def events(self, kind):
        return [i for i in self.server.registry.intents_since(0) if i.get("event") == kind]

    def test_prepare_cuts_the_turn_and_holds_new_input(self):
        self.server.spatial.observe = lambda: dict(self.QUIET)
        self.server.spatial.poll()  # a random tick: one behavior runs
        [running] = self.server.spatial.running()
        self.server.mouth = FakeMouth(["[intent:explain]一"] + ["二"] * 50, delay=0.05)
        self.server.mouth.history = []
        conn, response = self.open_feed()
        self.assertEqual(self.say("说点什么")[0], 202)
        time.sleep(0.1)
        before = self.server.turn_generation
        status, body = self.prepare()
        self.assertEqual(status, 200, body)
        self.assertRegex(body["switch_id"], r"^k2-[0-9a-f]{12}$")
        self.assertEqual(body["turn_generation"], before + 1)
        events = self.lines_until_final(response)
        conn.close()
        self.assertTrue(events[-1]["cancelled"])
        self.assertEqual(self.server.speech.calls[-1], ("cancel", "superseded", True))
        cut = self.events("speech_cancelled")[-1]
        self.assertEqual((cut["reason"], cut["turn_generation"]), ("superseded", body["turn_generation"]))
        [cancel] = self.events("behavior_cancel")
        self.assertEqual((cancel["behavior_id"], cancel["reason"], cancel["turn_generation"]),
                         (running["behavior_id"], "character_switch", body["turn_generation"]))
        self.assertEqual(c1.check_message(cancel), [])
        self.assertEqual(self.server.spatial.running(), [])
        state = self.state()
        self.assertEqual({k: state["switching"][k] for k in ("switch_id", "to")},
                         {"switch_id": body["switch_id"], "to": "birch"})
        expires = datetime.datetime.fromisoformat(state["switching"]["expires_at"]).timestamp()
        self.assertAlmostEqual(expires, self.now[0] + 25, places=2)
        self.assertEqual((state["character"], state["character_generation"]), ("aster", 0))
        self.assertEqual(self.built, ["birch"])  # built now, used by commit
        self.assertEqual(self.server.speech.character, "voice_a")
        switching = (409, {"error": "switching"})
        self.assertEqual(self.say("打开 Safari"), switching)
        self.assertEqual(self.request("POST", "/say", {"text": "你好", "source": "voice"}), switching)
        self.assertEqual(self.request("POST", "/character", {"id": "birch"}), switching)
        self.assertEqual(self.request("POST", "/turn/cancel", {"reason": "client_cancel"})[0], 202)
        self.assertEqual(self.state()["switching"]["switch_id"], body["switch_id"])

    def test_commit_swaps_persona_and_voice_once(self):
        old = self.server.mouth
        switch_id = self.prepare()[1]["switch_id"]
        done = (200, {"id": "birch", "character_generation": 1})
        self.assertEqual(self.commit(switch_id), done)
        state = self.state()
        self.assertEqual((state["character"], state["character_generation"], state["switching"]),
                         ("birch", 1, None))
        self.assertEqual((self.server.speech.character, self.server.speech.language), ("voice_b", "zh"))
        self.assertIsNot(self.server.mouth, old)
        self.assertEqual(self.server.mouth.history, [])
        self.assertEqual(self.say("静音"), (200, {"command": "mute"}))
        conn, response = self.open_feed()
        self.start_line("你好")
        events = self.lines_until_final(response)
        conn.close()
        self.assertEqual("".join(e["text_delta"] for e in events), "哼。")
        self.assertEqual(self.commit(switch_id), done)  # a repeat changes nothing
        self.assertEqual(self.state()["character_generation"], 1)
        self.assertEqual(self.built, ["birch"])
        self.assertEqual(self.abort(switch_id), (409, {"error": "committed", "id": "birch"}))
        self.now[0] += 61
        self.assertEqual(self.commit(switch_id), (404, {"error": "unknown_switch"}))
        self.assertEqual(self.abort(switch_id), (404, {"error": "unknown_switch"}))

    def test_abort_leaves_the_old_character(self):
        old = self.server.mouth
        switch_id = self.prepare()[1]["switch_id"]
        self.assertEqual(self.abort(switch_id), (200, {}))
        state = self.state()
        self.assertEqual((state["character"], state["character_generation"], state["switching"]),
                         ("aster", 0, None))
        self.assertIs(self.server.mouth, old)
        self.assertEqual((self.server.speech.character, self.server.speech.language), ("voice_a", "zh"))
        self.assertEqual(self.say("静音"), (200, {"command": "mute"}))
        self.assertEqual(self.commit(switch_id), (404, {"error": "unknown_switch"}))
        self.assertEqual(self.abort(switch_id), (404, {"error": "unknown_switch"}))
        self.assertEqual(self.prepare()[0], 200)  # the next switch can open

    def test_the_lease_ends_a_forgotten_switch(self):
        switch_id = self.prepare()[1]["switch_id"]
        self.now[0] += 24.9
        time.sleep(0.3)  # ticks run; the lease still holds
        self.assertEqual(self.state()["switching"]["switch_id"], switch_id)
        self.now[0] += 0.2
        self.assertTrue(support.wait_for(lambda: self.state()["switching"] is None, timeout=2.0))
        self.assertEqual(self.say("静音"), (200, {"command": "mute"}))
        self.assertEqual(self.commit(switch_id), (404, {"error": "unknown_switch"}))
        self.assertEqual((self.state()["character"], self.state()["character_generation"]), ("aster", 0))

    def test_a_say_that_races_prepare_starts_no_line(self):
        entered, release, said = threading.Event(), threading.Event(), []
        real = sys.modules["daemon.turns"].parse_command

        def slow(text, **options):  # holds /say after its first switch check, while prepare runs
            entered.set()
            release.wait(2)
            return real(text, **options)
        with unittest.mock.patch.object(sys.modules["daemon.turns"], "parse_command", slow):
            racer = threading.Thread(target=lambda: said.append(self.server.say("你好")))
            racer.start()
            self.assertTrue(entered.wait(2))
            self.assertEqual(self.prepare()[0], 200)
            release.set()
            racer.join(2)
        self.assertTrue(support.wait_for(lambda: not self.server._live_lines, timeout=support.HANG))
        self.assertEqual(said, [(409, {"error": "switching"})])
        self.assertEqual(self.server.mouth.calls, [])

    def test_a_failed_commit_keeps_the_old_character_and_the_switch(self):
        old = self.server.mouth
        lines = []
        self.server.errors = ErrorLog(lines.append)
        switch_id = self.prepare()[1]["switch_id"]
        with unittest.mock.patch.object(characters.Repository, "voice", side_effect=RuntimeError("voice")):
            status, body = self.commit(switch_id)
        self.assertEqual((status, body["error"]), (500, "commit_failed"))
        self.assertRegex(body["detail"], r"^RuntimeError: voice at .*character_switch\.py:\d+ _swap_held")
        self.assertIn(("commit_failed", body["detail"]),
                      [(r["code"], r.get("detail")) for r in map(json.loads, lines)])
        state = self.state()
        self.assertEqual((state["character"], state["character_generation"], state["switching"]["switch_id"]),
                         ("aster", 0, switch_id))
        self.assertIs(self.server.mouth, old)
        self.assertEqual(self.server.speech.character, "voice_a")
        self.assertEqual(self.abort(switch_id), (200, {}))
        self.assertEqual(self.say("静音"), (200, {"command": "mute"}))

    def test_bad_motion_reactions_leave_the_old_character_and_allow_commit_retry(self):
        from motion.chooser import MotionChooser
        pack = Path(__file__).resolve().parent / "fixtures" / "motion-chooser" / "demo"
        chooser = MotionChooser(pack)
        old = self.server.spatial.chooser
        switch_id = self.prepare()[1]["switch_id"]
        with unittest.mock.patch.object(self.server, "motion_chooser", return_value=chooser):
            with unittest.mock.patch.object(spatial, "_reactions", side_effect=ValueError("invalid motion reaction")):
                status, body = self.commit(switch_id)
            self.assertEqual((status, body["error"]), (500, "commit_failed"))
            state = self.state()
            self.assertEqual((state["character"], state["character_generation"], state["switching"]["switch_id"]),
                             ("aster", 0, switch_id))
            self.assertIs(self.server.spatial.chooser, old)
            self.assertEqual(self.commit(switch_id), (200, {"id": "birch", "character_generation": 1}))
            self.assertIs(self.server.spatial.chooser, chooser)

    def hold_the_mouth(self):
        """A line whose model sends nothing until the returned Event is set; wait until it enters stream()."""
        entered, release = threading.Event(), threading.Event()

        class Slow(FakeMouth):
            def stream(self, text, context):
                entered.set()
                release.wait(3)
                yield from super().stream(text, context)
        self.server.mouth = Slow(["[intent:greet]嗯。"])
        self.server.mouth.history = [["u", "live", "a"]]
        self.addCleanup(release.set)
        self.assertEqual(self.say("你好")[0], 202)
        self.assertTrue(entered.wait(timeout=2.0))
        self.assertFalse(self.server._mouth_lock.locked())
        return release

    def commit_in_background(self, switch_id):
        committed = []
        committer = threading.Thread(target=lambda: committed.append(self.commit(switch_id)))
        committer.start()
        time.sleep(0.2)  # commit now waits for the mouth
        self.assertEqual(committed, [])
        return committer, committed

    def test_abort_answers_while_a_commit_waits_for_the_mouth(self):
        release = self.hold_the_mouth()
        switch_id = self.prepare()[1]["switch_id"]
        committer, committed = self.commit_in_background(switch_id)
        started = time.monotonic()
        self.assertEqual(self.abort(switch_id), (200, {}))
        self.assertLess(time.monotonic() - started, 1.0)
        release.set()
        committer.join(3)
        self.assertEqual(committed, [(404, {"error": "unknown_switch"})])
        state = self.state()
        self.assertEqual((state["character"], state["character_generation"], state["switching"]),
                         ("aster", 0, None))

    def test_a_line_admitted_while_set_character_cuts_is_not_delivered_after_the_swap(self):
        self.server.mouth = FakeMouth(["[intent:greet]旧角色的话。"])
        prepare, go, said = self.server.character_agent.prepare, threading.Event(), []
        self.addCleanup(go.set)

        def held(*args, **kwargs):
            reply = prepare(*args, **kwargs)
            go.wait(3)  # made from the old character; it delivers once the swap is done
            return reply

        self.server.character_agent.prepare = held
        cut = self.server._switch_cut
        self.server._switch_cut = lambda: (cut(), said.append(self.server.say("你好")))[0]
        self.assertTrue(self.server.set_character("birch"))
        go.set()
        [(status, body)] = said
        self.assertEqual(status, 202)
        self.assertTrue(support.wait_for(lambda: not self.server._live_lines, timeout=support.HANG))
        lines = [i["data"] for i in self.server.feed.since(0)
                 if i["event"] == "line" and i["data"]["line_id"] == body["line_id"]]
        self.assertEqual(("".join(line["text_delta"] for line in lines), lines[-1]["cancelled"]), ("", True))

    def test_refused_outgoing_state_write_leaves_no_target_topic_until_retry(self):
        from personal.history import History
        directory = self.enterContext(tempfile.TemporaryDirectory(ignore_cleanup_errors=sys.platform == "win32"))
        db = self.enterContext(contextlib.closing(open_store(Path(directory) / "agentd.sqlite")))
        state = self.server.state = CharacterState(db, lambda cid: None, clock=lambda: self.now[0])
        state.use("aster")
        history = self.server.history = History(db, lock=db._idle_lock, character_id="aster")
        self.addCleanup(setattr, self.server, "state", None)
        original_topic = history.conversations.active
        switch_id = self.prepare()[1]["switch_id"]
        self.server.switch["mouth"].max_turns = 8
        with db:
            db.execute("CREATE TEMP TRIGGER reject_aster_state BEFORE INSERT ON character_state "
                       "WHEN NEW.character_id='aster' BEGIN SELECT RAISE(ABORT, 'old state write refused'); END")

        status, body = self.commit(switch_id)
        self.assertEqual((status, body["error"]), (500, "commit_failed"))
        self.assertIn("old state write refused", body["detail"])
        self.assertEqual((self.server.character, self.server.character_generation, state.character), ("aster", 0, "aster"))
        self.assertEqual(self.state()["switching"]["switch_id"], switch_id)
        self.assertEqual(history.conversations.active, original_topic)
        self.assertEqual(history.conversations.list("birch"), [])
        self.assertFalse(db.in_transaction)

        with db:
            db.execute("DROP TRIGGER reject_aster_state")
        done = (200, {"id": "birch", "character_generation": 1})
        self.assertEqual(self.commit(switch_id), done)
        [topic] = history.conversations.list("birch")
        self.assertEqual(history.conversations.active, topic["id"])
        self.assertEqual(state.character, "birch")
        self.assertEqual(self.commit(switch_id), done)
        self.assertEqual(history.conversations.list("birch"), [topic])

    def test_corrupt_character_state_leaves_the_old_state_and_no_target_topic_until_retry(self):
        from personal.history import History
        directory = self.enterContext(tempfile.TemporaryDirectory(ignore_cleanup_errors=sys.platform == "win32"))
        db = self.enterContext(contextlib.closing(open_store(Path(directory) / "agentd.sqlite")))
        state = CharacterState(db, lambda cid: None, clock=lambda: self.now[0])
        state.use("aster")
        self.server.state = state
        history = self.server.history = History(db, lock=db._idle_lock, character_id="aster")
        self.addCleanup(setattr, self.server, "state", None)
        original_topic = history.conversations.active
        self.assertEqual(history.conversations.list("birch"), [])
        before = self.request("GET", "/character/state")
        switch_id = self.prepare()[1]["switch_id"]
        self.server.switch["mouth"].max_turns = 8
        with db:
            db.execute("INSERT INTO character_state VALUES (?, ?, ?, ?, ?)",
                       ("birch", "damaged", 0.2, "[]", self.now[0] - 1))
        status, body = self.commit(switch_id)
        self.assertEqual((status, body["error"]), (500, "commit_failed"))
        self.assertEqual(self.request("GET", "/character/state"), before)
        self.assertEqual(self.state()["switching"]["switch_id"], switch_id)
        self.assertEqual(history.conversations.active, original_topic)
        self.assertEqual(history.conversations.list("birch"), [])
        with db:
            db.execute("UPDATE character_state SET energy = 0.8 WHERE character_id = 'birch'")
        with unittest.mock.patch.object(history, "window", side_effect=sqlite3.OperationalError("read failed")):
            self.assertEqual(self.commit(switch_id)[0], 500)
        self.assertEqual(self.request("GET", "/character/state"), before)
        self.assertEqual(history.conversations.list("birch"), [])
        with db:
            db.execute("CREATE TEMP TRIGGER reject_birch_topic BEFORE INSERT ON conversations "
                       "WHEN NEW.character_id='birch' BEGIN SELECT RAISE(ABORT, 'topic write refused'); END")
        self.assertIsNone(db.execute("SELECT character_id FROM character_state WHERE character_id = 'aster'").fetchone())
        self.assertEqual(self.commit(switch_id)[0], 500)
        self.assertEqual(self.request("GET", "/character/state"), before)
        self.assertEqual(history.conversations.list("birch"), [])
        self.assertIsNone(db.execute("SELECT character_id FROM character_state WHERE character_id = 'aster'").fetchone())
        self.assertFalse(db.in_transaction)
        with db:
            db.execute("DROP TRIGGER reject_birch_topic")
        read_window = history.window

        def after_state_preparation(*args, **kwargs):
            state.on_event("user_spoke")
            return read_window(*args, **kwargs)

        with unittest.mock.patch.object(history, "window", side_effect=after_state_preparation):
            self.assertEqual(self.commit(switch_id), (200, {"id": "birch", "character_generation": 1}))
        self.assertEqual(self.request("GET", "/character/state")[1]["character_id"], "birch")
        self.assertNotEqual(history.conversations.active, original_topic)
        self.assertEqual(len(history.conversations.list("birch")), 1)
        self.assertEqual([cause["cause"] for cause in stored(state, "aster")["causes"]], ["user_spoke"])


class SpeechStreamTest(FeedServerCase):
    def open_speech(self, query=""):
        conn = http.client.HTTPConnection("127.0.0.1", self.server.server_port, timeout=5)
        conn.request("GET", "/speech" + query, headers={"Authorization": f"Bearer {UI}"})
        return conn, conn.getresponse()

    def test_speech_cursor_gap_reset_and_malformed(self):
        from voice.speech import SpeechRelay
        relay = self.server.speech = SpeechRelay("http://127.0.0.1:9", epoch=1, character="voice_a",
                                                 language="zh", buffer=256)
        conn, response = self.open_speech()
        for i in range(3):
            relay.lines.publish(None, {"event": "speech.cue", "seq": i})
        first = json.loads(response.fp.readline())
        while first["event"].startswith("stream."):
            first = json.loads(response.fp.readline())
        conn.close()
        self.assertIn("stream_seq", first)
        for i in range(300):
            relay.lines.publish(None, {"event": "speech.cue", "seq": 3 + i})
        latest = relay.lines.seq
        state = {"stream_epoch": relay.lines.stream_epoch, "oldest_seq": latest - 255, "latest_seq": latest}
        conn, response = self.open_speech(f"?after={relay.lines.stream_epoch}-{first['stream_seq']}")
        lines = [json.loads(response.fp.readline()) for _ in range(258)]
        conn.close()
        self.assertEqual(lines[:2], [{"event": "stream.hello", **state},
                                     {"event": "stream.gap", "reason": "cursor_expired",
                                      "from": first["stream_seq"] + 1, "to": latest - 256, **state}])
        self.assertEqual([line["stream_seq"] for line in lines[2:]], list(range(latest - 255, latest + 1)))
        # Another process's cursor: no replay, live lines only.
        conn, response = self.open_speech("?after=0badc0de-5")
        relay.lines.publish(None, {"event": "speech.end", "seq": 303})
        lines = [json.loads(response.fp.readline()) for _ in range(3)]
        conn.close()
        self.assertEqual(lines, [{"event": "stream.hello", **state},
                                 {"event": "stream.reset", "reason": "other_process", **state},
                                 {"event": "speech.end", "seq": 303, "stream_seq": latest + 1}])
        conn, response = self.open_speech("?after=0badc0de-x")
        body = json.loads(response.read())
        conn.close()
        self.assertEqual((response.status, body), (400, {"error": "invalid_cursor"}))

    def test_a_voice_rebuilt_for_another_engine_ends_the_speech_stream_on_the_old_relay(self):
        from voice.speech import SpeechRelay
        old = self.server.speech = SpeechRelay("http://127.0.0.1:9", epoch=1, character="voice_a", language="zh")
        new = SpeechRelay("http://127.0.0.1:9", epoch=1, character="voice_b", language="zh")
        self.server.bindings = SimpleNamespace(voice_provider="gsv_cpp", voice=lambda cid: ("voice_b", "zh"))
        self.server.voice_kind = "gsv_remote"
        self.server.voice = SimpleNamespace(close=lambda: None)
        self.server.rebuild_voice = lambda cid: setattr(self.server, "speech", new)
        conn = http.client.HTTPConnection("127.0.0.1", self.server.server_port, timeout=2)
        conn.request("GET", "/speech", headers={"Authorization": f"Bearer {UI}"})
        response = conn.getresponse()
        hello = json.loads(response.fp.readline())
        self.server._follow_voice()
        self.assertEqual(response.fp.readline(), b"", "the stream on the replaced relay ends before its heartbeat")
        conn.close()
        conn, response = self.open_speech(f"?after={hello['stream_epoch']}-{hello['latest_seq']}")
        self.assertEqual(json.loads(response.fp.readline())["event"], "stream.hello")
        self.assertEqual(json.loads(response.fp.readline())["event"], "stream.reset")
        new.lines.publish(None, {"event": "speech.begin", "seq": 0})
        line = json.loads(response.fp.readline())
        conn.close()
        self.assertEqual(line, {"event": "speech.begin", "seq": 0, "stream_seq": 1})
        self.assertIsNot(old, new)

    def test_a_voice_that_comes_up_ends_the_events_stream_so_the_avatar_host_asks_for_speech_again(self):
        from voice.speech import SpeechRelay
        self.server.speech = None
        self.server.bindings = SimpleNamespace(voice_provider="gsv_cpp", voice=lambda cid: ("voice_b", "zh"))
        self.server.voice_kind = "gsv_remote"
        self.server.voice = SimpleNamespace(close=lambda: None)
        self.server.rebuild_voice = lambda cid: setattr(
            self.server, "speech", SpeechRelay("http://127.0.0.1:9", epoch=1, character="voice_b", language="zh"))
        conn = http.client.HTTPConnection("127.0.0.1", self.server.server_port, timeout=5)
        conn.request("GET", "/events", headers={"Authorization": f"Bearer {UI}"})
        response = conn.getresponse()
        self.assertEqual(response.fp.readline(), b"event: snapshot\n")
        self.server._follow_voice()
        while response.fp.readline():  # ends before the read times out, as the 10 s heartbeat would keep it open
            pass
        conn.close()

    def test_speech_cancel_endpoint(self):
        class Relay:
            seq, epoch = 0, "1"
            calls = []

            def cancel_speech(self, speech_id, reason="client_cancel"):
                self.calls.append((speech_id, reason))
                return {"live": "cancelled", "old": "ended"}.get(speech_id, "unknown")

            def cancel(self, reason="client_cancel", immediate=False):
                self.calls.append((None, reason, immediate))
                return self.playing

            def utterance_of(self, speech_id):
                return None
        self.server.speech = Relay()
        self.server.events_token = "events"

        def post(body, token=UI):
            conn = http.client.HTTPConnection("127.0.0.1", self.server.server_port, timeout=5)
            conn.request("POST", "/speech/cancel", body=json.dumps(body).encode(),
                         headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"})
            response = conn.getresponse()
            data = json.loads(response.read() or b"null")
            conn.close()
            return response.status, data
        self.assertEqual(post({"speech_id": "live", "reason": "client_cancel"}), (202, {"ok": True}))
        self.assertEqual(post({"speech_id": "old"})[0], 409)
        self.assertEqual(post({"speech_id": "zzz"})[0], 404)
        self.assertEqual(post({"speech_id": "live"}, token="events")[0], 401)
        self.assertEqual(post({"speech_id": 5})[0], 400)
        self.assertEqual(post({"speech_id": "live", "reason": "boom"})[0], 400)
        self.assertEqual(Relay.calls, [("live", "client_cancel"), ("old", "client_cancel"), ("zzz", "client_cancel")])
        Relay.calls.clear()
        Relay.playing = True
        self.assertEqual(post({"reason": "barge_in"}), (202, {"ok": True}))
        Relay.playing = False
        self.assertEqual(post({"reason": "barge_in"}), (404, {"error": "no_speech"}))
        self.assertEqual(post({"speech_id": None, "reason": "barge_in"})[0], 400)
        self.assertEqual(post({"reason": "barge_in"}, token="events")[0], 401)
        self.assertEqual(Relay.calls, [(None, "client_cancel", True), (None, "client_cancel", True)])
        # A cut by id, and each barge-in (it ends the turn), tell /events.
        self.assertEqual([(i["speech_id"], i["reason"]) for i in self.server.registry.intents_since(0)
                          if i.get("event") == "speech_cancelled"],
                         [("live", "client_cancel"), (None, "client_cancel"), (None, "client_cancel")])
        self.server.speech = None
        self.assertEqual(post({"speech_id": "live"})[0], 503)


# C6 local-only heartbeat fields with values that appear nowhere else, and those values as they would be written out.
RAW_SENSING = {"input": {"key_idle_s": 7193.5, "pointer_idle_s": 6271.25, "scroll_idle_s": 5839.75,
                         "click_idle_s": 4651.5, "keys_10s": 3917, "keys_60s": 9137, "clicks_10s": 2843,
                         "scrolls_30s": 1759, "moves_10s": 8461, "switches_60s": 6529, "near_clicks_10s": 5381},
               "mouse": {"app": "Finder", "bundle_id": "x.Finder", "pid": 2, "window_id": 5, "x": 4723, "y": 3187}}
RAW_SENSING_VALUES = [str(int(v)) for v in RAW_SENSING["input"].values()] + ["4723", "3187", "SECRETMIC"]


class AttentionServerTest(FeedServerCase):
    request = SayTest.request
    say = SayTest.say

    def setUp(self):
        super().setUp()
        state = Path(self.tmp.name)
        self.server.attention = AttentionStore(state / "attention.sqlite", Blacklist(support.deny_blacklist(state / "blacklist.json")))
        self.addCleanup(self.server.attention.close)

    def beat(self, ts, app, title, **extra):
        body = {"ts": ts, "front": {"app": app, "bundle_id": f"x.{app}", "pid": 1, "window_id": hash(app) % 1000,
                                    "title": title},
                "mouse": None, "idle_s": 0.0, "locked": False, "asleep": False, "focus_role": None,
                "secure_input": False, **extra}
        return self.request("POST", "/context/attention", body)

    def coding_sessions(self):
        """Sessions and typed text shared, the blacklist hiding titles with "bank" and "payroll": vault-ledger (finished)
        hidden by its first prompt, payroll-sync (waiting) by the title it kept, garden-notes (finished) shown."""
        self.request("PUT", "/observation/paused", {"minutes": 0})
        self.server.attention.blacklist.path.write_text(json.dumps({**DEFAULTS, "mode": "deny"}), encoding="utf-8")
        self.server.share_agent_sessions = self.server.share_typed_text = True
        hidden = set()
        self.server.session_logs = SimpleNamespace(
            running=True, title=lambda source, session_id: None, hidden=lambda *key: key in hidden,
            hide=lambda *key: hidden.add(key), start=lambda titles_allowed: None, stop=hidden.clear)
        self.server.attention.blacklist.add("title_patterns", "bank")
        asks = {"hook_event_name": "PreToolUse", "tool_name": "AskUserQuestion"}
        for session, cwd, prompt, end in (("A", "/w/vault-ledger", "bank transfer", {"hook_event_name": "Stop"}),
                                          ("B", "/w/payroll-sync", "payroll plan", asks),
                                          ("C", "/w/garden-notes", "garden notes", {"hook_event_name": "Stop"})):
            self.assertTrue(ServerTest.log(self, "UserPromptSubmit", session=session, cwd=cwd, prompt=prompt))
            self.assertTrue(ServerTest.log(self, end.pop("hook_event_name"), session=session, cwd=cwd, **end))
        self.server.attention.blacklist.add("title_patterns", "payroll")

    def assert_names_no_hidden_session(self, context):
        for name in ("vault-ledger", "bank transfer", "payroll-sync", "payroll plan"):
            self.assertNotIn(name, context)

    def test_mouth_context_lists_no_coding_session_the_blacklist_hides(self):
        self.coding_sessions()
        context = self.server.context("hi")
        self.assertIn("Sessions: garden notes done", context)
        self.assert_names_no_hidden_session(context)

    def test_mouth_context_lists_no_coding_session_without_sharing_while_paused_or_unreadable_rules(self):
        unreadable = lambda: self.server.attention.blacklist.path.write_text("{", encoding="utf-8")  # noqa: E731
        for case, hide in (("sharing off", lambda: setattr(self.server, "share_agent_sessions", False)),
                           ("paused", lambda: self.request("PUT", "/observation/paused", {"minutes": 5})),
                           ("unreadable blacklist", unreadable)):
            with self.subTest(case):
                self.coding_sessions()
                hide()
                context = self.server.context("hi")
                self.assert_names_no_hidden_session(context)
                self.assertNotIn("garden", context)

    def test_mouth_context_drops_a_coding_session_renamed_to_a_hidden_name_until_renamed_back(self):
        self.coding_sessions()
        names = {}
        self.server.session_logs.title = lambda source, session_id: names.get(session_id)
        self.assertTrue(ServerTest.log(self, "UserPromptSubmit", session="D", cwd="/w/atlas", prompt="tidy docs"))
        sessions = lambda: next(line for line in self.server.context("hi").splitlines() if line.startswith("Sessions:"))  # noqa: E731
        self.assertIn("tidy docs", sessions())
        names["D"] = "bank reconciliation"
        self.assertTrue(ServerTest.log(self, "Stop", session="D", cwd="/w/atlas"))
        self.assertEqual(sessions(), "Sessions: garden notes done")
        names["D"] = "docs cleanup"
        self.assertIn("tidy docs", sessions())

    def test_mouth_context_reads_no_approval_card_of_a_hidden_coding_session(self):
        self.coding_sessions()
        shown = {s["session_id"]: s["display_session"] for s in self.server.registry.snapshot()["sessions"]}

        def card(session, cwd, summary, **ended):
            return {"display_session": shown[session], "source": "claude", "session_id": session, "cwd": cwd,
                    "kind": "tool", "dispatch": None, "tool_name": "Write", "tool_summary": summary, "dangerous": False,
                    **({"decision": "allow", "ended_by": "card", "ago_s": 60.0, **ended} if ended else {})}
        pending = [card("B", "/w/payroll-sync", "/w/payroll-sync/salaries.csv"),
                   card("C", "/w/garden-notes", "/w/garden-notes/todo.md")]
        ended = [card("A", "/w/vault-ledger", "/w/vault-ledger/iban.txt", decision="deny"),
                 card("C", "/w/garden-notes", "/w/garden-notes/plan.md", decision="allow")]
        with unittest.mock.patch.object(self.server.broker, "pending", lambda: pending), \
                unittest.mock.patch.object(self.server.broker, "recent", lambda seconds: ended):
            context = self.server.context("hi")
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
        self.server.share_page_text = True
        now = time.time()
        for i in range(30):
            self.assertEqual(self.beat(now - 29 + i, "Code", "x", **RAW_SENSING), (200, {}))
        conn, response = self.open_feed()
        self.start_line("我刚才在干嘛")
        self.lines_until_final(response)
        conn.close()
        [(text, context)] = self.server.mouth.calls
        self.assertIn("Scene: ", context)
        for raw in RAW_SENSING_VALUES:
            self.assertNotIn(raw, text + context)

    lines_until_final = SayTest.lines_until_final

    def browser(self, body, token=HOOK):
        return self.request("POST", "/context/browser", body, token)

    def test_saved_web_permission_revokes_without_restart(self):
        config = Path(self.tmp.name) / "privacy.json"
        self.server.privacy_config = config
        self.server.share_page_text = True
        config.write_text('{"share_page_text": true}', encoding="utf-8")
        self.assertTrue(self.server.page_text_allowed())
        message = {"type": "page", "ts": time.time(), "url_host": "example.com", "text": "permitted"}
        self.browser(message)
        self.assertEqual(len(attention_context(self.server.attention)), 1)
        config.write_text('{"share_page_text": false}', encoding="utf-8")
        self.assertFalse(self.request("GET", "/context/browser/policy", token=HOOK)[1]["text_enabled"])
        self.browser({**message, "text": "must not store"})
        self.assertEqual(len(attention_context(self.server.attention)), 0, "revocation drops the earlier cache too")
        config.write_text('invalid JSON', encoding="utf-8")
        self.assertFalse(self.server.page_text_allowed())
        config.write_text('{"share_page_text": true}', encoding="utf-8")
        self.server.share_page_text = False
        self.assertFalse(self.server.page_text_allowed(), "enabling a wider scope still requires restart")

    def test_disabled_text_switch_rejects_old_extension_text_too(self):
        for kind in ("page", "selection"):
            self.assertEqual(self.browser({"type": kind, "ts": time.time(), "url_host": "example.com", "text": "secret"}), (200, {}))
        self.assertEqual(attention_context(self.server.attention), [])

    def test_selection_reaches_the_mouth_only_with_the_switch(self):
        # Else the tick thread can take the switch's revocation and cut the next line while still applying it.
        self.server._stopped.set(); self.server._ticker.join(2)
        self.server.share_page_text = True
        self.server.mouth = FakeMouth(["好。"])
        self.browser({"type": "selection", "ts": time.time(), "url_host": "github.com", "title": "PR",
                      "text": "一段私密的选中文字"})
        self.browser({"type": "heartbeat", "ts": time.time(), "url_host": "github.com", "title": "PR"})
        for share in (False, True):
            self.server.share_page_text = share
            if share:
                # Widening cannot resurrect the selection discarded by the earlier revocation.
                self.browser({"type": "selection", "ts": time.time(), "url_host": "github.com", "title": "PR",
                              "text": "一段私密的选中文字"})
            conn, response = self.open_feed()
            self.start_line("这段什么意思")
            self.lines_until_final(response)
            conn.close()
        without, with_switch = self.server.mouth.calls[0][1], self.server.mouth.calls[1][1]
        self.assertNotIn("一段私密的选中文字", without)
        self.assertIn("一段私密的选中文字", with_switch)


class RawEventsServerTest(FeedServerCase):
    """POST /context/events and session prompts into events_raw, on one injected clock."""
    request = SayTest.request
    log = ServerTest.log

    def setUp(self):
        super().setUp()
        state = Path(self.tmp.name)
        self.now = time.time()
        clock = lambda: self.now  # noqa: E731
        self.server.clock = clock
        self.server.attention = AttentionStore(state / "attention.sqlite", Blacklist(support.deny_blacklist(state / "blacklist.json")),
                                               clock=clock)
        self.addCleanup(self.server.attention.close)

    def event(self, ago=0.0, **extra):
        return {"ts": self.now - ago, "kind": "value", "app": "Code", "bundle_id": "x.Code", "pid": 1,
                "window": "server.py", "url_host": None, "doc": "/w/server.py", "role": "AXTextArea", "subrole": None,
                "label": "编辑器", "value": "写一半", "value_len": 3, "shrink": 0, "edits": 1, **extra}

    def post(self, *events, token=UI):
        return self.request("POST", "/context/events", {"events": list(events)}, token)

    def rows(self):
        return self.server.attention.db.execute(
            "SELECT kind, app, doc, url_host, value, value_len FROM events_raw ORDER BY ts, id").fetchall()

    def test_a_meeting_drops_events_sent_after_it_ends(self):
        meeting = lambda on: self.request("PUT", "/observation/meeting", {"on": on})  # noqa: E731
        self.assertEqual(meeting(True), (200, {"meeting": True}))
        self.now += 10
        self.assertEqual(self.post(self.event()), (200, {"paused": True}))
        self.assertEqual(self.request("PUT", "/observation/paused", {"minutes": 1})[0], 200)
        self.now += 10
        self.assertEqual(self.request("PUT", "/observation/paused", {"minutes": 0})[0], 200)
        self.now += 10
        self.assertEqual(self.post(self.event()), (200, {"paused": True}))  # the pause ended, the meeting did not
        self.assertEqual(meeting(False), (200, {"meeting": False}))
        self.now += 1
        self.assertEqual(self.post(self.event(25), self.event(6), self.event()), (200, {"stored": 1, "dropped": 2}))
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
        self.assertEqual(self.post(self.event(25), self.event(5), self.event()), (200, {"stored": 2, "dropped": 1}))
        self.assertEqual(len(self.rows()), 2)

    def test_a_hidden_span_drops_browser_text_sent_after_she_is_shown(self):
        self.server.share_page_text = True
        shown = lambda visible: self.request("PUT", "/avatar/visibility", {"visible": visible, "reason": "user"})[0]  # noqa: E731
        self.now -= 30
        self.assertEqual(shown(False), 200)
        self.now += 20
        self.assertEqual(shown(True), 200)
        self.now += 10
        selection = {"type": "selection", "url_host": "github.com", "title": "PR", "text": "隐藏时选中的文字"}
        self.assertEqual(self.request("POST", "/context/browser", {**selection, "ts": self.now - 25}, HOOK), (200, {}))
        self.assertEqual(attention_context(self.server.attention), [])
        self.assertEqual(self.request("POST", "/context/browser", {**selection, "ts": self.now}, HOOK), (200, {}))
        self.assertEqual(len(attention_context(self.server.attention)), 1)

    def test_value_is_kept_only_with_typed_text(self):
        self.assertEqual(self.post(self.event(1)), (200, {"stored": 1, "dropped": 0}))
        self.server.share_typed_text = True
        self.assertEqual(self.post(self.event()), (200, {"stored": 1, "dropped": 0}))
        self.assertEqual([r[4] for r in self.rows()], [None, "写一半"])

    def test_delete_observation_and_attention_take_the_rows(self):
        self.server.attention.ingest_events([self.event(1000), self.event(10)])
        self.assertEqual(self.request("DELETE", "/observation?range=15m")[0], 200)
        self.assertEqual(len(self.rows()), 1)
        self.assertEqual(self.request("DELETE", "/attention")[0], 200)
        self.assertEqual(self.rows(), [])

    def test_a_shared_session_prompt_is_kept_only_with_typed_text(self):
        self.server.share_agent_sessions = True
        self.assertTrue(self.log("UserPromptSubmit", prompt="帮我看看"))
        self.assertEqual(self.rows(), [("prompt", "claude", "/w", None, None, 4)])
        self.server.share_typed_text = True
        self.assertTrue(self.log("UserPromptSubmit", session="B", prompt="长" * 600))
        self.assertTrue(self.log("UserPromptSubmit", session="C", prompt=""))
        self.assertEqual(self.rows(), [("prompt", "claude", "/w", None, None, 4),
                                       ("prompt", "claude", "/w", None, "长" * 500, 600)])


class UserStateForgetTest(FeedServerCase):
    """Deleting observations or revoking consent also drops the user state held in memory."""
    request = SayTest.request

    def setUp(self):
        super().setUp()
        state = Path(self.tmp.name)
        self.now = time.time()
        clock = lambda: self.now  # noqa: E731
        self.server.clock = clock
        self.server.attention = AttentionStore(state / "attention.sqlite", Blacklist(support.deny_blacklist(state / "blacklist.json")),
                                               clock=clock)
        self.addCleanup(self.server.attention.close)

    def held(self):
        state = {"mode": "coding", "state": "stuck", "evidence": [], "thread": "repo", "on_mind": None,
                 "blocker": "error: x"}
        self.server.user_state.update(state, self.now - 2)
        return self.server.user_state.update({**state, "mode": "away", "blocker": None}, self.now - 1,
                                             absence={"id": "1-1", "since": self.now - 1})["before_away"]

    def test_each_way_of_forgetting_drops_the_held_state(self):
        forget = {"observation": lambda: self.request("DELETE", "/observation?range=15m"),
                  "attention": lambda: self.request("DELETE", "/attention"),
                  "typed_text": lambda: self.server.sync_privacy(["typed_text"]),
                  "blacklist": lambda: self.request("POST", "/blacklist",
                                                    {"field": "bundle_ids", "value": "x.Code", "delete_existing": True})}
        for name, call in forget.items():
            with self.subTest(name):
                self.assertIsNotNone(self.held())
                call()
                self.assertIsNone(self.server.user_state.update(
                    {"mode": "reading", "state": "unknown", "evidence": [], "thread": None, "on_mind": None,
                     "blocker": None}, self.now)["before_away"])


class AwarenessOffDeleteTest(FeedServerCase):
    """With screen awareness off, the deletes take from the stores' files it left."""
    request = SayTest.request

    def test_a_delete_whose_file_a_reader_kept_is_not_reported_done(self):
        self.server.state_dir = state = Path(self.tmp.name)
        with contextlib.closing(AttentionStore(state / "attention.sqlite",
                                               Blacklist(support.deny_blacklist(state / "blacklist.json")))) as attention:
            attention.db.execute("INSERT INTO events_raw (ts, kind) VALUES (?, 'test')", (time.time(),))
            attention.db.commit()
        for path in ("/observation?range=15m", "/attention"):
            with self.subTest(path), unittest.mock.patch("api.observation.checkpoint", return_value=False):
                self.assertEqual(self.request("DELETE", path), (500, {"error": "delete_incomplete"}))


class EpisodeServerTest(FeedServerCase):
    """Deleting observations takes the episodes written from them; beats drive the episode writer."""
    request = SayTest.request
    beat = AttentionServerTest.beat

    def setUp(self):
        super().setUp()
        state = Path(self.tmp.name)
        self.now = time.time()
        clock = lambda: self.now  # noqa: E731
        self.server.clock = clock
        self.server.attention = AttentionStore(state / "attention.sqlite", Blacklist(support.deny_blacklist(state / "blacklist.json")),
                                               clock=clock)
        self.addCleanup(self.server.attention.close)
        self.db = open_store(state / "agentd.sqlite")
        self.addCleanup(self.db.close)
        self.server.episodes = Episodes(self.db)
        code = {"title": "写代码", "description": "你在写代码。", "projects": [{"subject": "写代码"}],
                "requires": ["page_text"]}
        support.add_episode(self.server.episodes, self.now - 7200, self.now - 6600, **code, apps=["x.Code", "Code"])
        support.add_episode(self.server.episodes, self.now - 1800, self.now - 1200, **code, apps=["x.Safari", "Safari"],
                            hosts=["a.com"])

    def kept(self):
        return [r["apps"][0] for r in self.server.episodes.between(0, self.now)]

    def test_a_blacklist_entry_that_deletes_existing_records_takes_its_episodes(self):
        body = {"field": "bundle_ids", "value": "x.Code", "delete_existing": True}
        self.assertEqual(self.request("POST", "/blacklist", body)[0], 200)
        self.assertEqual(self.kept(), ["x.Safari"])
        body = {"field": "domains", "value": "a.com", "delete_existing": False}
        self.assertEqual(self.request("POST", "/blacklist", body)[0], 200)
        self.assertEqual(self.kept(), ["x.Safari"])

    def test_a_title_pattern_takes_the_episodes_whose_text_matches_it(self):
        support.add_episode(self.server.episodes, self.now - 900, self.now - 300, "看账单", "你在看「招商银行 - 账单」。",
                            [{"subject": "信用卡", "outcome": "看完"}], apps=["x.Chrome"])
        body = {"field": "title_patterns", "value": "银行", "delete_existing": True}
        self.assertEqual(self.request("POST", "/blacklist", body)[0], 200)
        self.assertEqual(self.kept(), ["x.Code", "x.Safari"])

    def test_revoking_typed_text_takes_the_episodes_with_typed_text(self):
        support.add_episode(self.server.episodes, self.now - 900, self.now - 300, "写消息", "你在写消息。",
                            [{"subject": "写消息"}], requires=["page_text", "typed_text"], apps=["x.Notes"])
        self.server.sync_privacy(["typed_text"])
        self.assertEqual(self.kept(), ["x.Code", "x.Safari"])
        self.server.sync_privacy(["page_text"])
        self.assertEqual(self.kept(), [])


class ObservationControlTest(FeedServerCase):
    """Observation pause and blacklist over HTTP, on one injected clock."""
    request = SayTest.request
    beat = AttentionServerTest.beat
    browser = AttentionServerTest.browser

    def setUp(self):
        super().setUp()
        state = Path(self.tmp.name)
        self.server.share_page_text = True  # These fixtures exercise permitted text capture.
        self.now = time.time()
        clock = lambda: self.now  # noqa: E731
        self.server.clock = clock
        self.server.share_page_text = True
        self.server.attention = AttentionStore(state / "attention.sqlite",
                                               Blacklist(support.deny_blacklist(state / "blacklist.json")), clock=clock)
        self.addCleanup(self.server.attention.close)
        self.server.capture = CaptureManager(self.server.feed, self.server.attention.blacklist,
                                             lambda: {"window_id": 2, "app": "Code", "bundle_id": "x.Code"}, None,
                                             clock=clock, vision=SimpleNamespace(describe=lambda png, user: "代码"))

    def test_quiet_mutes_her_while_her_body_polls_on_and_the_screen_stays_unwatched(self):
        gate = self.server.gate
        gate.enabled = True
        self.assertEqual(self.request("PUT", "/observation/quiet", {"until": self.now + 1800})[0], 200)
        self.assertEqual(gate.check("comment", level="P2"), "meeting")
        self.assertTrue(self.server.screen_paused())
        self.assertFalse(self.server.polls_paused())
        self.server.spatial.observe = lambda: {**CharacterSwitchTest.QUIET, "session": "claude:A", "state": "thinking"}
        stop = threading.Event()
        self.addCleanup(stop.set)
        with unittest.mock.patch.object(spatial, "POLL", 0.01):
            loop = threading.Thread(target=self.server.spatial.run, args=(stop, self.server.polls_paused), daemon=True)
            loop.start()
            self.assertTrue(support.wait_for(lambda: [i for i in self.server.registry.intents_since(0)
                                                      if i.get("event") == "behavior"], timeout=2.0))
            stop.set()
            loop.join(2)

    def test_ending_quiet_early_restores_the_previous_meeting_switch(self):
        for meeting in (False, True):
            with self.subTest(meeting=meeting):
                self.server.set_meeting(meeting)
                self.assertEqual(self.request("PUT", "/observation/quiet", {"until": self.now + 1800})[0], 200)
                self.assertEqual(self.request("PUT", "/observation/quiet", {"until": self.now + 3600})[0], 200)
                self.now += 60
                self.assertEqual(self.request("PUT", "/observation/quiet", {"until": None}),
                                 (200, {"quiet_until": None}))
                self.assertEqual(self.server.gate.meeting_manual, meeting)
                self.assertEqual(self.server.observation_paused(), meeting)
                self.assertIsNone(self.server.observation_state()["paused_until"])
                self.assertFalse(self.server.polls_paused())

    def test_each_switch_change_and_quiets_end_go_out_as_one_observation_event(self):
        events = lambda: [{k: v for k, v in i["data"].items() if k != "seq"}  # noqa: E731
                          for i in self.server.feed.since(seq) if i.get("event") == "observation"]
        seq = self.server.feed.seq
        self.assertEqual(self.request("PUT", "/observation/meeting", {"on": True})[0], 200)
        self.assertEqual(events(), [self.server.observation_state()])
        self.assertTrue(events()[0]["meeting"])
        seq = self.server.feed.seq
        self.assertEqual(self.request("PUT", "/observation/quiet", {"until": self.now + 1800})[0], 200)
        self.assertEqual(len(events()), 1)
        self.assertIsNotNone(events()[0]["quiet_until"])
        self.assertEqual(events()[0]["paused_until"], events()[0]["quiet_until"])
        seq = self.server.feed.seq
        self.now += 1800
        self.server.observation_paused()
        self.assertEqual(events(), [{"paused_until": None, "quiet_until": None, "meeting": True, "off": False}])
        seq = self.server.feed.seq
        self.assertEqual(self.request("PUT", "/observation/paused", {"minutes": 0})[0], 200)
        self.assertEqual(len(events()), 1)

    def test_pause_stores_nothing_refuses_looks_and_ends_by_itself(self):
        beats = []
        self.server.proactive = SimpleNamespace(beat=beats.append)
        self.server.gate = Gate(enabled=True)
        self.assertEqual(self.beat(self.now, "Code", "x", camera_active=True), (200, {}))
        self.assertEqual(self.request("POST", "/user/coarse", {"ts": self.now, "idle_s": 0, "camera_active": True})[0], 200)
        status, body = self.request("PUT", "/observation/paused", {"minutes": 60})
        self.assertEqual(status, 200)
        self.assertAlmostEqual(datetime.datetime.fromisoformat(body["paused_until"]).timestamp(), self.now + 3600,
                               places=2)
        self.assertEqual(self.request("GET", "/state")[1]["observation"],
                         {"paused_until": body["paused_until"], "quiet_until": None, "meeting": False, "off": False})
        stored = len(self.server.attention.events("window"))
        self.now += 1
        page = {"type": "page", "ts": self.now, "url_host": "github.com", "title": "PR", "text": "正文"}
        self.assertEqual(self.beat(self.now, "Safari", "新闻"), (200, {"paused": True}))
        self.assertEqual(self.browser(page), (200, {"paused": True}))
        self.assertEqual(self.request("POST", "/context/text", {"window_id": 2, "app": "Code", "text": "x",
                                                                "source": "ax"}), (200, {"paused": True}))
        # A failure report still closes its request; this one has none.
        self.assertEqual(self.request("POST", "/context/image", {"request_id": "r", "window_id": 2,
                                                                 "error": "capture_failed"}), (404, {"error": "unknown_request"}))
        self.assertEqual(len(self.server.attention.events("window")), stored)
        self.assertEqual(attention_context(self.server.attention), [])
        self.assertEqual(len(beats), 1)  # proactive saw only the beat before the pause
        self.assertEqual(self.request("POST", "/user/coarse", {"ts": self.now, "idle_s": 0})[0], 200)
        self.assertTrue(self.server.gate.meeting)  # the paused coarse beat's flags were not applied
        self.assertEqual(self.server.look(),
                         (409, {"error": "paused", "reason": "paused", "status": "unavailable"}))
        self.assertEqual(self.server.capture.observations, {})
        self.now += 3600
        self.assertEqual(self.beat(self.now, "Safari", "新闻"), (200, {}))
        self.assertEqual(self.request("POST", "/user/coarse", {"ts": self.now, "idle_s": 0})[0], 200)
        self.assertEqual(self.browser({**page, "ts": self.now}), (200, {}))
        self.assertEqual(len(self.server.attention.events("window")), stored + 1)
        self.assertEqual(len(attention_context(self.server.attention)), 1)
        self.assertEqual((len(beats), self.server.gate.meeting), (2, False))
        self.assertEqual(self.server.look()[0], 202)
        self.assertEqual(self.request("GET", "/state")[1]["observation"],
                         {"paused_until": None, "quiet_until": None, "meeting": False, "off": False})

    def test_meeting_mode_pauses_observation_until_it_is_turned_off(self):
        self.assertEqual(self.request("PUT", "/observation/meeting", {"on": True}), (200, {"meeting": True}))
        self.assertTrue(self.server.observation_paused())  # EpisodeWriter's paused(): no activity summaries
        page = {"type": "page", "ts": self.now, "url_host": "github.com", "title": "PR", "text": "正文"}
        self.assertEqual(self.beat(self.now, "Code", "x"), (200, {"paused": True}))
        self.assertEqual(self.browser(page), (200, {"paused": True}))
        self.assertEqual(self.server.attention.events("window"), [])
        self.assertEqual(attention_context(self.server.attention), [])
        self.assertEqual(self.server.look(),
                         (409, {"error": "paused", "reason": "paused", "status": "unavailable"}))
        self.assertEqual(self.request("GET", "/state")[1]["observation"],
                         {"paused_until": None, "quiet_until": None, "meeting": True, "off": False})
        self.now += 86400
        self.assertTrue(self.server.observation_paused())
        self.assertEqual(self.request("PUT", "/observation/meeting", {"on": False}), (200, {"meeting": False}))
        self.now += 1
        self.assertFalse(self.server.observation_paused())
        self.assertEqual(self.beat(self.now, "Code", "x"), (200, {}))
        self.assertEqual(len(self.server.attention.events("window")), 1)

    def test_hidden_stores_nothing_and_leaves_the_users_pause_as_it_is(self):
        shown = lambda visible: self.request("PUT", "/avatar/visibility", {"visible": visible, "reason": "user"})[0]  # noqa: E731
        page = {"type": "page", "ts": self.now, "url_host": "github.com", "title": "PR", "text": "正文"}
        observation = {"paused_until": None, "quiet_until": None, "meeting": False, "off": False}
        self.assertEqual(shown(False), 200)
        self.assertEqual(self.beat(self.now, "Code", "x"), (200, {"paused": True}))
        self.assertEqual(self.browser(page), (200, {"paused": True}))
        self.assertFalse(self.request("GET", "/context/browser/policy", token=HOOK)[1]["enabled"])
        self.assertEqual(self.request("POST", "/context/text", {"window_id": 2, "app": "Code", "text": "x",
                                                                "source": "ax"}), (200, {"paused": True}))
        self.assertEqual(self.server.look(),
                         (409, {"error": "paused", "reason": "paused", "status": "unavailable"}))
        self.assertEqual((self.server.attention.events("window"), self.server.capture.observations), ([], {}))
        self.assertEqual(self.request("GET", "/state")[1]["observation"], observation)
        self.assertEqual(self.server.user_now.snapshot()["paused"], False)
        # The user's own pause outlives her showing again, and its end does not resume observation while she is hidden.
        paused_until = self.request("PUT", "/observation/paused", {"minutes": 60})[1]["paused_until"]
        self.assertEqual(shown(True), 200)
        self.assertEqual(self.request("GET", "/state")[1]["observation"], {**observation, "paused_until": paused_until})
        self.assertEqual(self.beat(self.now, "Code", "x"), (200, {"paused": True}))
        self.assertEqual(shown(False), 200)
        self.assertEqual(self.request("PUT", "/observation/paused", {"minutes": 0})[0], 200)
        self.assertEqual(self.beat(self.now, "Code", "x"), (200, {"paused": True}))
        self.assertEqual(shown(True), 200)
        self.assertEqual(self.beat(self.now, "Code", "x"), (200, {}))
        self.assertEqual(len(self.server.attention.events("window")), 1)
        self.assertTrue(self.request("GET", "/context/browser/policy", token=HOOK)[1]["enabled"])
        self.assertEqual(self.request("GET", "/state")[1]["observation"], observation)

    def test_observation_off_stores_nothing_and_shows_off_in_state(self):
        self.assertIs(self.request("GET", "/state")[1]["observation"]["off"], False)
        self.enterContext(unittest.mock.patch.dict("infra.plugins.resolved", screen_awareness=False))
        page = {"type": "page", "ts": self.now, "url_host": "github.com", "title": "PR", "text": "正文"}
        self.assertEqual(self.beat(self.now, "Code", "x"), (409, {"error": "plugin_off", "plugin": "screen_awareness"}))
        self.assertEqual(self.browser(page), (409, {"error": "plugin_off", "plugin": "screen_awareness"}))
        self.assertEqual(self.server.attention.events("window"), [])
        self.assertEqual(attention_context(self.server.attention), [])
        self.assertEqual(self.request("GET", "/state")[1]["observation"],
                         {"paused_until": None, "quiet_until": None, "meeting": False, "off": True})

    def test_a_pause_outlives_a_restart_until_it_ends(self):
        from personal.memory import Memory
        db = Path(self.tmp.name) / "agentd.sqlite"
        self.server.memory = Memory(open_store(db))

        def restarted():
            server = AgentdServer(("127.0.0.1", 0), HOOK, UI)
            self.addCleanup(server.server_close)
            server.clock, server.memory = self.server.clock, Memory(open_store(db))
            server.load_pause()  # as main() does once the memory is open
            return server.observation_state()["paused_until"]

        status, body = self.request("PUT", "/observation/paused", {"minutes": 60})
        self.assertEqual(status, 200)
        self.assertEqual(restarted(), body["paused_until"])
        self.now += 3600
        self.assertIsNone(restarted())
        self.now -= 3600
        self.assertEqual(self.request("PUT", "/observation/paused", {"minutes": 0}), (200, {"paused_until": None}))
        self.assertIsNone(restarted())

    def test_quiet_outlives_a_restart_with_its_pause_until_it_ends(self):
        from personal.memory import Memory
        db = Path(self.tmp.name) / "agentd.sqlite"
        self.server.memory = Memory(open_store(db))

        def restarted():
            server = AgentdServer(("127.0.0.1", 0), HOOK, UI)
            self.addCleanup(server.server_close)
            server.clock, server.memory = self.server.clock, Memory(open_store(db))
            server.load_pause()
            return server

        status, body = self.request("PUT", "/observation/quiet", {"until": self.now + 3600})
        self.assertEqual(status, 200)
        again = restarted()
        self.assertEqual(again.observation_state(), {"paused_until": body["quiet_until"], "quiet_until": body["quiet_until"],
                                                     "meeting": True, "off": again.observation_state()["off"]})
        self.assertTrue(again.registry.quiet)
        self.now += 3600
        self.assertEqual(restarted().observation_state()["quiet_until"], None)
        self.now -= 3600
        self.assertEqual(self.request("PUT", "/observation/quiet", {"until": None}), (200, {"quiet_until": None}))
        self.assertIsNone(restarted().observation_state()["quiet_until"])

    def test_blacklist_delete_takes_every_stored_spelling_of_the_host(self):
        file = Path(self.tmp.name) / "blacklist.json"
        data = json.loads(file.read_text(encoding="utf-8"))
        data["domains"] += ["Mail.Example.com", "München.DE."]
        data["allow"] = {**data.get("allow", {}), "domains": ["Docs.Example.com."]}
        file.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
        for body in ({"field": "domains", "value": "mail.example.com"}, {"field": "domains", "value": "xn--mnchen-3ya.de"},
                     {"list": "allow", "field": "domains", "value": "docs.example.com"}):
            with self.subTest(body=body):
                self.assertEqual(self.request("DELETE", "/blacklist", body), (200, {"removed": True}))
        data = self.request("GET", "/blacklist")[1]
        self.assertFalse({"Mail.Example.com", "München.DE."} & set(data["domains"]))
        self.assertEqual(data["allow"]["domains"], [])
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

    def test_allow_list_entries_and_the_mode_over_http(self):
        make_private_dir(self.tmp.name)  # as agentd makes its state directory
        file = Path(self.tmp.name) / "blacklist.json"
        allow = lambda method, field, value, **extra: self.request(  # noqa: E731
            method, "/blacklist", {"list": "allow", "field": field, "value": value, **extra})
        last = lambda: self.server.attention.events("window")[-1]["data"]["app"]  # noqa: E731
        self.beat(self.now, "Notes", "标题")
        self.assertEqual(last(), "Notes")
        file.chmod(0o644)
        self.assertEqual(self.request("POST", "/blacklist/mode", {"mode": "allow"}), (200, {"mode": "allow"}))
        self.assertEqual(json.loads(file.read_text(encoding="utf-8"))["mode"], "allow")
        support.assert_private(self, file)
        self.beat(self.now + 10, "Code", "标题")
        self.assertEqual(last(), "<hidden>")

        zero = {"events": 0, "context": 0, "observations": 0}
        self.assertEqual(allow("POST", "bundle_ids", "x.Code", delete_existing=True), (200, {"added": True, "deleted": zero}))
        self.assertEqual(allow("POST", "bundle_ids", "x.Code"), (200, {"added": False, "deleted": zero}))
        self.beat(self.now + 20, "Code", "标题")
        self.assertEqual(last(), "Code")
        data = self.request("GET", "/blacklist")[1]
        self.assertEqual((data["allow"]["bundle_ids"], "x.Code" in data["bundle_ids"]), (["x.Code"], False))
        for method, bad in (("POST", {"list": "allow", "field": "title_patterns", "value": "x"}),
                            ("POST", {"list": "other", "field": "domains", "value": "x.com", "delete_existing": False}),
                            ("POST", {"list": "allow", "field": "domains", "value": ""}),
                            ("DELETE", {"list": "allow", "field": "title_patterns", "value": "x"}),
                            ("DELETE", {"list": 1, "field": "domains", "value": "x.com"})):
            with self.subTest(bad=bad):
                status, reply = self.request(method, "/blacklist", bad)
                self.assertEqual((status, reply["error"]), (400, "invalid_payload"))
        for bad, path in (({"mode": "block"}, "mode"), ({}, "$"), ({"mode": None}, "mode"), ([], "$")):
            with self.subTest(bad=bad):
                self.assertEqual(self.request("POST", "/blacklist/mode", bad), (400, {"error": "invalid_payload", "path": path}))

        file.chmod(0o644)
        self.assertEqual(allow("DELETE", "bundle_ids", "x.Code"), (200, {"removed": True}))
        self.assertEqual(allow("DELETE", "bundle_ids", "x.Code"), (200, {"removed": False}))
        support.assert_private(self, file)
        self.beat(self.now + 30, "Code", "标题")
        self.assertEqual(last(), "<hidden>")
        self.assertEqual(self.request("POST", "/blacklist/mode", {"mode": "deny"}), (200, {"mode": "deny"}))
        self.assertIn("Notes", [e["data"].get("app") for e in self.server.attention.events("window")])
        self.assertEqual(self.request("POST", "/blacklist/mode", {"mode": "deny"}, token=HOOK)[0], 401)
        attention, self.server.attention = self.server.attention, None
        try:
            self.assertEqual(self.request("POST", "/blacklist/mode", {"mode": "allow"}), (503, {"error": "no_attention"}))
        finally:
            self.server.attention = attention

    def test_restoring_default_entries_stops_waiting_work_on_what_they_hide(self):
        from character.judge import Judge
        code = {"window_id": 2, "app": "Code", "bundle_id": "x.Code"}
        vault = {"window_id": 3, "app": "1Password", "bundle_id": "com.1password.1password"}
        log, described, forgotten, restored = Path(self.tmp.name) / "judge.jsonl", [], [], []

        class Backend:  # the model: while it judges, the user restores the default entries
            name = "fixture"

            def answer(_, state, questions, valid):
                restored.append(self.request("POST", "/blacklist/defaults"))
                return [{"id": "speak", "value": True, "prob": 0.9}]

        self.server.proactive = SimpleNamespace(judge=Judge(Backend(), log, clock=self.server.clock))
        self.server.character_agent = SimpleNamespace(close=lambda: None, observations=SimpleNamespace(
            forget_hidden=lambda hides, delete_existing, summaries=(): forgotten.append((hides, delete_existing))))
        self.server.capture.vision = SimpleNamespace(describe=lambda png, user: described.append(png) or "窗口")
        question = [{"id": "speak", "type": "yes_no", "text": "speak?"}]

        def waiting_work(window):
            """A capture of window waits for its image while a judgment of window runs; the judgment's id if kept, and
            what the waiting capture's image got."""
            self.server.capture.focus = lambda: window
            status, request = self.server.look()
            self.assertEqual(status, 202)
            judged = self.server.proactive.judge.ask({"now": window}, question)
            kept = [row for row in map(json.loads, log.read_text(encoding="utf-8").splitlines())
                    if row["judge_id"] == judged["judge_id"]]
            return kept, self.server.capture.image(request["request_id"], window["window_id"], b"png")[0]

        kept, image = waiting_work(code)  # nothing to restore: the work goes on as asked
        self.assertEqual((restored.pop(), len(kept), image, forgotten), ((200, {"added": 0}), 1, 202, []))
        self.assertTrue(support.wait_for(lambda: described == [b"png"], timeout=2.0))

        for entry in ({"field": "bundle_ids", "value": vault["bundle_id"]}, {"field": "app_names", "value": vault["app"]}):
            self.assertEqual(self.request("DELETE", "/blacklist", entry), (200, {"removed": True}))
        kept, image = waiting_work(vault)
        self.assertEqual((restored.pop(), kept, image), ((200, {"added": 2}), [], 404))
        self.assertEqual(described, [b"png"])
        [(hides, delete_existing)] = forgotten
        self.assertEqual((hides(vault), hides({"app": "1PASSWORD"}), hides(code), delete_existing), (True, True, False, False))


class ContextEditTest(FeedServerCase):
    """Context writes: clear one context item, correct the activity, and the line that used either ends."""
    request = SayTest.request
    say = SayTest.say
    lines_until_final = SayTest.lines_until_final
    browser = AttentionServerTest.browser
    def setUp(self):
        super().setUp()
        state = Path(self.tmp.name)
        self.now = time.time()
        clock = lambda: self.now  # noqa: E731
        self.server.clock = clock
        self.server.attention = AttentionStore(state / "attention.sqlite", Blacklist(support.deny_blacklist(state / "blacklist.json")),
                                               clock=clock)
        self.addCleanup(self.server.attention.close)
        self.server.share_page_text = True

    def clear(self, kind, token=UI):
        return self.request("DELETE", f"/context/items/{kind}", token=token)

    def test_clearing_what_the_live_line_used_cancels_it(self):
        self.server.speech = FakeRelay()
        self.browser({"type": "page", "ts": self.now, "url_host": "github.com", "title": "PR", "text": "页面正文"})
        self.browser({"type": "heartbeat", "ts": self.now, "url_host": "github.com", "title": "PR"})
        self.server.mouth = FakeMouth(["[intent:explain]一"] + ["二"] * 50, delay=0.05)
        conn, response = self.open_feed()
        self.start_line("说个长的")
        self.assertEqual(self.next_event(response)["event"], "turn_accepted")
        self.next_event(response)
        self.assertEqual(self.clear("page"), (200, {"type": "page", "cleared": True, "cancelled_line": True}))
        events = self.lines_until_final(response)
        conn.close()
        self.assertEqual((events[-1]["cancelled"], events[-1]["error"]), (True, "context_cleared"))
        self.assertLess(len(events), 40)
        self.assertIn(("cancel", "client_cancel", True), self.server.speech.calls)
        # Control: the line used no selection, so clearing one cuts nothing.
        self.server.mouth = FakeMouth(["[intent:explain]一"] + ["二"] * 10, delay=0.05)
        conn, response = self.open_feed()
        self.start_line("再说一个")
        self.assertEqual(self.next_event(response)["event"], "turn_accepted")
        self.next_event(response)
        self.assertEqual(self.clear("selection"),
                         (200, {"type": "selection", "cleared": False, "cancelled_line": False}))
        events = self.lines_until_final(response)
        conn.close()
        self.assertEqual((events[-1]["cancelled"], events[-1]["error"]), (False, None))
        self.assertEqual("".join(e["text_delta"] for e in events), "二" * 10)  # past the first, read above

    def test_deleting_what_she_saw_cancels_the_live_line_that_used_it(self):
        self.server.speech = FakeRelay()
        for path in ("/attention", "/observation?range=15m"):
            with self.subTest(path=path):
                self.browser({"type": "page", "ts": self.now, "url_host": "github.com", "title": "PR", "text": "页面正文"})
                self.browser({"type": "heartbeat", "ts": self.now, "url_host": "github.com", "title": "PR"})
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
                deadline = time.monotonic() + support.HANG
                while self.server._live_lines and time.monotonic() < deadline:
                    time.sleep(0.01)


if __name__ == "__main__":
    unittest.main()
