import datetime
import json
from pathlib import Path
import sys
import tempfile
import time
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from sessions.day_summary import segments, summarize  # noqa: E402

DAY = "2026-10-22"
COMMAND = "rm -rf /Users/me/secret-dir"


def record(name, session, timestamp="2026-10-22T05:00:00Z", **attributes):
    return {"timestamp": timestamp, "event_name": name, "severity_text": "INFO",
            "attributes": {"session.id": session, **attributes}}


def stamp(hour, minute=0):
    """Local wall time on DAY -> (ISO timestamp with offset, epoch seconds)."""
    at = datetime.datetime(2026, 10, 22, hour, minute).astimezone()
    return at.isoformat(), at.timestamp()


class DaySummaryTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.write("-Users-me-repo", DAY, "S1.jsonl", [
            record("session.start", "S1"),
            record("agent.end", "S1", **{"agent.type": "worker", "state": "done"}),
            record("agent.end", "S1", **{"agent.type": "worker", "state": "done"}),
            record("agent.end", "S1", **{"agent.type": "researcher", "state": "aborted"}),
            record("gate.result", "S1", command=COMMAND, outcome="fail", fail=2, **{"pass": 1}),
            record("gate.result", "S1", command=COMMAND, outcome="pass", fail=0, **{"pass": 3}),
            record("guard.block", "S1", tool="Bash", target=COMMAND, decision="deny", **{"rule.id": "secret-file"}),
        ])
        self.write("-Users-me-repo", DAY, "S2.jsonl", [
            record("session.start", "S2"),
            record("gate.result", "S2", command=COMMAND, outcome="pass"),
            record("gate.result", "S2", command=COMMAND, outcome="fail", fail=1),
            record("guard.block", "S2", tool="Bash", target=COMMAND, decision="deny"),
        ])
        self.write("-Users-me-other", DAY, "S3.agent.jsonl", ["not json", record("session.start", "S3")])
        self.write("-Users-me-repo", "2026-10-21", "S0.jsonl", [record("session.start", "S0"),
                                                                 record("guard.block", "S0", target=COMMAND)])
        self.registry = {"sessions": [
            {"display_session": "claude:A", "cwd": "/w/repo-x", "effective_state": "awaiting_approval",
             "source": "claude", "pending_approvals": []},
            {"display_session": "codex:B", "cwd": None, "effective_state": "awaiting_input"},
            {"display_session": "claude:C", "cwd": "/w/busy", "effective_state": "running_tool"}], "outcomes": []}
        noon = time.mktime(datetime.datetime(2026, 10, 22, 12).timetuple())
        self.own = [{"session_id": "own:1", "cwd": "/w/own-y", "title": f"run {COMMAND}", "state": "awaiting_input",
                     "started_at": noon, "updated_at": noon},
                    {"session_id": "own:2", "cwd": "/w/own-z", "title": "old", "state": "done",
                     "started_at": noon - 86400, "updated_at": noon - 86400}]

    def write(self, project, day, name, records):
        folder = self.root / project / day
        folder.mkdir(parents=True, exist_ok=True)
        with open(folder / name, "w", encoding="utf-8") as stream:
            for r in records:
                stream.write((r if isinstance(r, str) else json.dumps(r)) + "\n")

    def test_counts_names_and_nothing_else(self):
        summary = summarize(self.root, DAY, self.registry, self.own)
        self.assertEqual(summary, {
            "sessions": 3, "agents_done": 2, "agents_failed": 1, "gates_green": 1, "gates_red": 1,
            "guard_blocks": 2, "own_sessions": 1,
            "waiting": [{"name": "repo-x", "state": "awaiting_approval", "word": "waiting for confirmation in Claude Code"},
                        {"name": "codex:B", "state": "awaiting_input"},
                        {"name": "own-y", "state": "awaiting_input"}]})
        shown = json.dumps(summary, ensure_ascii=False)
        for secret in ("rm -rf", "secret", "run ", "Bash", "worker"):
            self.assertNotIn(secret, shown)


class SegmentsTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.t = {h: stamp(h) for h in (8, 9, 10, 11, 12, 13)}

    def write(self, project, day, name, records):
        DaySummaryTest.write(self, project, day, name, records)

    def at(self, hour):
        return self.t[hour][0]

    def test_bad_lines_and_unreadable_files_are_skipped(self):
        self.write("-w-alpha", DAY, "A1.jsonl", [
            "not json", "[1, 2]", json.dumps({"event_name": 3}),
            json.dumps({"event_name": "agent.end", "timestamp": "yesterday", "attributes": {"session.id": "A1"}}),
            record("session.start", "A1", self.at(10)),
        ])
        (self.root / "-w-alpha" / DAY / "broken.jsonl").mkdir()
        [group] = segments(self.root, DAY, [])
        self.assertEqual(group["sessions"], [
            {"session_id": "A1", "started_at": self.t[10][1], "ended_at": self.t[10][1], "agents_done": 0,
             "agents_failed": 1, "last_gate": None, "guard_blocks": 0}])


if __name__ == "__main__":
    unittest.main()
