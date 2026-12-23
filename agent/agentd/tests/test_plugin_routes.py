"""Plug-in checks at the HTTP boundary, including requests that stay available."""
import io
import json
from pathlib import Path
import re
import sys
import tempfile
import unittest
from unittest.mock import patch
from urllib.parse import quote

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
from route_registry import PLUGIN_PREFIXES, PLUGINS, REGISTRY


# A minimal request each user_data route answers with its own handler.
QUERIES = {"DELETE /memory": "?scope=all", "DELETE /memory/facts/:fact_id": "?expected_version=1&cascade=",
           "DELETE /observation": "?range=15m", "GET /history": "?character=aster&q=" + quote("乌龙茶")}
BODIES = {"POST /memory/facts": {"text": "喜欢乌龙茶"}, "POST /memory/facts/:fact_id/confirm": {"expected_version": 1},
          "POST /memory/facts/:fact_id/reject": {"expected_version": 1}, "PUT /memory/paused": {"paused": True},
          "PUT /memory/facts/:fact_id/locked": {"locked": True},
          "PATCH /memory/facts/:fact_id": {"text": "喜欢红茶", "expected_version": 1},
          "PATCH /memory/tasks/:task_id": {"expected_revision": 0, "title": "整理笔记"}}
# A value for each path parameter that its route's pattern takes; others take 32 zeros.
VALUES = {"motion_id": "gm-0123456789abcdef", "clip_id": "mc-0123456789abcdef", "session_id": "own:" + "0" * 12,
          "request_id": "0" * 12, "source_id": "obs-" + "0" * 32, "brief_id": "daily-2026-12-22",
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
            support.give_stores(self, server)
        server.server_port = 48810
        self.server = server
        self.addCleanup(server.server_close)

    def test_with_every_plugin_off_the_user_still_reads_and_deletes_what_she_stored(self):
        # A misspelled prefix would leave its routes answering with the plug-in off.
        guarded = {prefix for route in REGISTRY for prefix in PLUGIN_PREFIXES if tuple(PLUGIN_PREFIXES[prefix]) == route.plugins
                   and (key(route).split(" ", 1)[1] + "/").startswith(prefix + "/")}
        self.assertEqual(guarded, set(PLUGIN_PREFIXES))
        self.assertEqual({plugin for route in REGISTRY for plugin in route.plugins},
                         {entry["id"] for entry in PLUGINS if entry["agentd"]["routes"]})
        server = self.server
        tmp = self.enterContext(tempfile.TemporaryDirectory(ignore_cleanup_errors=sys.platform == "win32"))
        db = open_store(Path(tmp) / "agentd.sqlite")
        self.addCleanup(db.close)
        server.memory = Memory(db)  # the store alone: no plug-in's object is built
        # The daemon builds the performer whatever motion generation is: off, it plays the game's motions.
        server.motion = Performer(MotionSettings(Path(tmp), MemorySecrets()), server.registry.publish_event,
                                  lambda: None, Path(tmp) / "motion-cache", offer=lambda spec: (True, None))
        server.events_token, server.integration_token = "events", "integration"
        history = server.history = History(db, lock=server.memory.lock, character_id=None)
        self.enterContext(patch.dict(plugins.resolved, dict.fromkeys(plugins.DEFAULTS, False)))
        for route in REGISTRY:
            path, name = concrete(route)
            with self.subTest(route=name):
                if route.user_data:
                    # One stored fact and one chat turn before each request: a clearing route took them.
                    if not server.memory.active():
                        server.memory.add("喜欢乌龙茶", "asserted_by_user", manual=True)
                    if not history.page()[0]:
                        history.record(turn_id="turn-oolong", source="text", character_id="aster", persona_revision="1",
                                       user_text="我喜欢乌龙茶", reply="记下了", state="completed", started_at=1)
                    if name == "DELETE /memory/facts/:fact_id":
                        fact_id = server.memory.add("养了一只橘猫", "asserted_by_user", manual=True)
                        path = f"/memory/facts/{fact_id}"
                    status, body = request(server, route.method, path + QUERIES.get(name, ""), BODIES.get(name))
                    # Answered by its own handler: done, or the item it names is not stored.
                    self.assertTrue(status < 300 or status == 404 and body.get("error") != "not_found", (status, body))
                    if name in ("GET /memory/export", "GET /memory"):
                        self.assertIn("喜欢乌龙茶", [fact["text"] for fact in body["facts"]])
                    elif name == "GET /history":
                        self.assertIn("turn-oolong", [turn["turn_id"] for turn in body["turns"]])
                    elif name == "DELETE /memory/facts/:fact_id":
                        self.assertEqual(status, 200)
                        self.assertNotIn(fact_id, [fact["fact_id"] for fact in server.memory.active()])
                    elif name == "DELETE /memory":
                        self.assertEqual((server.memory.active(), history.page()[0]), ([], []))
                elif route.plugins:
                    status, body = request(server, route.method, path, token=getattr(server, route.tokens[0]))
                    self.assertEqual((status, body["error"]), (409, "plugin_off"))

    def test_screen_selection_cannot_enter_chat_while_reading_is_off(self):
        self.assertEqual(request(self.server, "POST", "/say", {"text": "explain", "quote": {"text": "selection"}}),
                         (409, {"error": "plugin_off", "plugin": "screen_reading"}))

    def test_one_shot_reply_reaches_chat_without_background_capture(self):
        server = self.server
        with tempfile.TemporaryDirectory() as tmp, patch.dict(plugins.resolved, screen_reading=True):
            server.capture = CaptureManager(server.feed, Blacklist(support.deny_blacklist(Path(tmp) / "blacklist")),
                                            lambda: None, support.budget_store(self), share_text=True)
            status, opened = server.look({"window_id": 7})
            self.assertEqual(status, 202)
            body = {"window_id": 7, "app": "Editor", "text": "selected window", "source": "ax"}
            self.assertFalse(request(server, "POST", "/context/text", body)[1]["accepted"])
            status, reply = request(server, "POST", "/context/text", {**body, "request_id": opened["request_id"]})
            self.assertEqual((status, reply), (202, {"accepted": True}))
            self.assertIn("selected window", server._attention_context(look=opened["request_id"]))
