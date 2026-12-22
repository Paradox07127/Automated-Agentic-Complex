"""The installed mocap service's process, with a small HTTP server in place of mocap/server.py."""
from pathlib import Path
import os
import sys
import tempfile
import unittest
import urllib.request

import support
from infra.platform import COMPONENT_PLATFORM
from mocap.installed import Server

SCRIPT = """import argparse, http.server
p = argparse.ArgumentParser()
p.add_argument('--port', type=int)
args, _ = p.parse_known_args()
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200); self.end_headers(); self.wfile.write(b'{"ok": true}')
    def log_message(self, *a): pass
http.server.HTTPServer(('127.0.0.1', args.port), H).serve_forever()
"""


@unittest.skipIf(COMPONENT_PLATFORM == "windows-x64", "the payload's python.exe is a link here")
class ServerTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        root = Path(directory.name)
        self.payload = root / "payload"
        python = self.payload / "python/bin/python3.12"
        python.parent.mkdir(parents=True)
        os.symlink(sys.executable, python)
        (root / "server.py").write_text(SCRIPT, encoding="utf-8")
        self.installed = True
        self.server = Server(root / "run", lambda: self.payload if self.installed else None, root / "server.py")
        self.addCleanup(self.server.close)

    def test_it_runs_while_used_and_stops_once_idle(self):
        self.server.IDLE_S = 0.2
        self.assertIsNone(self.server.status().server_pid)
        with self.server.running() as url:
            with self.server.running() as other:
                self.assertEqual(other, url)
            support.until(self, lambda: self.server._users == 1)
            self.assertEqual(urllib.request.urlopen(url + "/v1/health", timeout=5).status, 200)
        support.until(self, lambda: self.server.status().state == "stopped")
        with self.assertRaises(OSError):
            urllib.request.urlopen(url + "/v1/health", timeout=1)
        with self.server.running() as url:  # and again after an idle stop
            self.assertEqual(urllib.request.urlopen(url + "/v1/health", timeout=5).status, 200)

    def test_without_the_component_nothing_starts(self):
        self.installed = False
        with self.server.running() as url:
            self.assertIsNone(url)


if __name__ == "__main__":
    unittest.main()
