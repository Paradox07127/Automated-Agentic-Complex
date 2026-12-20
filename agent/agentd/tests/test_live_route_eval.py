"""Selecting the paid collaboration router requires explicit consent."""
import contextlib
import io
from pathlib import Path
import sys
import unittest
from unittest.mock import Mock

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE / "live_route_eval"))

import run  # noqa: E402


class RunTest(unittest.TestCase):
    def test_model_router_needs_the_cost_flag(self):
        connect = Mock(side_effect=AssertionError("paid request without consent"))
        error = io.StringIO()
        with self.assertRaises(SystemExit), contextlib.redirect_stderr(error):
            run.main(["--router", "model"], connect=connect)
        self.assertIn("--i-accept-cost", error.getvalue())
        connect.assert_not_called()


if __name__ == "__main__":
    unittest.main()
