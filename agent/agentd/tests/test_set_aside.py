"""A settings file that does not read is kept: set aside when damaged, left in place when it cannot be opened or moved."""
from contextlib import nullcontext
import logging
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from infra.set_aside import load_json  # noqa: E402

LOG = logging.getLogger("settings")


class LoadJsonTest(unittest.TestCase):
    def test_a_file_that_does_not_read_is_never_lost(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        path = root / "a.json"
        held = {"a.json.unreadable": b"first", "a.json.unreadable-2": b"second"}
        self.assertEqual(load_json(path, LOG), (None, False))
        for name, data in held.items():
            (root / name).write_bytes(data)
        for data, broken, found, after in (
                (b'{"a": 1}', None, ({"a": 1}, False), "a.json"),
                (b'{"a": 1}', "pathlib.Path.read_bytes", (None, True), "a.json"),
                (b'{"a', "os.replace", (None, True), "a.json"),
                (b'{"a', None, (None, False), "a.json.unreadable-3"),
                (b"[]", None, (None, False), "a.json.unreadable-4")):
            with self.subTest(data=data, broken=broken):
                path.write_bytes(data)
                with (patch(broken, side_effect=PermissionError(13, "in use")) if broken else nullcontext()), \
                        self.assertNoLogs(LOG) if found[0] else self.assertLogs(LOG, "WARNING"):
                    self.assertEqual(load_json(path, LOG), found)
                self.assertEqual((root / after).read_bytes(), data)
                self.assertEqual({name: (root / name).read_bytes() for name in held}, held)


if __name__ == "__main__":
    unittest.main()
