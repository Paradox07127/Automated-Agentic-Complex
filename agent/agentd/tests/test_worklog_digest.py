"""Work-memory L1 input: the steps of the user's coding sessions, each kept as one short line, cut into segments and
worker batches and pressed into a bounded input."""
import datetime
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
        short = [self.entry(T0, "prompt_submit", {"prompt": "修重连"}, cwd=cwd),
                 self.entry(T0 + 8 * MIN, "stop", {"last_assistant_message": "改好了"}, cwd=cwd)]
        cut = segments(short, [], T0 + 120 * MIN)
        self.assertEqual([(s["kind"], s["project"]) for s in cut], [("worker_batch", "Endfield")])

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
                 ("subagent_stop", None, {}, None))
        for role, tool, content, told in steps:
            with self.subTest(role=role, tool=tool):
                self.assertEqual(line(role, tool, content), told)


if __name__ == "__main__":
    unittest.main()
