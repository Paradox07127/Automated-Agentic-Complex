"""The desktop's 未读 and 最近消息 (daemon.inbox, api.inbox): the routes' bodies against their schemas,
and the file that keeps them over an agentd restart only."""
import io
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from api.handler import Handler  # noqa: E402
from daemon.agentd_server import AgentdServer  # noqa: E402
from daemon.inbox import Inbox  # noqa: E402
from infra.schema import problems  # noqa: E402
import support  # noqa: E402

SCHEMAS = Path(__file__).resolve().parents[3] / "protocol" / "C6-agentd-api" / "schemas"


def announce(seq, **extra):
    return {"seq": seq, "level": "P2", "kind": "session_done", "headline": f"第 {seq} 条", "speak": False,
            "state": "progress", **extra}


class KeptTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.path = Path(tmp.name) / "inbox.json"

    def run_once(self, launch):
        inbox = Inbox(lambda event, data: None)
        inbox.keep(self.path, launch)
        return inbox

    def test_an_agentd_restart_keeps_both_a_new_launch_or_none_starts_empty(self):
        first = self.run_once("launch-1")
        first.announced(announce(1, session_id="s1"))
        first.announced(announce(2, project="p"))
        first.add_unread({"kind": "line", "id": "l1", "text": "第一句。"})
        first.read("announce-2")
        again = self.run_once("launch-1")
        view = again.view()
        self.assertEqual(view["unread"], {"count": 1, "text": "第一句。"})
        marked = [x["id"] for x in view["recent"]]
        self.assertEqual([(x["text"], x["unread"]) for x in view["recent"]], [("第 2 条", False), ("第 1 条", True)])
        self.assertTrue(all(i.startswith("announce-") and i not in ("announce-1", "announce-2") for i in marked), marked)
        # This run's feed numbers from 1 again: its announce-1 is a new entry, and a terminal of s1 takes back the old one.
        again.announced(announce(1, project="q"))
        again.announced(announce(3, session_id="s1", state="terminal"))
        self.assertEqual([x["text"] for x in again.view()["recent"]], ["第 3 条", "第 1 条", "第 2 条"])
        rows = lambda inbox: [(x["text"], x["unread"]) for x in inbox.view()["recent"]]  # noqa: E731
        self.assertEqual(rows(self.run_once("launch-1")), rows(again))
        self.assertEqual(self.run_once("launch-2").view(), {"unread": None, "recent": []})
        self.assertEqual(self.run_once("launch-2").view(), {"unread": None, "recent": []})
        self.run_once("launch-2").add_unread({"kind": "thought", "id": "t1", "text": "想到一件事。"})
        self.assertEqual(self.run_once(None).view(), {"unread": None, "recent": []})

    def test_a_file_that_cannot_be_opened_is_not_written_over_and_reset_still_deletes_it(self):
        self.run_once("launch-1").add_unread({"kind": "line", "id": "l1", "text": "第一句。"})
        saved = self.path.read_bytes()
        with patch("daemon.inbox.read_json", side_effect=PermissionError(13, "in use")):
            held = self.run_once("launch-1")
        self.assertEqual(held.view(), {"unread": None, "recent": []})
        held.add_unread({"kind": "line", "id": "l2", "text": "第二句。"})
        self.assertEqual(self.path.read_bytes(), saved)
        self.assertEqual(list(self.path.parent.iterdir()), [self.path])
        self.assertEqual(self.run_once("launch-1").view()["unread"], {"count": 1, "text": "第一句。"})
        self.assertIs(held.forget_unread(), False)  # the file it may not write still holds them
        held.clear(1)
        self.assertFalse(self.path.exists())


class RoutesTest(unittest.TestCase):
    def setUp(self):
        support.enable_plugins(self)
        with patch.object(AgentdServer, "server_bind"), patch.object(AgentdServer, "server_activate"):
            self.server = AgentdServer(("127.0.0.1", 48810), "hook-token", support.UI, events_token="events-token")
        self.server.server_port = 48810
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server._stopped.set)

    def request(self, method, path, body=None, schema=None, status=200):
        payload = b"" if body is None else json.dumps(body).encode()
        raw = (f"{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:48810\r\nAuthorization: Bearer {support.UI}\r\n"
               f"Content-Type: application/json\r\nContent-Length: {len(payload)}\r\n\r\n").encode() + payload
        handler = Handler.__new__(Handler)
        handler.server = self.server
        handler.rfile, handler.wfile = io.BytesIO(raw), io.BytesIO()
        handler.handle_one_request()
        headers, response = handler.wfile.getvalue().split(b"\r\n\r\n", 1)
        reply = json.loads(response)
        self.assertEqual(int(headers.split()[1]), status, reply)
        if schema is not None:
            self.assertEqual(list(problems(json.loads((SCHEMAS / schema).read_text(encoding="utf-8")), reply)), [])
        return reply

    def test_unread_from_the_bubble_and_the_shell_opening_the_newest(self):
        line = {"kind": "line", "id": "l1", "text": "第一句。"}
        self.request("POST", "/desktop/inbox/unread", line, "desktop-inbox.json")
        view = self.request("POST", "/desktop/inbox/unread", {"kind": "thought", "id": "t2", "text": "想到一件事。"},
                            "desktop-inbox.json")
        self.assertEqual(view["unread"], {"count": 2, "text": "想到一件事。"})
        self.assertEqual(self.request("POST", "/desktop/inbox/unread/open", schema="desktop-inbox-unread-open.json"),
                         {"item": {"kind": "thought", "id": "t2", "text": "想到一件事。"}})
        self.assertEqual(self.request("POST", "/desktop/inbox/unread", {**line, "text": ""}, status=400),
                         {"error": "invalid_payload", "path": "text"})
        self.assertEqual(self.request("GET", "/desktop/inbox", schema="desktop-inbox.json")["unread"],
                         {"count": 1, "text": "第一句。"})


if __name__ == "__main__":
    unittest.main()
