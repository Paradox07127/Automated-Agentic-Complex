import glob
import os
import unittest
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


if __name__ == "__main__":
    unittest.main()
