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
        self.assertEqual([line["tag"] for line in digest(cut[0], None)["lines"] if line["text"] == "修重连"],
                         ["orchestrator"])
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

    def test_a_short_session_waits_for_the_others_of_its_hour_that_still_work(self):
        rows = self.short("s1") + [self.entry(T0 + 55 * MIN, "prompt_submit", {"prompt": "查日志"}, session="s2")]
        told = lambda now: [(s["kind"], s["sessions"]) for s in segments(rows, [], T0 + now * MIN) if s["closed"]]  # noqa: E731
        self.assertEqual(told(62), [])
        rows.append(self.entry(T0 + 63 * MIN, "session_end", {}, session="s2"))
        self.assertEqual(told(64), [("worker_batch", 2)])

    def test_plain_commands_take_a_bounded_part_and_those_that_only_read_go_first(self):
        rows = [self.entry(T0, "prompt_submit", {"prompt": "修重连"})]
        for i in range(60):
            rows += [self.entry(T0 + i, "tool_end", bash(f"cd /w && {command} f{i}" + "x" * 90, "ok"), tool="Bash")
                     for command in ("sed -n 1,9p", "git status && git commit -m", "cat > ")]
        [cut] = segments(rows, [], T0 + 120 * MIN)
        told = [each["text"] for each in digest(cut, None)["lines"] if each["tag"] == "cmd"]
        self.assertLessEqual(sum(map(len, told)), 3000)
        self.assertEqual({text.split(" f")[0].strip() for text in told}, {"git status && git commit -m", "cat >"}, told)
        self.assertIn("f59", told[-1])

    def test_every_prompt_is_told_and_what_does_not_fit_goes_the_least_useful_first(self):
        rows = [self.entry(T0 + i * MIN, "prompt_submit", {"prompt": f"第 {i} 件事"}) for i in range(30)]
        rows += [self.entry(T0 + 30 * MIN + i, "tool_end", bash(f"echo {i}", "ok"), tool="Bash") for i in range(60)]
        [cut] = segments(rows, [], T0 + 120 * MIN)
        tags = lambda lines: [line["tag"] for line in lines]  # noqa: E731
        self.assertEqual(tags(digest(cut, None)["lines"]), ["user"] * 30 + ["cmd"] * 60)
        pressed = digest(cut, None, 1800)
        self.assertEqual((tags(pressed["lines"]).count("user"), pressed["lines"][-1]["text"]), (30, "echo 59"))
        self.assertLessEqual(len(json.dumps(pressed, ensure_ascii=False)), 1800)

    def test_each_step_is_the_line_the_record_needs_whatever_the_size_of_what_it_said(self):
        long = "x" * 9000
        steps = (("prompt_submit", None, {"prompt": "a" * 1500 + long + "b" * 500}, ("user", "a" * 1500 + "…" + "b" * 500)),
                 ("stop", None, {"last_assistant_message": "c" * 1500 + long}, ("agent", "c" * 1500)),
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
