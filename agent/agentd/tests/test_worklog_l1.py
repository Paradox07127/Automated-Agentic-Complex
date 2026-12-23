"""Work-memory L1: closed segments get one model call each, and none for what is paused, hidden or already read."""
import datetime
import json
from pathlib import Path
import sys
import tempfile
import threading
from types import SimpleNamespace as NS
import unittest
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from character_agent.services.worklog import WorkLogService
from infra.store import open_store
from models.usage import UsageMeter
from observation.blacklist import Blacklist
from personal.worklog import WorkLog
from support import deny_blacklist

T0 = datetime.datetime(2026, 11, 4, 10, 0).timestamp()
MIN = 60


class Observations:
    """The part of ObservationService the work log reads: hook frames of the store that pass consent."""
    def __init__(self, db, lock):
        self.db, self.lock, self.character = db, lock, "aster"
        self.server = NS(consent=NS(snapshot=lambda: ({}, 0)), attention=None)  # the frames' epoch, 0
        self.count = 0

    def add(self, at, role, content, session="s1", tool=None, cwd="/Users/u/Endfield"):
        self.count += 1
        ident = f"obs-{self.count:032x}"
        metadata = {"app": "claude", "doc": cwd, "label": session, "kind": "live_hook", "role": role,
                    "subrole": tool}
        requires = ["agent_sessions"] + (["typed_text"] if role == "prompt_submit" else [])
        self.db.execute("INSERT OR IGNORE INTO observation_content VALUES(?,?,NULL,?)",
                        (ident, json.dumps(content, ensure_ascii=False), at))
        self.db.execute("INSERT INTO observation_frames VALUES(?,?,?,?,?,?,?,?,?,?,NULL)",
                        (ident, "aster", at, "input_event", session, "r1", 0, json.dumps(requires),
                         json.dumps(metadata), ident))
        self.db.commit()
        return ident

    def allowed(self, requires=()):
        return True

    def _allowed_row(self, row):
        return True

    def get(self, ident):
        row = self.db.execute("SELECT f.id,f.at,f.requires,f.metadata,c.text FROM observation_frames f"
                              " JOIN observation_content c ON c.hash=f.content_hash WHERE f.id=?", (ident,)).fetchone()
        if row is None:
            return None
        return {"id": row[0], "at": row[1], "requires": json.loads(row[2]), "metadata": json.loads(row[3]),
                "text": row[4]}


class Client:
    """SemanticService.run as the work log sees it: each run's purpose, instructions and material; replies in order."""

    def __init__(self, replies):
        self.replies, self.calls = list(replies), []

    def run(self, purpose, instructions, evidence, **_):
        material = json.dumps(evidence["material"], ensure_ascii=False)
        self.calls.append({"purpose": purpose, "system": instructions,
                           "messages": [{"content": "<material>\n" + material + "\n</material>"}]})
        reply = self.replies.pop(0)
        if isinstance(reply, Exception):
            raise reply
        try:
            value = json.loads(reply) if isinstance(reply, str) else reply
        except ValueError:
            raise ValueError("invalid_semantic_json") from None
        return {"run_id": "semantic-1", "value": value, "backend": "codex", "model": 'claude-haiku-5-5'}


def unavailable(*_args, **_kwargs):
    """A run whose test queue is not set: the kernel is busy, so the work log asks nothing more this tick."""
    raise ValueError("semantic_busy")


def summary(**fields):
    return {"title": "修 HostLink 断线重连", "goal": "断线后自动恢复会话", "goal_authority": "user_said", "did": [],
            "outcome": "swift test 通过", "status": "done", "next_steps": [],
            "task_hint": "HostLink 断线", "project": "Endfield", **fields}


