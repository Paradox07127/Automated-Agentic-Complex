"""Plug-in checks at the HTTP boundary, including requests that stay available."""
import io
import json
from pathlib import Path
import re
import sys
import tempfile
import unittest
from unittest.mock import patch

import support
from api.handler import Handler
from daemon.agentd_server import AgentdServer
from infra import plugins
from infra.secrets import MemorySecrets
from infra.store import open_store
from motion.performer import Performer
from motion.settings import MotionSettings
from observation.blacklist import Blacklist
from observation.capture import CaptureManager
from personal.history import History
from personal.memory import Memory
from route_registry import REGISTRY


LIVE = "reads what runs now, not what the user stored"
SETTINGS = "the plug-in's own settings, credentials or engine files, not the user's data"
RUNS = "the model's run records, which stay with the work that made them"
COMPUTED = "computed on each read from stores the plug-in keeps, not a stored row"
INVALIDATES = "the read prunes and invalidates stale briefs, work of the brief service"
SERVICE = "answered by the plug-in's service, which is not built while it is off"
OUTSIDE = "the outside agents' API, under its own token"
PLAYBACK = ("the renderer's host-only fetch of a motion it plays, not how the user manages her data: she reads and "
            "deletes her motions through /motions/library")
# Every GET and DELETE of a plug-in that stays with its switch, and why.
FEATURE_READS_AND_DELETES = {
    "GET /context/browser/policy": LIVE, "GET /speech": LIVE, "GET /approvals": LIVE, "GET /attention/browser": LIVE,
    "GET /sessions": LIVE, "GET /sessions/:session_id/lines": LIVE, "GET /diag/observations/:request_id": LIVE,
    "GET /mocap/health": LIVE, "GET /mocap/live/stream": LIVE, "GET /live/state": LIVE, "GET /play/blackjack": LIVE,
    "GET /observation/state": LIVE, "GET /task-understanding": LIVE, "GET /agent/interactions": LIVE,
    "GET /character/runtime": LIVE, "GET /character/models": LIVE, "GET /character/acp/agents": LIVE,
    "DELETE /context/items/:type": LIVE,
    "GET /voice/reference": SETTINGS, "GET /voice/base": SETTINGS, "GET /voice/models": SETTINGS,
    "DELETE /voice/models/:model_id": SETTINGS, "DELETE /voice/base": SETTINGS, "DELETE /voice/base/old/:version": SETTINGS,
    "GET /model/settings": SETTINGS, "GET /motion/settings": SETTINGS, "GET /mocap/settings": SETTINGS,
    "GET /proactive/settings": SETTINGS, "GET /observation/briefs/settings": SETTINGS, "GET /live/key": SETTINGS,
    "GET /blacklist": SETTINGS, "DELETE /blacklist": SETTINGS,
    "GET /memory/runs": RUNS, "GET /memory/runs/:run_id": RUNS, "GET /summary/runs": RUNS,
    "GET /episodes/:episode_id/evidence": RUNS, "GET /agent/runs": RUNS, "GET /agent/runs/:run_id/items": RUNS,
    "GET /proactive/stats": RUNS,
    "GET /day/segments": COMPUTED, "GET /brief/day": COMPUTED, "GET /brief/range": COMPUTED,
    "GET /attention/summary": COMPUTED, "GET /context/timeline/summaries": COMPUTED,
    "GET /observation/briefs": INVALIDATES, "GET /observation/briefs/:brief_id": INVALIDATES,
    "GET /observation/sources": SERVICE, "GET /observation/sources/:source_id": SERVICE, "GET /tasks": SERVICE,
    "GET /schedules": SERVICE, "DELETE /schedules/:schedule_id": SERVICE, "GET /agent/scopes": SERVICE,
    "GET /agent/goals": SERVICE, "GET /agent/jobs": SERVICE, "GET /agent/jobs/:job_id": SERVICE,
    "GET /agent/tasks": SERVICE, "GET /agent/tasks/:task_id": SERVICE, "GET /agent/tasks/:task_id/files": SERVICE,
    "GET /agent/deliveries": SERVICE, "GET /conversations": SERVICE, "GET /conversations/:conversation_id/turns": SERVICE,
    "DELETE /conversations/:conversation_id": SERVICE, "DELETE /sessions/:session_id": SERVICE,
    "GET /motions/:motion_id/meta": PLAYBACK, "GET /motions/:motion_id/tracks": PLAYBACK,
    "GET /mocap/clips/:clip_id/meta": SERVICE,
    "GET /integration/motions": OUTSIDE, "GET /integration/reminders/:request_id": OUTSIDE,
    "GET /integration/memory": OUTSIDE, "GET /integration/timeline": OUTSIDE,
}
# The user_data routes that are neither GET nor DELETE, and why each only corrects what is stored.
USER_DATA_WRITES = {
    "POST /memory/facts": "a fact the user types in: one row, which no model reads while chat is off",
    "POST /memory/facts/:fact_id/confirm": "the user confirms a stored fact: one row",
    "POST /memory/facts/:fact_id/reject": "the user rejects a stored candidate: one row",
    "PUT /memory/paused": "the user pauses or resumes memory taking: one setting row, and nothing takes memories while chat is off",
    "PUT /memory/facts/:fact_id/locked": "the user locks a stored fact or marks it quiet: one row",
    "PATCH /memory/facts/:fact_id": "the user corrects a stored fact: one row",
    "PATCH /memory/tasks/:task_id": "the user corrects a task card at its revision: one row",
}
# A minimal request each user_data route answers with its own handler.
QUERIES = {"DELETE /memory": "?scope=all", "DELETE /memory/facts/:fact_id": "?expected_version=1&cascade=",
           "DELETE /observation": "?range=15m"}
