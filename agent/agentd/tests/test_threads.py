"""Threads: the session summary rows of a time merged per session."""
import datetime
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from sessions import threads  # noqa: E402

T0 = datetime.datetime(2026, 10, 24, 10, 0).timestamp()  # a local ten-minute boundary
SPAN = 600


def row(episode_id, session, yours, agent, away=0, status=None, progress=None, last=None, key=None):
    """The merge() row of the episode_id-th ten-minute span from T0; key: the session's, else its name."""
    return {"episode_id": episode_id, "session": session, "key": key or session, "start": T0 + (episode_id - 1) * SPAN,
            "end": T0 + episode_id * SPAN, "yours": yours, "agent": agent, "away": away, "status": status,
            "progress": progress, "last": last}


class MergeTest(unittest.TestCase):
    def test_a_session_is_its_key_named_by_its_latest_row_and_one_name_of_two_keys_gets_their_heads(self):
        merged = threads.merge([row(1, "Endfield", 1, 0, key="aaaaaaaa-1"), row(2, "Endfield", 2, 0, key="bbbbbbbb-2")])
        self.assertEqual([(t["session"], t["yours"]) for t in merged],
                         [("Endfield (bbbbbbbb)", 2), ("Endfield (aaaaaaaa)", 1)])
        merged = threads.merge([row(1, "Endfield", 1, 0, key="aaaaaaaa-1"), row(3, "修端口", 0, 3, key="aaaaaaaa-1")])
        self.assertEqual([(t["session"], t["yours"], t["agent"]) for t in merged], [("修端口", 1, 3)])


if __name__ == "__main__":
    unittest.main()