class WorkLogL1Test(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.db = open_store(Path(self.tmp.name) / "agentd.sqlite")
        self.addCleanup(self.db.close)
        self.lock = threading.RLock()
        self.now = T0
        self.obs = Observations(self.db, self.lock)
        self.paused = False
        self.hidden = False
        memory = NS(db=self.db, lock=self.lock, paused=lambda: self.paused)
        self.server = NS(memory=memory, character="aster", usage=UsageMeter(self.db, clock=lambda: self.now),
                         models=None, attention=None, spatial=NS(stage=lambda: "normal"),
                         screen_paused=lambda: self.hidden)
        self.server.worklog = WorkLog(self.db, lambda: self.server.character, lock=self.lock, clock=lambda: self.now)
        controller = NS(semantic=NS(run=lambda purpose, *args, **kwargs: getattr(getattr(self.service, "client" if purpose == "worklog_fast" else "deep", None), "run", unavailable)(purpose, *args, **kwargs), reply=lambda: "zh-Hans"), server=self.server, observations=self.obs, knowledge=lambda: NS(sanitize=lambda value, part="knowledge": value))
        self.service = WorkLogService(controller, clock=lambda: self.now)

    def session(self, start=T0, session="s1"):
        prompt = self.obs.add(start, "prompt_submit", {"prompt": "请修好 HostLink 断线重连，我喜欢先写测试"}, session)
        test = self.obs.add(start + 2 * MIN, "tool_end", {"tool_input": {"command": "swift test"},
                                                          "tool_response": {"stdout": "Executed 12 tests, with 0 failures"}},
                            session, tool="Bash")
        self.obs.add(start + 3 * MIN, "prompt_submit", {"prompt": "再跑一遍"}, session)
        stop = self.obs.add(start + 5 * MIN, "stop", {"last_assistant_message": "加了指数退避重连，测试通过"}, session)
        return prompt, test, stop

    def rows(self, day="2026-11-04"):
        return self.service.log.sessions_on(day)

    def test_open_segments_wait_and_paused_memory_does_nothing(self):
        self.session()
        self.service.client = Client([])
        self.now = T0 + 10 * MIN
        self.service.tick(self.now)
        self.assertEqual(self.rows(), [])
        self.paused = True
        self.now = T0 + 30 * MIN
        self.service.tick(self.now)
        self.assertEqual(self.rows(), [])

    def test_while_she_is_hidden_nothing_is_asked_and_once_shown_the_segment_is_summarized_once(self):
        prompt, _test, _stop = self.session()
        self.service.client = Client([summary()])
        self.hidden = True
        self.now = T0 + 30 * MIN
        with self.assertNoLogs("character_agent.services.worklog", level="DEBUG"):
            self.service.tick(self.now)
        self.assertEqual(self.service.client.calls, [])
        self.hidden = False
        for self.now in (T0 + 40 * MIN, T0 + 41 * MIN):
            self.service.tick(self.now)
        self.assertEqual([c["purpose"] for c in self.service.client.calls], ["worklog_fast"])
        self.assertIn(prompt, self.service.client.calls[0]["messages"][0]["content"])
        self.assertEqual([r["state"] for r in self.rows()], ["completed"])

    def test_after_a_restart_a_completed_segment_is_not_resummarized_from_expired_text(self):
        self.session()
        self.service.client = Client([summary()])
        self.now = T0 + 30 * MIN
        self.service.tick(self.now)
        before = self.rows()
        self.assertEqual([r["state"] for r in before], ["completed"])
        # A restart forgets what was held; by then the frames' text has expired to blanks.
        self.service.held = {}
        self.db.execute("UPDATE observation_content SET text=''")
        self.db.commit()
        self.service.client = Client([summary(title="空白")])
        self.now = T0 + 24 * 3600
        self.service.tick(self.now)
        self.assertEqual(self.service.client.calls, [])
        self.assertEqual(self.rows(), before)

    def test_a_new_segment_whose_project_or_folder_the_lists_hide_is_never_sent_to_the_model(self):
        lists = Blacklist(deny_blacklist(Path(self.tmp.name) / "blacklist.json"))
        self.service.log.blacklist = lists
        self.service.client = Client([summary()])
        self.now = T0 + 30 * MIN
        # The frames' own windows pass; only the session's folder names what the user hides.
        for rule, start, session in (("Endfield", T0, "s1"), ("/Users/u/Endfield", T0 + 30 * MIN, "s2")):
            with self.subTest(rule=rule):
                lists.add("title_patterns", rule)
                self.session(start, session=session)
                self.now = start + 30 * MIN
                self.service.tick(self.now)
                self.assertEqual(self.service.client.calls, [])
                self.assertEqual(self.rows(), [])
                lists.remove("title_patterns", rule)
                self.service.held = {}
        # A rule on something else leaves them summarized.
        lists.add("title_patterns", "payroll")
        self.service.client = Client([summary(), summary()])
        self.now += MIN
        self.service.tick(self.now)
        self.assertEqual([c["purpose"] for c in self.service.client.calls], ["worklog_fast", "worklog_fast"])
        self.assertEqual([r["state"] for r in self.rows()], ["completed", "completed"])

    def test_a_row_written_from_an_earlier_row_takes_its_consents(self):
        log = self.service.log
        self.session()
        self.service.client = Client([summary(status="ongoing"), summary(title="HostLink 重连收尾")])
        self.now = T0 + 30 * MIN
        self.service.tick(self.now)
        # The next segment of the session has no prompt of its own; its material embeds the summary before it.
        self.obs.add(T0 + 40 * MIN, "tool_end", {"tool_input": {"command": "swift test"}}, tool="Bash")
        self.obs.add(T0 + 45 * MIN, "stop", {"last_assistant_message": "收尾完成"})
        self.now = T0 + 70 * MIN
        self.service.tick(self.now)
        self.assertIn('"previous": {"title": "修 HostLink 断线重连"', self.service.client.calls[1]["messages"][0]["content"])
        self.assertEqual([r["requires"] for r in self.rows()], [["agent_sessions", "typed_text"]] * 2)

        def card(title, status, requires):
            return {"project": "Endfield", "title": title, "goal": "", "goal_authority": "inferred", "status": status,
                    "status_authority": "inferred", "progress": "进展", "next_step": None, "blockers": [],
                    "first_at": T0, "last_at": T0, "requires": ["agent_sessions", requires]}
        shown = log.upsert_task(card("换 agentd 端口", "active", "window_text"))
        log.upsert_task(card("整理日志", "done", "page_text"))
        later = self.rows()[1]["id"]
        self.service.deep = Client([
            {"assign": [{"session_id": self.rows()[0]["id"], "task": shown}, {"session_id": later, "task": "new:1"}],
             "new_tasks": [{"ref": "new:1", "title": "HostLink 重连", "goal": "", "goal_authority": "inferred",
                            "project": "Endfield"}],
             "updates": [{"task_id": shown, "progress": "端口已换"}], "merge": []},
            {"headline": "修好 HostLink 断线重连", "projects": [], "open_loops": []},
            {"headline": "本周修好 HostLink", "projects": [], "open_loops": []}])
        self.assertEqual(self.service.merge_tasks(self.now), "completed")
        # Each card the round writes was written from the cards and done titles it was shown too.
        everything = ["agent_sessions", "page_text", "typed_text", "window_text"]
        self.assertEqual({c["title"]: c["requires"] for c in log.tasks(("active",))},
                         {"HostLink 重连": everything, "换 agentd 端口": everything})

        def day(period, date, requires):
            log.put_day(period, date, {"timezone": "UTC", "headline": "前一天", "body": {"projects": [], "open_loops": []},
                                       "inject": "", "partial": False, "sources": [], "requires": requires})
        day("day", "2026-11-03", ["agent_sessions", "screenshots"])
        day("week", "2026-10-26", ["agent_sessions", "background_screenshots"])
        self.assertEqual(self.service.summarize_day("2026-11-04"), "completed")
        self.assertEqual(self.service.summarize_week("2026-11-02"), "completed")
        self.assertIn("screenshots", log.day("2026-11-04")["requires"])
        self.assertIn("screenshots", log.day("2026-11-02", "week")["requires"])
        self.assertIn("background_screenshots", log.day("2026-11-02", "week")["requires"])
        # Revoking a consent only an earlier row used takes the rows written from it too.
        log.delete_permissions({"background_screenshots"})
        self.assertEqual(log.day("2026-11-02", "week"), None)
        log.delete_permissions({"screenshots"})
        self.assertEqual(log.day("2026-11-04"), None)
        log.delete_permissions({"page_text"})
        self.assertEqual(log.tasks(), [])
        log.delete_permissions({"typed_text"})
        self.assertEqual(self.rows(), [])


if __name__ == "__main__":
    unittest.main()
