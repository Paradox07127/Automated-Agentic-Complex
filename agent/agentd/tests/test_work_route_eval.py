"""The comparison of two versions of the tool texts: what counts as a difference, and that a failed call is no wrong pick."""
import importlib.util
import json
from pathlib import Path
import subprocess
import unittest
from unittest import mock

SPEC = importlib.util.spec_from_file_location("work_route_eval_run", Path(__file__).with_name("work_route_eval") / "run.py")
run = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(run)


class WorkRouteEvalTests(unittest.TestCase):
    def test_a_verdict_needs_a_lopsided_split(self):
        for gained, lost, said in ((0, 0, "cannot tell"), (5, 0, "cannot tell"), (6, 0, "better"), (0, 6, "worse"),
                                   (8, 2, "cannot tell"), (9, 1, "better"), (1, 9, "worse")):
            self.assertEqual(run.verdict(gained, lost)[0], said, (gained, lost))

    def test_a_call_that_never_reached_the_model_stops_the_run(self):
        answer = json.dumps({"is_error": True, "subtype": "success", "result": "not signed in"})
        with mock.patch.object(run.subprocess, "run", return_value=subprocess.CompletedProcess([], 1, answer)):
            with self.assertRaisesRegex(RuntimeError, "not signed in"):
                run.ask("haiku", "", {"said": "hi", "work": [], "picks": [{"tool": "none"}]})


if __name__ == "__main__":
    unittest.main()
