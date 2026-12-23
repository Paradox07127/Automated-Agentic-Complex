"""Work-memory L2: unassigned session summaries go to task cards in one model round, which code checks and bounds."""
import datetime
import json
from pathlib import Path
import random
import sys
import tempfile
import threading
from types import SimpleNamespace as NS
import unittest
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from character_agent.services.worklog import TASK_STATUSES, WorkLogService
from infra.store import open_store
from models.usage import UsageMeter
from personal.worklog import WorkLog

T0 = datetime.datetime(2026, 11, 4, 10, 0).timestamp()
MIN = 60
HOUR = 3600
SEEDS = 20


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

    def test_a_round_planned_before_the_user_s_edits_never_writes_over_one_that_went_through(self):
        """Fixed seeds: a round planned from the cards as they were, and the user's edits, some sent with a revision read
        before the round, landing before it, during its model call, before any of its writes or while git checks a
        card the round would mark done."""
        for seed in range(SEEDS):
            self.log.clear()  # the service starts over, as on a fresh store
            rng, steps = random.Random(seed), []

            def fail(what):
                self.fail(f"seed {seed}: {what}\n  " + "\n  ".join(steps))
            cards = [self.log.upsert_task(card(f"卡片{n}")) for n in range(4)]
            checked = {}  # git root -> the session whose snapshot passes every check before landed
            sessions = []
            for n in range(3):
                git = {"git": {"root": f"/r{n}", "branch": f"w{n}", "head": "b" * 40, "dirty": 0, "linked": True,
                               "committed_at": T0 + n * MIN + 5 * MIN}} if rng.random() < 0.7 else {}
                sessions.append(self.l1(f"s{n}", T0 + n * MIN, f"会话{n}", **git))
                if git:
                    checked[git["git"]["root"]] = sessions[-1]
            shown = {ident: self.log.task(ident)["revision"] for ident in cards}  # the revisions the page holds
            mine = {}  # card id -> the fields of the user's edits that went through

            def edit(where, statuses=TASK_STATUSES, ident=None):
                ident = ident or rng.choice(cards)
                n, status = len(steps), rng.choice(statuses or ("active",))
                fields = rng.choice([{"title": f"用户的标题{n}"}, {"goal": f"用户的目标{n}"},
                                     *([{"status": status}, {"title": f"用户的标题{n}", "status": status}] if statuses else [])])
                before = self.log.task(ident)
                revision = shown.get(ident, 1) if before is None or rng.random() < 0.3 else before["revision"]
                result, after = self.log.edit_task(ident, revision, **fields)
                steps.append(f"{where}: edit {ident} at revision {revision} {fields} -> {result}")
                expected = "missing" if before is None else "conflict" if revision != before["revision"] else "ok"
                if result != expected or result == "conflict" and self.log.task(ident) != before:
                    fail(f"edit answered {result}, expected {expected}")
                if result == "ok":
                    mine.setdefault(ident, {}).update(fields)
                    shown[ident] = after["revision"]
            moments = [rng.choice(("before", "call", *range(10))) for _ in range(rng.randint(1, 4))]
            for _ in range(moments.count("before")):
                edit("before the round", ())  # a status the round does not show would make its plan invalid
            targets = [*cards, "new:1"]
            said = reply(assign=[(s, rng.choice(targets)) for s in sessions],
                         updates=[{"task_id": ident, "status": rng.choice(TASK_STATUSES), "progress": f"进展{n}",
                                   "next_step": "", "blockers": []}
                                  for n, ident in enumerate(rng.sample(cards, rng.randint(0, 3)))],
                         merge=[tuple(rng.sample(cards, 2)) for _ in range(rng.randint(0, 3))])
            said["new_tasks"] = reply(new_tasks=[("new:1", "新的卡片")])["new_tasks"] \
                if any(item["task"] == "new:1" for item in said["assign"]) else []
            steps.append(f"plan: assign {said['assign']}, merge {said['merge']}, updates {said['updates']}")
            writes = [0]

            def hooked(name, real):
                def write(*args, **kwargs):
                    for _ in range(moments.count(writes[0])):
                        edit(f"before write {writes[0]} ({name})")
                    writes[0] += 1
                    if name != "merge_tasks":
                        return real(*args, **kwargs)
                    source, into = self.log.task(args[0]), self.log.task(args[1])
                    merged = real(*args, **kwargs)
                    expected = source is not None and into is not None and args[0] != args[1] and not source["edited"]
                    steps.append(f"merge {args[0]} into {args[1]} -> {merged}")
                    if merged is not expected or self.log.task(args[0]) != (None if expected else source):
                        fail(f"merge answered {merged}, expected {expected}")
                    return merged
                return write
            for name in ("upsert_task", "assign", "merge_tasks", "finish_landed", "park_stale"):
                setattr(self.log, name, hooked(name, getattr(self.log, name)))
            deep = Client([said])
            run = deep.run

            def run_while_the_user_edits(*args, **kwargs):
                for _ in range(moments.count("call")):
                    edit("during the model call")
                return run(*args, **kwargs)
            deep.run = run_while_the_user_edits

            def landed(root, head):  # finish_landed has read the cards and has not written yet
                if rng.random() < 0.8:
                    holder = next(task["id"] for task in self.log.tasks()
                                  if any(s["id"] == checked[root] for s in self.log.sessions_for_task(task["id"])))
                    # another status takes the card out of the rule's reach without the edited check
                    edit(f"while git checks {root}", ("active",), holder)
                said_landed = rng.random() < 0.7
                steps.append(f"landed {root} -> {said_landed}")
                return said_landed
            self.service.landed = landed
            self.service.deep = deep
            self.service.tick(self.now)
            for name in ("upsert_task", "assign", "merge_tasks", "finish_landed", "park_stale"):
                delattr(self.log, name)
            if sum(task["sessions"] for task in self.log.tasks()) != len(sessions):
                fail("a session was left without a card")
            for ident, fields in mine.items():
                task = self.log.task(ident)
                if task is None:
                    fail(f"{ident}, which the user edited, is gone")
                kept = {field: task[field] for field in fields}
                if kept != fields or not task["edited"] or "status" in fields and task["status_authority"] != "user_corrected" \
                        or "goal" in fields and task["goal_authority"] != "user_corrected":
                    fail(f"{ident} holds {kept}, the user's edits gave {fields}")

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
