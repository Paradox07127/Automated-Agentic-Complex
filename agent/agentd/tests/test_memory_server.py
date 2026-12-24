"""User fact memory in the server: facts are remembered, paused, edited and cleared over HTTP; a turn built on a changed fact
is cut or taken back."""
from contextlib import closing
import datetime
import json
import os
from pathlib import Path
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from daemon.line import Message  # noqa: E402
from observation.attention import AttentionStore  # noqa: E402
from brain.characters import Repository  # noqa: E402
from character_library import Library  # noqa: E402
from observation.blacklist import Blacklist  # noqa: E402
from support import HANG, add_episode, give_stores, pack, wait_for  # noqa: E402
from personal.episodes import Episodes  # noqa: E402
from personal.history import PAGE_MAX, History  # noqa: E402
from personal.memory import Memory  # noqa: E402
from infra.store import open_store  # noqa: E402
from motion.performer import TRIED_DIR  # noqa: E402
import test_server  # noqa: E402
from test_server import EVENTS, FakeRelay, Script, ScriptedMouth  # noqa: E402
from test_character_library import text_fixture  # noqa: E402

REPLY = ["[intent:greet]你来了", "，管理员。"]
CAT = "我养了一只橘猫，记得吗"  # selects the fact 我养了一只橘猫


def history_rows(history):
    """Every history row as stored, oldest first."""
    return history.page(limit=PAGE_MAX, model=True)[0][::-1]


class MemoryServerCase(test_server.FeedServerCase):
    request, lines_until_final = test_server.SayTest.request, test_server.SayTest.lines_until_final

    def setUp(self):
        super().setUp()
        self.data = tempfile.TemporaryDirectory(ignore_cleanup_errors=sys.platform == "win32")
        self.addCleanup(self.data.cleanup)
        self.db = Path(self.data.name) / "agentd.sqlite"
        give_stores(self, self.server, self.data.name)
        self.memory = self.server.memory
        self.server.events_token = EVENTS
        self.server.speech = FakeRelay()
        self.use_mouth(REPLY)

    def use_mouth(self, chunks, delay=0.0):
        self.fake = Script(chunks, delay)
        self.server.mouth = ScriptedMouth(self.fake, memory=self.memory)

    def line(self, text):
        conn, response = self.open_feed()
        status, body = self.request("POST", "/say", {"text": text})
        self.assertEqual(status, 202)
        events = self.lines_until_final(response)
        conn.close()
        self.assertTrue(wait_for(lambda: not self.server._live_lines))
        return body, events

    def facts(self):
        status, body = self.request("GET", "/memory")
        self.assertEqual(status, 200)
        return body["facts"]

    def row(self, line_id):
        [row] = [r for r in history_rows(History(open_store(self.db), character_id="birch")) if r["turn_id"] == line_id]
        return row

    def in_window(self, text):
        return any(user["content"] == text for _, (user, _) in self.server.window())

    def traced(self, line_id):
        """(kind, event, text) of each stored trace event of line_id's turn."""
        self.server.trace.flush()
        return self.server.activity_db.execute("SELECT kind, event, text FROM trace_events WHERE turn_id = ? ORDER BY id",
                                           (line_id,)).fetchall()

    def assertForgotten(self, line_id, count):
        rows = self.traced(line_id)
        self.assertEqual(len(rows), count)
        self.assertEqual([text for *_, text in rows], [None] * count)
        self.assertFalse([event for _, event, _ in rows if "猫" in event])


class BlacklistTest(MemoryServerCase):
    def setUp(self):
        super().setUp()
        root = Path(self.data.name)
        self.server.attention = AttentionStore(root / "attention.sqlite", Blacklist(root / "blacklist.json"))
        self.addCleanup(self.server.attention.close)

    def test_a_name_from_the_start_menu_hides_its_program_too(self):
        with patch("api.observation.start_menu_programs", lambda name: ["code.exe"] if name == "Editor" else []):
            self.assertEqual(self.request("POST", "/blacklist", {"field": "app_names", "value": "Editor", "delete_existing": False})[0], 200)
            self.assertEqual(self.request("POST", "/blacklist", {"field": "app_names", "value": "Notes", "delete_existing": False})[0], 200)
        blacklist = self.server.attention.blacklist
        self.assertTrue(blacklist.hides({"app": "Visual Studio Code", "bundle_id": "code.exe"}))
        self.assertEqual(blacklist.data["app_names"][-2:], ["Editor", "Notes"])
        self.assertEqual(blacklist.data["bundle_ids"][-1], "code.exe")


