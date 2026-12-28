"""What the work-memory suites share: the service on its own store and a model that answers in order."""
import datetime
import json
from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace as NS
import unittest
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from character_agent.services.worklog import WorkLogService
from character_agent.services.store import RunStore
from infra.store import open_activity, open_store
from sessions.coding_log import CodingLog
from models.usage import UsageMeter
from personal.episodes import Episodes
from personal.memory import Memory
from personal.worklog import WorkLog

T0 = datetime.datetime(2026, 11, 4, 10, 0).timestamp()


class Observations:
    """Steps of a coding session on a real coding log."""
    def __init__(self, db):
        self.character = "aster"
        self.log = CodingLog(db, lambda: NS(rules=lambda: None, hides=lambda window, rules=None: False,
                                            hides_text=lambda text, rules=None: False))

    def add(self, at, role, content, session="s1", tool=None, cwd="/Users/u/Endfield"):
        """The id of the entry a hook of the session leaves."""
        event = NS(ts=at, source="claude", session_id=session, kind=role, tool_name=tool, cwd=cwd)
        return self.log.add(self.character, event, content, title=None, bundle_id=None, mask=str, current=lambda: True)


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


class WorkLogCase(unittest.TestCase):
    """A WorkLogService on its own store: no model call is answered until a test sets client (sessions) or deep (reports)."""
    start = T0

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.db = open_store(Path(self.tmp.name) / "agentd.sqlite")
        self.addCleanup(self.db.close)
        self.now, self.paused, self.hidden = self.start, False, False
        self.away = None  # the code of an engine that is away
        self.tried = set()  # the items that failed alone before
        self.fits = 60000  # characters a prompt may take
        activity = open_activity(Path(self.tmp.name) / "activity.sqlite")
        self.addCleanup(activity.close)
        self.obs = Observations(activity)
        memory = Memory(self.db, clock=lambda: self.now)
        memory.paused = lambda: self.paused
        self.runs = RunStore(Path(self.tmp.name) / "runs.sqlite")
        self.addCleanup(self.runs.close)
        self.permissions = dict.fromkeys(("agent_sessions", "typed_text", "window_text", "screenshots",
                                          "background_screenshots"), True)
        self.server = NS(memory=memory, character="aster", usage=UsageMeter(self.db, clock=lambda: self.now),
                         models=None, attention=None, runs=self.runs, timeline=None, episodes=Episodes(self.db),
                         spatial=NS(stage=lambda: "normal", at_table=lambda: False), feed=NS(publish=lambda name, data: self.told.append((name, data))),
                         coding=self.obs.log, closing=False, external_session_activity_allowed=lambda: self.permissions["agent_sessions"],
                         consent=NS(snapshot=lambda: (self.permissions, 0), revoked=set()),
                         kept_allowed=lambda requires: all(self.permissions.get(kind) for kind in requires),
                         screen_paused=lambda: self.hidden, observation_paused=lambda: self.hidden)
        self.told = []
        self.server.worklog = WorkLog(self.db, lambda: self.server.character, clock=lambda: self.now)

        def run(purpose, *args, **kwargs):
            client = self.service.client if purpose == "worklog_fast" else self.service.deep
            if client is None:  # the kernel is busy: the work log asks nothing more this tick
                raise ValueError("runtime_unavailable")
            answer = client.run(purpose, *args, **kwargs)
            controller.semantic.answers += 1
            return answer
        controller = NS(semantic=NS(run=run, answers=0, reply=lambda: "zh-Hans", chars=lambda most: min(most, self.fits), away=lambda: self.away, failed=lambda purpose, item: item in self.tried), server=self.server, observations=None,
                        knowledge=lambda: NS(sanitize=lambda value, part="knowledge", observed=None: value),
                        store=NS(get=self.runs.get), retention=lambda: None, _permitted=lambda source, row=None: True)
        self.service = WorkLogService(controller, clock=lambda: self.now)
        self.service.client, self.service.deep = Client([]), None
        self.log = self.service.log
