"""Work-memory L2: a model round over the task cards keeps what the user edited."""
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
from infra.store import open_activity, open_store
from models.usage import UsageMeter
from personal.episodes import Episodes
from personal.memory import Memory
from personal.worklog import WorkLog

T0 = datetime.datetime(2026, 11, 4, 10, 0).timestamp()
MIN = 60
HOUR = 3600


class Observations:
    """An observation service without frames, so ticks only run the task rounds."""
    def __init__(self, db, lock):
        self.db, self.lock, self.character = db, lock, "aster"
        self.server = NS(consent=NS(snapshot=lambda: ({}, 0)), attention=None)

    def allowed(self, requires=()):
        return True

    def _allowed_row(self, row):
        return True


class Client:
    """SemanticService.run as the work log sees it: each run's purpose, instructions and material; replies in order."""

    def __init__(self, replies):
        self.replies, self.calls = list(replies), []

    def run(self, purpose, instructions, evidence, valid=lambda: True, **_):
        if not valid():  # as SemanticService.run: a run no longer valid is never sent
            raise ValueError("semantic_cancelled")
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
        return {"run_id": "semantic-1", "value": value, "backend": "codex", "model": 'claude-sonnet-5-5'}


def summary(title, status="ongoing"):
    return {"title": title, "goal": "", "goal_authority": "", "did": [], "outcome": "", "status": status,
            "next_steps": [], "task_hint": title, "project": "Endfield"}


def card(title, **fields):
    return {"title": title, "goal": "目标", "goal_authority": "inferred", "status": "active",
            "status_authority": "inferred", "progress": "旧进展", "next_step": "旧下一步", "blockers": ["旧阻碍"],
            "project": "Endfield", "first_at": T0 - HOUR, "last_at": T0 - HOUR, "requires": [], **fields}


def reply(assign=(), new_tasks=(), updates=(), merge=()):
    return {"assign": [{"session_id": s, "task": t} for s, t in assign],
            "new_tasks": [{"ref": r, "title": title, "goal": "目标", "goal_authority": "inferred", "project": "Endfield"}
                          for r, title in new_tasks],
            "updates": list(updates), "merge": [{"from": a, "into": b} for a, b in merge]}


class WorkLogCase(unittest.TestCase):
    """A WorkLogService on its own store: no model call is answered until a test sets client (L1) or deep (L2, L3)."""
    observations, start = Observations, T0

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.db = open_store(Path(self.tmp.name) / "agentd.sqlite")
        self.addCleanup(self.db.close)
        self.lock = threading.RLock()
        self.now, self.paused, self.hidden = self.start, False, False
        activity = open_activity(Path(self.tmp.name) / "activity.sqlite")
        self.addCleanup(activity.close)
        self.obs = self.observations(activity, activity.lock)
        memory = Memory(self.db, lock=self.lock, clock=lambda: self.now)
        memory.paused = lambda: self.paused
        self.permissions = dict.fromkeys(("agent_sessions", "typed_text", "window_text", "page_text", "screenshots",
                                          "background_screenshots"), True)
        self.server = NS(memory=memory, character="aster", usage=UsageMeter(self.db, clock=lambda: self.now),
                         models=None, attention=None, timeline=None, episodes=Episodes(self.db, self.lock),
                         spatial=NS(stage=lambda: "normal"), feed=NS(publish=lambda name, data: self.told.append((name, data))),
                         consent=NS(snapshot=lambda: (self.permissions, 0)),
                         screen_paused=lambda: self.hidden, observation_paused=lambda: self.hidden)
        self.told = []
        self.server.worklog = WorkLog(self.db, lambda: self.server.character, lock=self.lock, clock=lambda: self.now)

        def run(purpose, *args, **kwargs):
            client = self.service.client if purpose == "worklog_fast" else self.service.deep
            if client is None:  # the kernel is busy: the work log asks nothing more this tick
                raise ValueError("semantic_busy")
            return client.run(purpose, *args, **kwargs)
        controller = NS(semantic=NS(run=run, reply=lambda: "zh-Hans"), server=self.server, observations=self.obs,
                        knowledge=lambda: NS(sanitize=lambda value, part="knowledge", observed=None: value),
                        retention=lambda: None, _permitted=lambda source, row=None: True)
        self.service = WorkLogService(controller, clock=lambda: self.now)
        self.service.client, self.service.deep = Client([]), None
        self.log = self.service.log


class WorkLogL2Test(WorkLogCase):
    start = T0 + 3 * HOUR

    def l1(self, key, start, title, status="ongoing", goal_authority="", **body):
        ident = self.log.add_segment("agent_session", key, start, start + 10 * MIN, input_sha256="h",
                                     requires=["agent_sessions"], sources=["obs-1"], agent="claude",
                                     project="Endfield", cwd="/w")
        self.log.complete_segment(ident, {**summary(title, status), "goal_authority": goal_authority, **body})
        return ident

    def round(self, *replies):
        self.service.deep = Client(replies)
        self.service.tick(self.now)
        return self.service.deep

    def test_an_edited_card_keeps_the_users_status(self):
        ident = self.log.upsert_task(card("修 HostLink 断线"))
        other = self.log.upsert_task(card("HostLink 重连"))
        self.log.edit_task(ident, 1, title="HostLink 断线重连", status="parked")
        session = self.l1("s1", T0, "修 HostLink 断线")
        self.round(reply(assign=[(session, ident)], merge=[(ident, other)],
                         updates=[{"task_id": ident, "status": "active", "progress": "加了重连", "next_step": "",
                                   "blockers": []}]))
        task = self.log.task(ident)
        self.assertEqual((task["title"], task["status"], task["status_authority"], task["edited"]),
                         ("HostLink 断线重连", "parked", "user_corrected", True))
        self.assertEqual((task["progress"], task["next_step"], task["sessions"]), ("加了重连", None, 1))
        self.assertIsNotNone(self.log.task(other))

    def test_a_renamed_card_still_takes_the_status_and_goal_the_model_reads(self):
        ident = self.log.upsert_task(card("修 HostLink 断线", last_at=T0 - 100 * HOUR))
        self.log.edit_task(ident, 1, title="断线重连")
        self.assertEqual(self.log.park_stale(self.now), [ident])
        old = self.log.task(ident)
        self.log.upsert_task({**old, "title": "模型起的名字", "goal": "新目标", "status": "active",
                              "status_authority": "inferred", "last_at": self.now})
        task = self.log.task(ident)
        self.assertEqual((task["title"], task["goal"], task["status"]), ("断线重连", "新目标", "active"))
        self.assertIn("断线重连", str(self.log.inject(self.now)))

    def test_a_renamed_card_is_done_once_its_work_landed_and_one_the_user_marked_is_not(self):
        for title, changes, status in (("改名", {"title": "新名"}, "done"), ("标记", {"status": "active"}, "active")):
            with self.subTest(title):
                ident = self.log.upsert_task(card(title))
                self.log.assign(self.l1(title, T0, title, git={"dirty": 0, "linked": True, "committed_at": T0 + MIN,
                                                               "root": "/w", "head": "h"}), ident)
                self.log.edit_task(ident, self.log.task(ident)["revision"], **changes)
                self.log.finish_landed(lambda root, head: True)
                self.assertEqual(self.log.task(ident)["status"], status)


if __name__ == "__main__":
    unittest.main()