class RememberTest(MemoryServerCase):
    def test_a_plug_in_action_leaves_no_row_and_no_words_in_the_trace(self):
        said = "nomem-marker-7c1f今天好累"
        conn, response = self.open_feed()
        status, body = self.server.say(Message(said, remember=False))
        self.assertEqual(status, 202)
        self.lines_until_final(response)
        conn.close()
        self.assertTrue(wait_for(lambda: not self.server._live_lines))
        self.assertEqual(self.server.history.page()[0], [])
        self.server.trace.flush()
        rows = self.server.activity_db.execute("SELECT kind, event, text FROM trace_events").fetchall()
        self.assertIn("input.received", [kind for kind, *_ in rows])
        self.assertIn("line.parsed", [kind for kind, *_ in rows])
        stored = json.dumps([[json.loads(event), text] for _, event, text in rows], ensure_ascii=False)
        for words in ("nomem", "今天好累", "管理员"):
            self.assertNotIn(words, stored)
        self.line("再说一句")
        self.assertEqual([t["user_text"] for t in self.server.history.page()[0]], ["再说一句"])


class ManualFactTest(MemoryServerCase):
    def test_stale_fact_mutations_are_rejected(self):
        _, created = self.request('POST', '/memory/facts', {'text':'original'})
        path = '/memory/facts/' + created['fact_id']
        self.assertEqual(self.request('PATCH', path, {'text':'latest','expected_version':1})[0], 200)
        for method, target, body in [('PATCH',path,{'text':'stale','expected_version':1}),
                ('DELETE',path+'?expected_version=1',None)]:
            self.assertEqual(self.request(method,target,body), (409, {'error':'version_conflict','current_version':2}))
        self.assertEqual(self.request('PATCH',path,{'text':'unversioned'})[0], 400)
        self.assertEqual(self.request('DELETE',path)[0], 400)

    def test_a_fact_added_in_a_character_view_belongs_to_that_character(self):
        def view(owner):
            return {f["text"] for f in self.request("GET", "/memory?owner=" + owner)[1]["facts"]}
        self.assertEqual(self.request("POST", "/memory/facts", {"text": "只给她", "owner": "character:birch"})[0], 201)
        self.assertEqual(self.request("POST", "/memory/facts", {"text": "大家都知道"})[0], 201)
        self.assertEqual(view("character%3Abirch"), {"只给她"})
        self.assertEqual(view("character%3Aaster"), set())
        self.assertEqual(view("shared"), {"大家都知道"})
        for owner in ("character:nobody", "character:", "birch", "shared", "character:Birch", 7):
            self.assertEqual(self.request("POST", "/memory/facts", {"text": "x", "owner": owner})[0], 400, owner)
        self.assertNotIn("x", {f["text"] for f in self.facts()})


class ChangedSourceTest(MemoryServerCase):
    SAID = (CAT, "我养了一只橘猫，再说一句")

    def said(self):
        """A fact and the lines of the two turns that said it."""
        fact_id = self.memory.add("我养了一只橘猫", "asserted_by_user")
        self.use_mouth(["[intent:greet]你养了一只橘猫", "啊。"])
        return fact_id, [self.line(text)[0]["line_id"] for text in self.SAID]

    def assertSaid(self, lines):
        self.assertEqual([(row["state"], row["user_text"]) for row in map(self.row, lines)],
                         [("completed", text) for text in self.SAID])
        self.assertEqual([self.in_window(text) for text in self.SAID], [True, True])

    def test_deleting_a_fact_leaves_every_turn_that_said_it(self):
        fact_id, lines = self.said()
        self.assertEqual(self.request("DELETE", f"/memory/facts/{fact_id}?expected_version=1"), (200, {"deleted": True}))
        self.assertSaid(lines)
        self.assertEqual(self.facts(), [])

    def test_clearing_the_memories_leaves_the_conversation(self):
        _, lines = self.said()
        self.assertEqual(self.request("DELETE", "/memory?scope=facts"), (200, {"facts_deleted": 1}))
        self.assertSaid(lines)

    def test_the_turns_that_said_a_fact_that_went_with_what_was_seen_leave_no_words_on_the_disk(self):
        fact_id, lines = self.said()
        self.memory.delete(fact_id)
        self.server._memories_changed([fact_id])
        for row in map(self.row, lines):
            self.assertEqual((row["state"], row["user_text"], row["reply"], row["raw_reply"]), ("cancelled", "", "", None))
        self.assertEqual([self.in_window(text) for text in self.SAID], [False, False])
        self.assertEqual([path.name for path in Path(self.data.name).rglob("*.sqlite*") if "你养了一只橘猫".encode() in path.read_bytes()], [])

    def test_with_chat_off_the_cleared_history_still_takes_the_stored_turns(self):
        self.said()
        self.server.history = History(self.memory.db, character_id=None)  # as agentd starts with chat off
        self.server.mouth = None
        self.assertEqual(self.request("DELETE", "/memory?scope=history"), (200, {"facts_deleted": 0}))
        with closing(open_store(self.db)) as db:
            self.assertEqual(history_rows(History(db, character_id=None)), [])

    def test_correcting_a_fact_leaves_every_turn_that_said_it(self):
        fact_id, lines = self.said()
        self.assertEqual(self.request("PATCH", f"/memory/facts/{fact_id}", {"expected_version": 1, "text": "我养了一只狗"}),
                         (200, {"version": 2}))
        self.assertSaid(lines)


