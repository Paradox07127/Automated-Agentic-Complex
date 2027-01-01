"""Work-memory L1 input: the steps of the user's coding sessions, each kept as one short line, cut into segments and
worker batches and pressed into a bounded input."""
import datetime
import json
from pathlib import Path
import sys
import unittest
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from character_agent.services.worklog_digest import digest, segments
from sessions.coding_log import line

T0 = datetime.datetime(2026, 11, 4, 10, 0).timestamp()
MIN = 60


class Entries:
    def __init__(self):
        self.count = 0

    def __call__(self, at, role, content, *, session="s1", agent="claude", cwd="/Users/u/Endfield", tool=None):
        self.count += 1
        tag, text = line(role, tool, content) or (None, tool or "")
        return {"id": self.count, "at": at, "agent": agent, "session": session, "role": role, "tool": tool, "cwd": cwd,
                "tag": tag, "text": text}


def bash(command, output, **more):
    return {"tool_input": {"command": command}, "tool_response": {"stdout": output, "stderr": "", **more}}


class WorkLogDigestTest(unittest.TestCase):
    def setUp(self):
        self.entry = Entries()

    def work(self, start, minutes, **where):
        """Two prompts, then a tool call a minute until minutes minutes, then a stop."""
        rows = [self.entry(start, "prompt_submit", {"prompt": "修重连"}, **where),
                self.entry(start + MIN, "prompt_submit", {"prompt": "顺便补测试"}, **where)]
        rows += [self.entry(start + i * MIN, "tool_end", bash(f"echo {i}", "ok"), tool="Bash", **where)
                 for i in range(2, minutes)]
        return rows + [self.entry(start + minutes * MIN, "stop", {"last_assistant_message": "改好了"}, **where)]

    def test_a_windows_cwd_names_its_project_and_its_worktrees(self):
        cut = segments(self.work(T0, 30, cwd="C:\\Users\\me\\src\\Endfield\\"), [], T0 + 120 * MIN)
        self.assertEqual([(s["kind"], s["project"]) for s in cut], [("agent_session", "Endfield")])
        cwd = "C:\\Users\\me\\src\\Endfield\\.claude\\worktrees\\agent-abc123"
        cut = segments(self.work(T0, 30, cwd=cwd), [], T0 + 120 * MIN)
        self.assertEqual(cut[0]["project"], "Endfield")
        cut = segments(self.short("s1", cwd=cwd) + self.short("s2", cwd=cwd), [], T0 + 120 * MIN)
        self.assertEqual([(s["kind"], s["project"]) for s in cut], [("worker_batch", "Endfield")])

    def short(self, session, **where):
        return [self.entry(T0, "prompt_submit", {"prompt": "修重连"}, session=session, **where),
                self.entry(T0 + 8 * MIN, "stop", {"last_assistant_message": "改好了"}, session=session, **where)]

    def test_a_short_session_that_goes_on_later_keeps_its_first_segment(self):
        rows = self.short("s1")
        [before] = segments(rows, [], T0 + 120 * MIN)
        rows += [self.entry(T0 + 130 * MIN, "prompt_submit", {"prompt": "再改一处"}), self.entry(T0 + 133 * MIN, "stop", {"last_assistant_message": "好了"})]
        first, later = segments(rows, [], T0 + 240 * MIN)
        told = lambda s: (s["kind"], s["session_key"], s["start"], s["sources"])  # noqa: E731
        self.assertEqual((told(first), later["sources"]), (told(before), [3, 4]))

    def test_a_step_late_one_day_is_no_part_of_the_next_days_work(self):
        night = self.entry(T0 + 13 * 60 * MIN, "tool_end", bash("ls", "ok"), tool="Bash")
        work = self.work(T0 + 24 * 60 * MIN, 30)
        [segment] = segments([night, *work], [], T0 + 30 * 60 * MIN)
        self.assertEqual((segment["start"], night["id"] in segment["sources"]), (work[0]["at"], False))

    def test_a_short_session_waits_for_the_others_of_its_hour_that_still_work(self):
        rows = self.short("s1") + [self.entry(T0 + 55 * MIN, "prompt_submit", {"prompt": "查日志"}, session="s2")]
        told = lambda now: [(s["kind"], s["sessions"]) for s in segments(rows, [], T0 + now * MIN) if s["closed"]]  # noqa: E731
        self.assertEqual(told(62), [])
        rows.append(self.entry(T0 + 63 * MIN, "session_end", {}, session="s2"))
        self.assertEqual(told(64), [("worker_batch", 2)])

    def test_the_model_reads_only_the_last_answer_and_the_last_check(self):
        rows = [self.entry(T0, "prompt_submit", {"prompt": "修重连"}),
                self.entry(T0 + MIN, "tool_end", bash("swift test", "Executed 12 tests, with 0 failures"), tool="Bash"),
                self.entry(T0 + 2 * MIN, "stop", {"last_assistant_message": "先查到原因"}),
                self.entry(T0 + 3 * MIN, "tool_end", bash("pytest -q", "3 failed, 12 passed in 2s"), tool="Bash"),
                self.entry(T0 + 4 * MIN, "subagent_stop", {"last_assistant_message": "子任务的话"}),
                self.entry(T0 + 10 * MIN, "stop", {"last_assistant_message": "全部改好了"})]
        [cut] = segments(rows, [], T0 + 120 * MIN)
        told = digest(cut)
        self.assertEqual(told["answers"], [{"text": "全部改好了", "last_check": "pytest -q → 3 failed, 12 passed in 2s"}])
        self.assertNotIn("修重连", json.dumps(told, ensure_ascii=False))

    def test_a_batch_tells_the_last_answer_of_each_session_within_the_limit(self):
        rows = [row for n in range(20) for row in (
            self.entry(T0, "prompt_submit", {"prompt": "查"}, session=f"s{n}"),
            self.entry(T0 + MIN, "stop", {"last_assistant_message": f"{n:02}" + "长" * 1400}, session=f"s{n}"))]
        [cut] = segments(rows, [], T0 + 120 * MIN)
        told = digest(cut, 6000)
        self.assertEqual([each["text"][:2] for each in told["answers"]], [f"{n:02}" for n in range(20)])
        self.assertLessEqual(len(json.dumps(told, ensure_ascii=False)), 6000)

    def test_a_segment_without_an_answer_has_no_material(self):
        rows = [self.entry(T0 + i * MIN, "tool_end", bash(f"echo {i}", "ok"), tool="Bash") for i in range(20)]
        [cut] = segments(rows, [], T0 + 120 * MIN)
        self.assertIsNone(digest(cut))

    def test_each_step_is_the_line_the_record_needs_whatever_the_size_of_what_it_said(self):
        long = "x" * 9000
        steps = (("prompt_submit", None, {"prompt": "a" * 1500 + long + "b" * 500}, ("user", "a" * 1500 + "…" + "b" * 500)),
                 ("stop", None, {"last_assistant_message": "c" * 1500 + long + "d" * 500}, ("agent", "c" * 1500 + "…" + "d" * 500)),
                 ("tool_end", "Bash", bash("pytest -q", long + "\n3 failed, 12 passed in 2s\n"), ("check", "pytest -q → 3 failed, 12 passed in 2s")),
                 ("tool_end", "Bash", bash("make", "Exit code 2\n" + long + "no rule"), ("fail", f"Bash: make → {('x' * 200 + 'no rule')[-160:]}")),
                 ("tool_end", "Edit", {"tool_input": {"file_path": "/w/a.py", "new_string": long}}, ("edit", "/w/a.py")),
                 ("tool_end", "apply_patch", {"tool_input": {"input": "*** Update File: a.py\n" + long + "\n*** Add File: b.py"}}, ("edit", "a.py, b.py")),
                 ("tool_end", "Bash", bash("ls " + long, long), ("cmd", ("ls " + long)[:160])),
                 ("tool_end", "Read", {"tool_input": {"file_path": "/w/a.py"}, "tool_response": long}, None),
                 ("tool_end", "Bash", bash("cd '/w/a b' && cd x; make all", "ok"), ("cmd", "make all")),
                 ("tool_end", "Bash", bash("cd /none && pytest", "Exit code 1\n(eval):cd:1: no such file or directory: /none"), ("check", "cd /none && pytest → exit 1")),
                 ("tool_end", "Bash", bash("cd /none && pytest", "Exit code 1\nbash: line 1: cd: /none: No such file"), ("check", "cd /none && pytest → exit 1")),
                 ("subagent_stop", None, {"last_assistant_message": '{"risk_level":"low","outcome":"allow"}'}, None),
                 ("subagent_stop", None, {}, None))
        for role, tool, content, told in steps:
            with self.subTest(role=role, tool=tool):
                self.assertEqual(line(role, tool, content), told)
