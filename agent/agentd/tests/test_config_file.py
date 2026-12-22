"""config.json's one writer: merges under config.json.lock, refuses an unreadable file, and keeps every key when two
processes write in turn (on Windows too)."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import time
import unittest

AGENTD = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(AGENTD))

from brain.product_guide import _write_config_json  # noqa: E402
from infra import config_file  # noqa: E402

WRITER = """
import sys
sys.path.insert(0, sys.argv[1])
from infra import config_file
for n in range(int(sys.argv[4])):
    config_file.update(sys.argv[2], lambda body: body.__setitem__(f"{sys.argv[3]}{n}", n))
"""


class ConfigFileTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.path = Path(folder.name) / "config.json"
        self.lock = Path(f"{self.path}.lock")

    def test_chat_setting_change_leaves_an_unreadable_config_as_it_was(self):
        for text in ('{"plugins": {"light_ai": true}, "mute": fal', '["mute"]'):
            with self.subTest(text=text):
                self.path.write_text(text, encoding="utf-8")
                with self.assertRaises(config_file.ConfigUnreadable):
                    _write_config_json(self.path, {"daily_brief": True}, {"mute": True})
                self.assertEqual(self.path.read_text(encoding="utf-8"), text)
                self.assertFalse(self.lock.exists())

    def test_merges_into_the_file_in_the_shells_format(self):
        self.path.write_text(json.dumps({"plugins": {"light_ai": True}, "guide_seen": ["a"]}), encoding="utf-8")
        _write_config_json(self.path, {"daily_brief": True}, {"voice_provider": "声"})
        self.assertEqual(self.path.read_text(encoding="utf-8"), json.dumps(
            {"guide_seen": ["a"], "plugins": {"daily_brief": True, "light_ai": True}, "voice_provider": "声"},
            ensure_ascii=False, indent=2))
        self.assertFalse(self.lock.exists())

    def test_two_processes_writing_in_turn_keep_every_key(self):
        count = 60
        writers = [subprocess.Popen([sys.executable, "-I", "-c", WRITER, str(AGENTD), str(self.path), prefix, str(count)])
                   for prefix in ("a", "b")]
        for writer in writers:
            self.assertEqual(writer.wait(timeout=60), 0)
        body = json.loads(self.path.read_text(encoding="utf-8"))
        self.assertEqual(set(body), {f"{prefix}{n}" for prefix in ("a", "b") for n in range(count)})
        self.assertFalse(self.lock.exists())

    def test_a_lock_that_cannot_be_deleted_fails_no_committed_update(self):
        def change(body):
            # unlink refuses a directory, as Windows refuses a file another process has open.
            self.lock.unlink()
            self.lock.mkdir()
            body["mute"] = True
        config_file.update(self.path, change)
        self.assertEqual(json.loads(self.path.read_text(encoding="utf-8")), {"mute": True})

    def test_a_stale_lock_that_cannot_be_deleted_refuses_the_write_as_unreadable(self):
        self.lock.mkdir()
        self.addCleanup(self.lock.rmdir)
        old = time.time() - config_file.LOCK_STALE_S - 5
        os.utime(self.lock, (old, old))
        with self.assertRaises(config_file.ConfigUnreadable):
            _write_config_json(self.path, {}, {"mute": True})
        self.assertFalse(self.path.exists())

    def test_a_held_lock_makes_the_writer_wait_and_a_stale_one_is_removed(self):
        self.lock.touch()
        writer = threading.Thread(target=config_file.update, args=(self.path, lambda body: body.update(mute=True)))
        writer.start()
        time.sleep(0.2)
        self.assertFalse(self.path.exists())
        self.lock.unlink()
        writer.join(timeout=5)
        self.assertEqual(json.loads(self.path.read_text(encoding="utf-8")), {"mute": True})

        self.lock.touch()
        old = time.time() - config_file.LOCK_STALE_S - 5
        os.utime(self.lock, (old, old))
        config_file.update(self.path, lambda body: body.update(mute=False))
        self.assertEqual(json.loads(self.path.read_text(encoding="utf-8")), {"mute": False})
        self.assertFalse(self.lock.exists())


if __name__ == "__main__":
    unittest.main()