class ForgetCharacterTest(MemoryServerCase):
    """Deleting what only a character remembers, before her package goes."""
    route = "/memory?scope=character&character=shared"

    def setUp(self):
        super().setUp()
        self.server.state_dir = root = Path(self.data.name)
        self.library = Library(root / "library")
        text_fixture(root / "shared", "shared")
        self.library.install(pack(root / "shared"))
        self.server.characters = Repository(self.library.root / "current.json")
        for cid in ("shared", "aster"):
            (root / TRIED_DIR / cid / "sha" / "m1").mkdir(parents=True)
        for ident, owner, kind in (("private", "shared", "fact"), ("nickname", "shared", "name"), ("aster", "aster", "fact"),
                                   ("global", None, "fact")):
            with self.memory.lock:
                self.memory._insert(ident, 1, kind, ident, "asserted_by_user", "[]", None, owner=owner, by="user")
                self.memory.db.commit()

    def left(self):
        """(the facts, the characters with tried motions)"""
        return {f["fact_id"] for f in self.facts()}, {path.name for path in (self.server.state_dir / TRIED_DIR).iterdir()}

    ALL = {"private", "nickname", "aster", "global"}, {"shared", "aster"}
    HERS_GONE = {"aster", "global"}, {"aster"}

    def test_what_only_she_remembers_goes_and_all_else_stays(self):
        self.assertEqual(self.request("DELETE", self.route), (200, {"facts_deleted": 2}))
        self.assertEqual(self.left(), self.HERS_GONE)

    def test_the_character_on_the_desktop_keeps_her_memories_unless_her_package_is_damaged(self):
        root = self.server.state_dir
        text_fixture(root / "other", "other")
        self.library.install(pack(root / "other"))
        self.server.character = "shared"
        self.assertEqual(self.request("DELETE", self.route), (409, {"error": "character_changed"}))
        self.assertEqual(self.left(), self.ALL)
        self.server.characters.package("shared").path.write_bytes(b"damaged")  # nothing to switch away from her with
        self.assertEqual(self.request("DELETE", self.route)[0], 200)
        self.assertEqual(self.left(), self.HERS_GONE)

    def test_the_only_character_loses_her_memories_while_on_the_desktop(self):
        self.server.character = "shared"
        self.assertEqual(self.request("DELETE", self.route)[0], 200)
        self.assertEqual(self.left(), self.HERS_GONE)

    def test_a_deletion_that_failed_while_the_work_that_read_them_was_stopped_is_done_whole_the_next_time(self):
        for route, facts in ((self.route, {"private", "nickname"}), ("/memory/facts/aster?expected_version=1", {"aster"}),
                             ("/memory?scope=facts", {"global"})):
            with self.subTest(route), patch.object(self.server.character_agent, "forget_facts", side_effect=[RuntimeError("disk"), None]) as stop:
                before = self.left()[0]
                with patch("sys.stderr"):
                    self.assertEqual(self.request("DELETE", route)[0], 500)
                self.assertEqual(self.left()[0], before)
                self.assertEqual(self.request("DELETE", route)[0], 200)
                self.assertEqual((self.left()[0], stop.call_args.args[0]), (before - facts, facts))

    def test_a_store_that_is_not_open_stops_it_before_anything_is_deleted(self):
        with patch.object(self.server, "memory", None):
            self.assertEqual(self.request("DELETE", self.route)[0], 503)
        self.assertEqual(self.left(), self.ALL)

    def record(self, stage="facts", state_dir=None):
        folder = self.library.root / ".uninstall-cleanup"
        folder.mkdir(exist_ok=True)
        path = folder / "character-shared.json"
        path.write_text(json.dumps({"intent": "0", "stage": stage, "imports": True, "state_dir":
                                    os.path.normcase(str(state_dir or self.server.state_dir.resolve()))}), encoding="utf-8")
        return path

    def test_a_removal_an_earlier_version_left_half_done_is_finished_at_the_next_start(self):
        record = self.record()
        self.server.finish_removals()  # she is in the library again: her memories are hers
        self.assertEqual((self.left(), record.exists()), (self.ALL, False))
        self.library.remove("shared")
        record = self.record(state_dir=self.server.state_dir / "another")
        self.server.finish_removals()
        self.assertEqual((self.left(), record.exists()), (self.ALL, True))
        catalog = self.library.root / "current.json"
        kept, record = catalog.read_bytes(), self.record()
        catalog.write_text("{", encoding="utf-8")
        self.server.finish_removals()  # a damaged catalog does not say that she is gone
        self.assertEqual((self.left(), record.exists()), (self.ALL, True))
        catalog.write_bytes(kept)
        self.server.finish_removals()
        self.assertEqual((self.left(), record.parent.exists()), (self.HERS_GONE, False))

    def test_private_archive_and_shared_archive_name_different_rows_for_installed_role(self):
        for endpoint in ('/memory', '/memory/export'):
            status, private = self.request('GET', endpoint + '?owner=character%3Ashared')
            self.assertEqual((status, {f['fact_id'] for f in private['facts']}), (200, {'private', 'nickname'}))
            status, shared = self.request('GET', endpoint + '?owner=shared')
            self.assertEqual((status, {f['fact_id'] for f in shared['facts']}), (200, {'global'}))
        for query in ("scope=character", "scope=character&character=Shared", "scope=character&character=shared&owner=shared"):
            self.assertEqual(self.request('DELETE', "/memory?" + query)[0], 400, query)
        self.assertEqual(self.left(), self.ALL)
        # The archive's own clearing takes the facts and leaves the rest of her.
        self.assertEqual(self.request('DELETE', '/memory?scope=character_facts&character=shared'), (200, {'facts_deleted': 1}))
        self.assertEqual(self.left(), ({"nickname", "aster", "global"}, self.ALL[1]))


