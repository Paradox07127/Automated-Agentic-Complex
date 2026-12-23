"""Work-memory L1 input: live hook frames cut into session segments and worker batches, pressed into a bounded input."""
import datetime
import json
from pathlib import Path
import sys
import unittest
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from character_agent.services.worklog_digest import digest, segments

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

    def test_a_windows_cwd_names_its_project_and_its_worktrees(self):
        cut = segments(self.work(T0, 30, cwd="C:\\Users\\me\\src\\Endfield\\"), [], T0 + 120 * MIN)
        self.assertEqual([(s["kind"], s["project"]) for s in cut], [("agent_session", "Endfield")])
        cwd = "C:\\Users\\me\\src\\Endfield\\.claude\\worktrees\\agent-abc123"
        cut = segments(self.work(T0, 30, cwd=cwd), [], T0 + 120 * MIN)
        self.assertEqual(cut[0]["project"], "Endfield")
        self.assertEqual([line["tag"] for line in digest(cut[0], None)["lines"] if line["text"] == "修重连"],
                         ["orchestrator"])
        short = [self.frame(T0, "prompt_submit", {"prompt": "修重连"}, cwd=cwd),
                 self.frame(T0 + 8 * MIN, "stop", {"last_assistant_message": "改好了"}, cwd=cwd)]
        cut = segments(short, [], T0 + 120 * MIN)
        self.assertEqual([(s["kind"], s["project"]) for s in cut], [("worker_batch", "Endfield")])


if __name__ == "__main__":
    unittest.main()