BODIES = {"POST /memory/facts": {"text": "喜欢乌龙茶"}, "POST /memory/facts/:fact_id/confirm": {"expected_version": 1},
          "POST /memory/facts/:fact_id/reject": {"expected_version": 1}, "PUT /memory/paused": {"paused": True},
          "PUT /memory/facts/:fact_id/locked": {"locked": True},
          "PATCH /memory/facts/:fact_id": {"text": "喜欢红茶", "expected_version": 1},
          "PATCH /memory/tasks/:task_id": {"expected_revision": 0, "title": "整理笔记"}}
# A value for each path parameter that its route's pattern takes; others take 32 zeros.
VALUES = {"motion_id": "gm-0123456789abcdef", "clip_id": "mc-0123456789abcdef", "session_id": "own:" + "0" * 12,
          "request_id": "0" * 12, "source_id": "obs-" + "0" * 32, "brief_id": "brief-" + "0" * 32,
          "delivery_id": "delivery-" + "0" * 32, "episode_id": "1", "item_id": "seg-1"}


def key(route):
    return f"{route.method} {route.templates[0] if route.templates else route.path}"


def concrete(route):
    """A path route matches, and its key."""
    path = re.sub(r":(\w+)", lambda m: VALUES.get(m[1], "0" * 32), key(route).split(" ", 1)[1])
    assert isinstance(route.path, str) or route.path.fullmatch(path), f"add a value its pattern takes for {key(route)}"
    return path, key(route)


def request(server, method, path, body=None, token=None):
    payload = json.dumps(body).encode() if body is not None else b""
    raw = (f"{method} {path} HTTP/1.1\r\nHost: localhost:48810\r\nAuthorization: Bearer {token or server.ui_token}\r\n"
           f"Content-Type: application/json\r\nContent-Length: {len(payload)}\r\n\r\n").encode() + payload
    handler = Handler.__new__(Handler)
    handler.server = server
    handler.rfile, handler.wfile = io.BytesIO(raw), io.BytesIO()
    handler.handle_one_request()
    headers, response = handler.wfile.getvalue().split(b"\r\n\r\n", 1)
    return int(headers.split()[1]), json.loads(response) if response else {}


