"""Work-memory L1 input: live hook frames cut into session segments and worker batches, pressed into a bounded input."""
import datetime
import json
from pathlib import Path
import sys
import unittest
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from character_agent.services.worklog_digest import LIMIT, digest, segments

T0 = datetime.datetime(2026, 11, 4, 10, 0).timestamp()
MIN = 60


class Frames:
    def __init__(self):
        self.count = 0

    def __call__(self, at, role, content, *, session="s1", agent="claude", cwd="/Users/u/Endfield", tool=None):
        self.count += 1
        requires = ["agent_sessions"] + (["typed_text"] if role == "prompt_submit" else [])
        return {"id": f"obs-{self.count:032x}", "at": at, "requires": requires,
                "metadata": {"app": agent, "doc": cwd, "label": session, "kind": "live_hook", "role": role,
                             "subrole": tool},
                "text": json.dumps(content)}


def bash(command, output):
    return {"tool_input": {"command": command}, "tool_response": {"stdout": output, "stderr": ""}}


class WorkLogDigestTest(unittest.TestCase):
    def setUp(self):
        self.frame = Frames()

    def work(self, start, minutes, **where):
        """Two prompts, then a tool call a minute until minutes minutes, then a stop."""
        rows = [self.frame(start, "prompt_submit", {"prompt": "修重连"}, **where),
                self.frame(start + MIN, "prompt_submit", {"prompt": "顺便补测试"}, **where)]
        rows += [self.frame(start + i * MIN, "tool_end", bash(f"echo {i}", "ok"), tool="Bash", **where)
                 for i in range(2, minutes)]
        return rows + [self.frame(start + minutes * MIN, "stop", {"last_assistant_message": "改好了"}, **where)]

    def test_a_desktop_worktree_prompt_is_the_users_and_an_agent_worktree_prompt_the_orchestrators(self):
        for cwd, tag in (("/r/repo/.claude/worktrees/funny-turing", "user"),
                         ("/r/repo/.claude/worktrees/agent-a0ad7643", "orchestrator")):
            with self.subTest(cwd=cwd):
                made = digest(segments(self.work(T0, 30, cwd=cwd), [], T0 + 120 * MIN)[0], None)
                self.assertEqual([line["text"] for line in made["lines"] if line["tag"] == tag],
                                 ["修重连", "顺便补测试"])

    def test_a_windows_cwd_names_its_project_and_its_worktrees(self):
        cut = segments(self.work(T0, 30, cwd="C:\\Users\\me\\src\\Endfield\\"), [], T0 + 120 * MIN)
        self.assertEqual([(s["kind"], s["project"]) for s in cut], [("agent_session", "Endfield")])
        cwd = "C:\\Users\\me\\src\\Endfield\\.claude\\worktrees\\agent-abc123"
        cut = segments(self.work(T0, 30, cwd=cwd), [], T0 + 120 * MIN)
        self.assertEqual(cut[0]["project"], "Endfield")
        self.assertEqual([line["tag"] for line in digest(cut[0], None)["lines"] if line["text"] == "修重连"],
                         ["orchestrator"])
        cut = segments(self.work(T0, 8, session="w1", cwd="C:\\Users\\me\\src\\Endfield-20261104-100000-ab0"), [],
                       T0 + 120 * MIN)
        self.assertEqual([(s["kind"], s["project"]) for s in cut], [("worker_batch", "Endfield")])

    def test_a_two_megabyte_tool_response_keeps_the_input_within_the_limit(self):
        frames = self.work(T0, 10)
        huge = "x" * 2_000_000 + "\nRan 12 tests in 3.1s\nOK\n"
        frames.insert(3, self.frame(T0 + 2 * MIN + 30, "tool_end", bash("python3 -m unittest discover", huge),
                                    tool="Bash"))
        frames.insert(4, self.frame(T0 + 2 * MIN + 40, "tool_end",
                                    {"tool_input": {"file_path": "/Users/u/Endfield/a.py"}, "tool_response": huge},
                                    tool="Read"))
        made = digest(segments(frames, [], T0 + 60 * MIN)[0], {"title": "上一段", "status": "ongoing",
                                                                 "next_steps": []})
        self.assertLessEqual(len(json.dumps(made, ensure_ascii=False)), LIMIT)
        checks = [line["text"] for line in made["lines"] if line["tag"] == "check"]
        self.assertEqual(len(checks), 1)
        self.assertIn("Ran 12 tests", checks[0])
        self.assertEqual(made["previous"]["title"], "上一段")


if __name__ == "__main__":
    unittest.main()
