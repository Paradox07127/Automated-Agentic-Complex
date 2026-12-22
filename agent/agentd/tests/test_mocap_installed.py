"""The installed mocap service's process, with a small HTTP server in place of mocap/server.py."""
import http.server
import json
from pathlib import Path
import os
import shutil
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch
import urllib.request

import support
from infra.platform import COMPONENT_PLATFORM
from mocap.installed import Server

# Prints the line mocap/server.py prints once it listens.
SCRIPT = """import argparse, http.server
p = argparse.ArgumentParser()
p.add_argument('--port', type=int)
args, _ = p.parse_known_args()
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200); self.end_headers(); self.wfile.write(b'{"ok": true}')
    def log_message(self, *a): pass
srv = http.server.HTTPServer(('127.0.0.1', args.port), H)
print(f'mocap service listening on http://127.0.0.1:{srv.server_address[1]} backend=mock', flush=True)
srv.serve_forever()
"""


class Impostor(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200)
        self.end_headers()
        self.wfile.write(b'{"ok": true, "impostor": true}')

    def log_message(self, *args):
        pass


class ServerTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        root = Path(directory.name)
        self.payload = root / "payload"
        python = self.payload / "python"
        if COMPONENT_PLATFORM == "windows-x64":
            # python.exe with its DLLs; the ._pth names this Python's library, so nothing else is copied or linked.
            python.mkdir(parents=True)
            base = Path(sys.base_prefix)
            for file in (base / "python.exe", *base.glob("*.dll")):
                shutil.copy(file, python)
            library = f"python{sys.version_info.major}{sys.version_info.minor}._pth"
            (python / library).write_text(f"{base / 'Lib'}\n{base / 'DLLs'}\n", encoding="utf-8")
        else:
            (python / "bin").mkdir(parents=True)
            os.symlink(sys.executable, python / "bin/python3.12")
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

    def test_a_program_that_took_the_port_first_never_gets_the_pictures(self):
        impostor = http.server.HTTPServer(("127.0.0.1", 0), Impostor)
        threading.Thread(target=impostor.serve_forever, daemon=True).start()
        self.addCleanup(impostor.server_close)
        self.addCleanup(impostor.shutdown)
        # the port an earlier choice found free, which the other program took before the service bound it
        with patch("mocap.installed._free_port", lambda: impostor.server_port, create=True), self.server.running() as url:
            self.assertIsNotNone(url)
            self.assertNotIn("impostor", json.load(urllib.request.urlopen(url + "/v1/health", timeout=5)))

    def test_without_the_component_nothing_starts(self):
        self.installed = False
        with self.server.running() as url:
            self.assertIsNone(url)


if __name__ == "__main__":
    unittest.main()