class DerivedFactsTest(MemoryServerCase):
    """A fact consolidated from episodes goes with any one of them, on every path that deletes episodes."""

    def setUp(self):
        super().setUp()
        self.now = float(round(time.time()))
        clock = lambda: self.now  # noqa: E731
        self.server.clock = clock
        self.server.speech = None
        self.server.memory = self.memory = Memory(open_store(self.db), clock=clock)
        self.server.attention = AttentionStore(Path(self.data.name) / "attention.sqlite",
                                               Blacklist(Path(self.data.name) / "blacklist.json"), clock=clock)
        self.addCleanup(self.server.attention.close)
        self.server.episodes = self.episodes = Episodes(open_store(self.db), clock=clock)
        self.server.share_screen_text = True  # a turn carries an observed fact only with window_text

    def episode(self, start, app="Code"):
        """A new episode's evidence string."""
        row_id = add_episode(self.episodes, start, start + 600, "写代码", "你在写代码。", [{"subject": "写代码"}],
                             requires=["window_text"], apps=[app])
        return f"episode:{row_id}@{datetime.date.fromtimestamp(start).isoformat()}"

    def derive(self, evidence, kept):
        """Two days ago: two facts from evidence and one from kept; then a line says the first again.
        ({the two}, kept fact, line_id, its trace event count)."""
        self.now -= 2 * 86400
        facts = {self.memory.add("我养了一只橘猫", "inferred_hypothesis", evidence=evidence),
                 self.memory.add("可能常在晚上写代码", "inferred_hypothesis", evidence=evidence)}
        other = self.memory.add("在写 agentd", "observed_context", evidence=kept)
        self.now += 2 * 86400
        self.use_mouth(["[intent:greet]你养了一只橘猫", "啊。"])
        said, _ = self.line(CAT)
        return facts, other, said["line_id"], len(self.traced(said["line_id"]))

    def deleted(self):
        return {i["data"]["fact_id"] for i in self.server.feed.since(0)
                if i["event"] == "memory" and i["data"]["action"] == "deleted"}

    def assertDerivedGone(self, facts, other, line_id, count):
        self.assertEqual([f["fact_id"] for f in self.memory.active()], [other])
        rows = open_store(self.db).execute("SELECT text, state FROM facts WHERE fact_id IN (?, ?)",
                                           tuple(facts)).fetchall()
        self.assertEqual(rows, [(None, "deleted")] * 2)
        self.assertEqual(self.deleted(), facts)
        row = self.row(line_id)
        self.assertEqual((row["state"], row["user_text"], row["reply"]), ("cancelled", "", ""))
        self.assertFalse(self.in_window(CAT))
        self.assertForgotten(line_id, count)

    def test_delete_observation_keeps_the_facts_of_other_episodes(self):
        old = self.episode(self.now - 3 * 86400)
        self.episode(self.now - 1200)
        facts, other, _, _ = self.derive([old], [old])
        status, body = self.request("DELETE", "/observation?range=1h")
        self.assertEqual((status, body["episodes"], body["facts"]), (200, 1, 0))
        self.assertEqual({f["fact_id"] for f in self.memory.active()}, facts | {other})
        self.assertEqual(self.deleted(), set())

    def test_blacklisting_an_app_takes_the_facts_of_its_episodes(self):
        kept = self.episode(self.now - 1800)
        facts, other, line_id, count = self.derive([self.episode(self.now - 1200, app="x.Marker")], [kept])
        body = {"field": "bundle_ids", "value": "x.Marker", "delete_existing": True}
        self.assertEqual(self.request("POST", "/blacklist", body)[0], 200)
        self.assertEqual(len(self.episodes.between(0, self.now)), 1)
        self.assertDerivedGone(facts, other, line_id, count)

    def test_a_revocation_a_line_notices_under_the_mouth_lock_does_not_hang(self):
        config = Path(self.data.name) / "config.json"
        config.write_text(json.dumps({"share_screen_text": True}), encoding="utf-8")
        self.server.share_screen_text, self.server.privacy_config = True, str(config)
        self.server.sync_privacy()
        facts, other, line_id, count = self.derive([self.episode(self.now - 1200)], ["obs-1"])
        config.write_text(json.dumps({"share_screen_text": False}), encoding="utf-8")
        with self.server._mouth_lock:  # a line holds it while it reads its context (Line.deliver)
            noticed = threading.Thread(target=self.server.sync_privacy, daemon=True)
            noticed.start()
            noticed.join(HANG)
            self.assertFalse(noticed.is_alive())
            self.assertEqual(self.deleted(), facts)  # the facts go at once; the turns that said them once it is free
        self.assertTrue(wait_for(lambda: not self.in_window(CAT)))
        self.assertDerivedGone(facts, other, line_id, count)

    def test_a_fact_is_deleted_or_edited_alone(self):
        shared = self.episode(self.now - 1800)
        first, second, third = (self.memory.add(text, "inferred_hypothesis", evidence=[shared])
                                for text in ("我养了一只橘猫", "可能常在晚上写代码", "周末去爬山"))
        self.assertEqual(self.request("DELETE", f"/memory/facts/{first}?expected_version=1"), (200, {"deleted": True}))
        self.assertEqual(self.request("PATCH", f"/memory/facts/{second}", {"expected_version": 1, "text": "早上写代码"}),
                         (200, {"version": 2}))
        self.assertEqual({(f["fact_id"], f["text"]) for f in self.facts()}, {(second, "早上写代码"), (third, "周末去爬山")})
        self.assertEqual([thread["subject"] for episode in self.episodes.between(0, self.now) for thread in episode["threads"]],
                         ["写代码"])

    def test_clearing_one_owner_keeps_the_others_facts_on_a_shared_episode(self):
        shared, own = self.episode(self.now - 1800), self.episode(self.now - 1200)
        mine = self.server.character
        with self.memory.lock:
            for fact_id, owner, evidence in (("mine", mine, [shared]), ("mine-alone", mine, [own]),
                                             ("theirs", "other", [shared]), ("common", None, [shared])):
                self.memory._insert(fact_id, 1, "fact", fact_id + " 的事", "inferred_hypothesis", json.dumps(evidence),
                                    None, owner=owner, by="pipeline")
            self.memory.db.commit()
        self.assertEqual(self.request("DELETE", f"/memory?scope=facts&owner={mine}"),
                         (200, {"facts_deleted": 2}))
        self.assertEqual({f["fact_id"] for f in self.facts()}, {"theirs", "common"})
        self.assertEqual(self.deleted(), set())  # no other fact is retracted along with them
        self.assertEqual(len(self.episodes.between(0, self.now)), 2)  # what was seen stays: only the memories were named


if __name__ == "__main__":
    unittest.main()
