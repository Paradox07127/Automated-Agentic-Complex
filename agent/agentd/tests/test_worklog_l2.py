"""Work-memory L2: unassigned session summaries go to task cards in one model round, which code checks and bounds."""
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
from personal.worklog import WorkLog

T0 = datetime.datetime(2026, 11, 4, 10, 0).timestamp()
MIN = 60
HOUR = 3600


class Observations:
    """An observation service without frames, so ticks only run the task rounds."""
    def __init__(self, db, lock):
        self.db, self.lock, self.character = db, lock, "aster"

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


def unavailable(*_args, **_kwargs):
    """A run whose test queue is not set: the kernel is busy, so the work log asks nothing more this tick."""
    raise ValueError("semantic_busy")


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


class WorkLogL2Test(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.db = open_store(Path(self.tmp.name) / "agentd.sqlite")
        self.addCleanup(self.db.close)
        self.lock = threading.RLock()
        self.now = T0 + 3 * HOUR
        self.stage = "normal"
        memory = NS(db=self.db, lock=self.lock, paused=lambda: False)
        self.server = NS(memory=memory, character="aster", usage=UsageMeter(self.db, clock=lambda: self.now),
                         models=None, attention=None, spatial=NS(stage=lambda: self.stage),
                         screen_paused=lambda: False)
        self.server.worklog = WorkLog(self.db, lambda: self.server.character, lock=self.lock, clock=lambda: self.now)
        self.language = "zh-Hans"
        controller = NS(semantic=NS(run=lambda purpose, *args, **kwargs: getattr(getattr(self.service, "client" if purpose == "worklog_fast" else "deep", None), "run", unavailable)(purpose, *args, **kwargs), reply=lambda: self.language), server=self.server, observations=Observations(self.db, self.lock),
                        knowledge=lambda: NS(sanitize=lambda value, part="knowledge", observed=None: value))
        self.service = WorkLogService(controller, clock=lambda: self.now)
        self.service.client = Client([])
        self.log = self.service.log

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

    def test_a_new_card_is_user_said_only_with_a_user_said_session(self):
        link = [self.l1("s0", T0, "修 HostLink 断线", goal_authority="user_said"),
                self.l1("s1", T0 + 15 * MIN, "修 HostLink 断线", goal_authority="inferred")]
        port = [self.l1("p0", T0 + 5 * MIN, "换 agentd 端口", goal_authority="inferred")]
        said = reply(assign=[(s, "new:1") for s in link] + [(s, "new:2") for s in port],
                     new_tasks=[("new:1", "修 HostLink 断线"), ("new:2", "换 agentd 端口")])
        for item in said["new_tasks"]:
            item["goal_authority"] = "user_said"
        deep = self.round(said)
        material = json.loads(deep.calls[0]["messages"][0]["content"].split("<material>")[1].split("</material>")[0])
        self.assertEqual({s["id"]: s["goal_authority"] for s in material["sessions"]},
                         {link[0]: "user_said", link[1]: "inferred", port[0]: "inferred"})
        self.assertEqual({c["title"]: c["goal_authority"] for c in self.log.tasks()},
                         {"修 HostLink 断线": "user_said", "换 agentd 端口": "inferred"})

    def test_offstage_holds_the_round_until_the_user_is_back(self):
        self.stage = "offstage"
        self.round()  # the first tick starts the service's state
        self.service.tasks_at = self.now - 40 * MIN
        done = self.l1("s1", T0, "修 HostLink 断线", status="done")
        self.assertEqual(self.round(reply(assign=[(done, "new:1")], new_tasks=[("new:1", "修 HostLink 断线")])).calls,
                         [])
        self.stage = "normal"
        self.now += MIN
        deep = self.round(reply(assign=[(done, "new:1")], new_tasks=[("new:1", "修 HostLink 断线")]))
        self.assertEqual(len(deep.calls), 1)
        self.assertEqual(self.log.pending_sessions(), [])

    def test_the_users_return_starts_a_round_that_is_not_due_otherwise(self):
        self.stage = "offstage"
        self.round()
        self.service.tasks_at = self.now - 10 * MIN
        ongoing = self.l1("s1", T0, "修 HostLink 断线")
        self.assertEqual(self.round().calls, [])
        self.stage = "normal"
        self.now += MIN
        self.assertEqual(len(self.round(reply(assign=[(ongoing, "new:1")],
                                              new_tasks=[("new:1", "修 HostLink 断线")])).calls), 1)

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

    def test_a_card_the_user_edits_while_the_round_runs_is_not_merged_away(self):
        edited = self.log.upsert_task(card("修 HostLink 断线"))
        plain = self.log.upsert_task(card("修 HostLink 断线问题"))
        into = self.log.upsert_task(card("HostLink 重连"))
        self.log.assign(self.l1("e1", T0 - HOUR, "修 HostLink 断线"), edited)
        self.log.assign(self.l1("p1", T0 - HOUR, "修 HostLink 断线问题"), plain)
        session = self.l1("s1", T0, "HostLink 重连")
        deep = Client([reply(assign=[(session, into)], merge=[(edited, into), (plain, into)])])
        run = deep.run

        def run_while_the_user_edits(*args, **kwargs):
            self.assertEqual(self.log.edit_task(edited, 1, title="HostLink 断线重连")[0], "ok")
            return run(*args, **kwargs)
        deep.run = run_while_the_user_edits
        self.service.deep = deep
        self.service.tick(self.now)
        task = self.log.task(edited)
        self.assertEqual((task["title"], task["edited"], task["sessions"]), ("HostLink 断线重连", True, 1))
        self.assertIsNone(self.log.task(plain))
        self.assertEqual(self.log.task(into)["sessions"], 2)
        self.assertIs(self.log.merge_tasks(edited, into), False)

    def test_a_card_deleted_while_the_round_reads_its_cards_is_never_sent(self):
        secret = self.log.upsert_task(card("迁移 payroll 数据库"))
        kept = self.log.upsert_task(card("修 HostLink 断线"))
        session = self.l1("s1", T0, "修 HostLink 断线")
        tasks = self.log.tasks

        def read_then_deleted(*args, **kwargs):
            rows = tasks(*args, **kwargs)
            self.log.tasks = tasks
            self.log.delete_matching(lambda window: "payroll" in (window["title"] or ""))
            return rows
        self.log.tasks = read_then_deleted
        self.assertEqual(self.round(reply(assign=[(session, secret)])).calls, [])
        self.assertIsNone(self.log.task(secret))
        deep = self.round(reply(assign=[(session, kept)]))
        self.assertEqual(len(deep.calls), 1)
        self.assertNotIn("payroll", deep.calls[0]["messages"][0]["content"])
        self.assertIn("修 HostLink 断线", deep.calls[0]["messages"][0]["content"])
        self.assertEqual(self.log.task(kept)["sessions"], 1)

    def test_a_card_whose_latest_checkout_landed_clean_is_done_by_rule(self):
        asked = []
        self.service.landed = lambda root, sha: asked.append((root, sha)) or sha == "b" * 40
        old = self.now - 100 * HOUR

        def held(card_id, key, start, head=None, dirty=0, linked=True, committed=0):
            git = {} if head is None else {"git": {"root": "/r", "branch": "w1", "head": head, "dirty": dirty,
                                                   "linked": linked, "committed_at": start + committed}}
            self.log.assign(self.l1(key, start, "修 HostLink 断线", **git), card_id)
        cards = {title: self.log.upsert_task(card(title, last_at=old, first_at=old, **fields))
                 for title, fields in (("合入了", {}), ("还脏着", {}), ("又往前走了", {}), ("没有 git", {}),
                                       ("用户改过", {}), ("不确定的", {"status": "uncertain"}), ("主 checkout", {}),
                                       ("还没提交", {}))}
        held(cards["合入了"], "m1", old, "a" * 40)
        held(cards["合入了"], "m2", old + HOUR, "b" * 40)
        held(cards["合入了"], "m3", old + 2 * HOUR)
        held(cards["还脏着"], "d1", old, "b" * 40, dirty=2)
        held(cards["又往前走了"], "f1", old, "b" * 40)
        held(cards["又往前走了"], "f2", old + HOUR, "c" * 40)
        held(cards["没有 git"], "n1", old)
        held(cards["用户改过"], "e1", old, "b" * 40)
        held(cards["不确定的"], "u1", old, "b" * 40)
        held(cards["主 checkout"], "k1", old, "b" * 40, linked=False)
        held(cards["还没提交"], "p1", old, "b" * 40, committed=-60)
        self.assertEqual(self.log.edit_task(cards["用户改过"], 1, title="用户改过的")[0], "ok")
        self.assertEqual(self.round().calls, [])
        status = {c["title"]: (c["status"], c["status_authority"]) for c in self.log.tasks()}
        self.assertEqual(status, {"合入了": ("done", "tool_verified"), "还脏着": ("parked", "rule"),
                                  "又往前走了": ("parked", "rule"), "没有 git": ("parked", "rule"),
                                  "用户改过的": ("parked", "rule"), "不确定的": ("uncertain", "inferred"),
                                  "主 checkout": ("parked", "rule"), "还没提交": ("parked", "rule")})
        self.assertEqual(sorted(asked), [("/r", "b" * 40), ("/r", "c" * 40)])

    def test_a_round_cannot_reopen_a_card_done_by_git(self):
        self.service.landed = lambda root, sha: True
        git = {"root": "/r", "branch": "w1", "head": "b" * 40, "dirty": 0, "linked": True, "committed_at": T0 + MIN}
        held = self.l1("g1", T0, "修 HostLink 断线", git=git)
        self.round(reply(assign=[(held, "new:1")], new_tasks=[("new:1", "修 HostLink 断线")]))
        task = self.log.tasks()[0]
        self.assertEqual((task["status"], task["status_authority"]), ("done", "tool_verified"))
        again = self.l1("g2", T0 + 30 * MIN, "修 HostLink 断线")
        self.round(reply(assign=[(again, task["id"])], updates=[{"task_id": task["id"], "status": "active", "progress": "又开工了", "next_step": "",
                                                         "blockers": []}]))
        task = self.log.task(task["id"])
        self.assertEqual((task["status"], task["status_authority"]), ("done", "tool_verified"))


if __name__ == "__main__":
    unittest.main()
