import glob
import os
import unittest

from unittest.mock import patch
from validate import check

HERE = os.path.dirname(os.path.abspath(__file__))


def read(name):
    with open(os.path.join(HERE, "examples", name), encoding="utf-8") as f:
        return f.readlines()


class ExamplesTest(unittest.TestCase):
    def test_valid_examples_pass(self):
        names = sorted(os.path.basename(p) for p in glob.glob(os.path.join(HERE, "examples", "ok-*.ndjson")))
        for name in names:
            with self.subTest(name):
                self.assertIsNone(check(read(name)))

    def test_invalid_examples_are_refused(self):
        names = sorted(os.path.basename(p) for p in glob.glob(os.path.join(HERE, "examples", "bad-*.ndjson")))
        for name in names:
            with self.subTest(name):
                err = check(read(name))
                self.assertIsNotNone(err)

    @patch("validate.MAX_FRAME", 256)
    def test_frame_size_counts_the_newline(self):
        frame = '{"v": 1, "seq": 1, "type": "error", "code": "x", "message": "%s"}'
        pad = 256 - len(frame % "") - 1
        self.assertIsNone(check([frame % ("a" * pad) + "\n"]))
        self.assertIsNotNone(check([frame % ("a" * (pad + 1)) + "\n"]))


if __name__ == "__main__":
    unittest.main()