class PluginRoutesTest(unittest.TestCase):
    def setUp(self):
        with patch.object(AgentdServer, "server_bind"), patch.object(AgentdServer, "server_activate"):
            server = AgentdServer(("127.0.0.1", 48810), "hook", support.UI)
        server.server_port = 48810
        self.server = server
        self.addCleanup(server.server_close)

    def test_a_plugin_off_blocks_each_of_its_routes_but_those_reading_or_deleting_what_the_user_stored(self):
        server = self.server
        tmp = self.enterContext(tempfile.TemporaryDirectory(ignore_cleanup_errors=sys.platform == "win32"))
        db = open_store(Path(tmp) / "agentd.sqlite")
        self.addCleanup(db.close)
        server.memory = Memory(db)  # the store alone: no plug-in's object is built
        # The daemon builds the performer whatever motion generation is: off, it plays the game's motions.
        server.motion = Performer(MotionSettings(Path(tmp), MemorySecrets()), server.registry.publish_event,
                                  lambda: None, Path(tmp) / "motion-cache", offer=lambda spec: (True, None))
        server.events_token, server.integration_token = "events", "integration"
        ids = list(plugins.DEFAULTS)
        owned = [route for route in REGISTRY if route.plugin or route.shared_plugins]
        data = [route for route in REGISTRY if route.user_data]
        cases = [{plugin} for plugin in ids] + [set(ids)]
        for route in data:
            self.assertTrue(route.method in ("GET", "DELETE") or key(route) in USER_DATA_WRITES,
                            f"{key(route)} changes what the user stored: give its reason in USER_DATA_WRITES")
        for route in owned:
            if route.method in ("GET", "DELETE"):
                self.assertNotEqual(route.user_data, key(route) in FEATURE_READS_AND_DELETES,
                                    f"{key(route)}: give Route user_data=True, or add it to FEATURE_READS_AND_DELETES"
                                    " with why it stays with its plug-in")
        known = {key(route) for route in REGISTRY}
        self.assertLessEqual(set(FEATURE_READS_AND_DELETES) | set(USER_DATA_WRITES), known)
        history = History(db, lock=server.memory.lock, character_id=None)
        for route in data:
            path, name = concrete(route)
            for off in cases:
                with self.subTest(route=name, off=sorted(off)), patch.dict(plugins.resolved, {p: p not in off for p in ids}):
                    # One stored fact and one chat turn before each request: a clearing route took them.
                    if not server.memory.active():
                        server.memory.add("喜欢乌龙茶", "asserted_by_user", manual=True)
                    if not history.page()[0]:
                        history.record(turn_id="turn-oolong", source="text", character_id="aster", persona_revision="1",
                                       user_text="我喜欢乌龙茶", reply="记下了", state="completed", started_at=1)
                    target = path
                    if name == "DELETE /memory/facts/:fact_id":
                        fact_id = server.memory.add("养了一只橘猫", "asserted_by_user", manual=True)
                        target = f"/memory/facts/{fact_id}"
                    status, body = request(server, route.method, target + QUERIES.get(name, ""), BODIES.get(name))
                    # Answered by its own handler: done, or the item it names is not stored.
                    self.assertTrue(status < 300 or status == 404 and body.get("error") != "not_found",
                                    f"{name} with {sorted(off)} off answered {status} {body}; "
                                    f"{len(data)} user data routes x {len(cases)} cases")
                    if name in ("GET /memory/export", "GET /memory"):
                        self.assertIn("喜欢乌龙茶", [fact["text"] for fact in body["facts"]], f"{name} with {sorted(off)} off")
                    elif name == "GET /history":
                        self.assertIn("turn-oolong", [turn["turn_id"] for turn in body["turns"]], f"{name} with {sorted(off)} off")
                    elif name == "DELETE /memory/facts/:fact_id":
                        self.assertEqual((status, body), (200, {"deleted": True}), f"{name} with {sorted(off)} off")
                        self.assertNotIn(fact_id, [fact["fact_id"] for fact in server.memory.active()])
                    elif name == "DELETE /memory":
                        self.assertGreaterEqual(body["facts_deleted"], 1, f"{name} with {sorted(off)} off")
                        self.assertGreaterEqual(body["history_deleted"], 1, f"{name} with {sorted(off)} off")
                        self.assertEqual((server.memory.active(), history.page()[0]), ([], []))
        for route in owned:
            if not route.user_data:
                path, name = concrete(route)
                token = getattr(server, route.tokens[0])
                off = {route.plugin} if route.plugin else set(route.shared_plugins)
                with self.subTest(route=name), patch.dict(plugins.resolved, {p: p not in off for p in ids}):
                    self.assertEqual(request(server, route.method, path, token=token),
                                     (409, {"error": "plugin_off", "plugin": route.plugin or route.shared_plugins[0]}),
                                     f"{sum(not r.user_data for r in owned)} routes that stay with their plug-in")

    def test_default_routes(self):
        server = self.server
        self.assertEqual(request(server, "GET", "/health")[0], 200)
        self.assertEqual(request(server, "POST", "/say", {"text": "unmute"}), (200, {"command": "unmute"}))
        server.mouth = object()
        self.assertEqual(request(server, "POST", "/interaction/tap", {}), (200, {"kind": None}))

    def test_no_character_is_a_state_not_an_error(self):
        self.server.no_character = True
        with patch.object(self.server.errors, "record") as record:
            self.assertEqual(request(self.server, "GET", "/character/state"), (409, {"error": "no_character"}))
        record.assert_not_called()

    def test_screen_selection_cannot_enter_chat_while_reading_is_off(self):
        self.assertEqual(request(self.server, "POST", "/say", {"text": "explain", "quote": {"text": "selection"}}),
                         (409, {"error": "plugin_off", "plugin": "screen_reading"}))

    def test_one_shot_reply_reaches_chat_without_background_capture(self):
        server = self.server
        with tempfile.TemporaryDirectory() as tmp, patch.dict(plugins.resolved, screen_reading=True):
            server.capture = CaptureManager(server.feed, Blacklist(support.deny_blacklist(Path(tmp) / "blacklist")),
                                            lambda: None, None, share_text=True)
            status, opened = server.look({"window_id": 7})
            self.assertEqual(status, 202)
            body = {"window_id": 7, "app": "Editor", "text": "selected window", "source": "ax"}
            self.assertFalse(request(server, "POST", "/context/text", body)[1]["accepted"])
            status, reply = request(server, "POST", "/context/text", {**body, "request_id": opened["request_id"]})
            self.assertEqual((status, reply), (202, {"accepted": True}))
            self.assertIn("selected window", server._attention_context(look=opened["request_id"]))

    def test_motion_routes_answer_only_while_their_plugin_is_on(self):
        server = self.server
        routes = {"motion_generation": (("GET", "/motion/settings"), ("PUT", "/motion/settings"), ("POST", "/motion/test"),
                                        ("POST", "/motions/try"), ("POST", "/motions/generate"),
                                        ("GET", "/motions/gm-0123456789abcdef/meta"),
                                        ("PUT", "/motions/library/gm-0123456789abcdef"),
                                        ("POST", "/motions/library/gm-0123456789abcdef/play")),
                  "motion_capture": (("GET", "/mocap/settings"), ("GET", "/mocap/health"), ("POST", "/mocap/capture"),
                                     ("GET", "/mocap/clips/mc-0123456789abcdef/keys"))}
        unbuilt = {"motion_generation": {"error": "no_motion"}, "motion_capture": {"error": "no_mocap"}}
        bodies = {"/motion/settings": {"backend": "game"}, "/motions/try": {"prompt": "wave"},
                  "/motions/generate": {"request_id": "mr-0123456789abcdef", "behavior_id": "b-turn-1", "kind": "turn",
                                        "seconds": 2, "geometry": {"yaw": 10}},
                  "/motions/library/gm-0123456789abcdef": {"kept": True}, "/mocap/capture": {"video_path": "/v.mp4"}}
        for plugin, calls in routes.items():
            for method, path in calls:
                body = None if method == "GET" else bodies.get(path, {})  # one its route's schema takes
                with self.subTest(path=path, method=method):
                    with patch.dict(plugins.resolved, {plugin: False}):
                        self.assertEqual(request(server, method, path, body), (409, {"error": "plugin_off", "plugin": plugin}))
                    with patch.dict(plugins.resolved, {plugin: True}):  # on: the route's own handler answers
                        self.assertEqual(request(server, method, path, body), (503, unbuilt[plugin]))

    def test_runtime_settings_remain_accessible_for_harness_only(self):
        server = self.server
        with patch.dict(plugins.resolved, light_ai=False, harness_bridge=True):
            self.assertEqual(request(server, "GET", "/character/runtime"),
                             (503, {"error": "character_runtime_unavailable"}))
