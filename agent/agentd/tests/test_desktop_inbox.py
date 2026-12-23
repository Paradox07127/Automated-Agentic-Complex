"""The desktop's 未读 and 最近消息 (daemon.inbox, api.inbox): its routes, and the file that keeps
them over an agentd restart only."""
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from daemon.agentd_server import AgentdServer  # noqa: E402
from daemon.inbox import Inbox  # noqa: E402
import support  # noqa: E402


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
        self.run_once("launch-2").add_unread({"kind": "thought", "id": "t1", "text": "想到一件事。"})
        self.assertEqual(self.run_once(None).view(), {"unread": None, "recent": []})

    def test_a_file_that_cannot_be_opened_is_not_written_over_and_reset_still_deletes_it(self):
        self.run_once("launch-1").add_unread({"kind": "line", "id": "l1", "text": "第一句。"})
        saved = self.path.read_bytes()
        with patch("infra.set_aside.read_json", side_effect=PermissionError(13, "in use")):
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
    request = support.request

    def test_unread_from_the_bubble_and_the_shell_opening_the_newest(self):
        support.enable_plugins(self)
        self.server = AgentdServer(("127.0.0.1", 0), "hook-token", support.UI)
        support.serve_in_thread(self.server)
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)
        self.request("POST", "/desktop/inbox/unread", {"kind": "line", "id": "l1", "text": "第一句。"})
        thought = {"kind": "thought", "id": "t2", "text": "想到一件事。"}
        view = self.request("POST", "/desktop/inbox/unread", thought)[1]
        self.assertEqual(view["unread"], {"count": 2, "text": "想到一件事。"})
        self.assertEqual(self.request("POST", "/desktop/inbox/unread/open"), (200, {"item": thought}))
        self.assertEqual(self.request("GET", "/desktop/inbox")[1]["unread"], {"count": 1, "text": "第一句。"})
        for version in ("0.3.0", "0.4.0"):
            view = self.request("POST", "/desktop/inbox/notice", {"id": "app-update", "text": version})[1]
        self.assertEqual([(x["id"], x["text"], x["unread"]) for x in view["recent"]], [("app-update", "0.4.0", True)])


if __name__ == "__main__":
    unittest.main()
