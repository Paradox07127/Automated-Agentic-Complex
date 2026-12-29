"""The installed mocap service's process, with a small HTTP server in place of mocap/server.py."""
from pathlib import Path
import tempfile
import threading
import unittest
import urllib.request

import support
from infra import plugins
from mocap.installed import Server

# The live routes test reads the real startup line with the installed service's parser.
SCRIPT = """import argparse, http.server
p = argparse.ArgumentParser()
p.add_argument('--host', default='127.0.0.1')
p.add_argument('--port', type=int)
args, _ = p.parse_known_args()
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200); self.end_headers(); self.wfile.write(b'{"ok": true}')
    def log_message(self, *a): pass
srv = http.server.HTTPServer(('127.0.0.1', args.port), H)
print(f'mocap service listening on http://{args.host}:{srv.server_port}', flush=True)
srv.serve_forever()
"""


class ServerTest(unittest.TestCase):
    def setUp(self):
        support.enable_plugins(self, "motion_capture")
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        root = Path(directory.name)
        self.payload = root / "payload"
        support.component_python(self.payload)
        (root / "server.py").write_text(SCRIPT, encoding="utf-8")
        self.server = Server(root / "run", lambda: self.payload, root / "server.py")
        self.addCleanup(self.server.close)

    def test_it_runs_while_used_and_stops_once_idle(self):
        self.server.IDLE_S, self.server.POLL_S = 0.05, 0.01
        left = self.server.root / "tmp/mocap-killed/video.mp4"  # of a run that was killed
        left.parent.mkdir(parents=True)
        left.write_bytes(b"video")
        self.assertIsNone(self.server.status().server_pid)
        with self.server.running() as (url, _):
            with self.server.running() as (other, _):
                self.assertEqual(other, url)
            self.assertFalse(left.parent.exists())
            # Well past idle, the outer request still needs the process.
            self.assertIsNone(self.server.wait_for(lambda s: s.state != "ready", 0.15))
            self.assertEqual(urllib.request.urlopen(url + "/v1/health", timeout=5).status, 200)
        support.until(self, lambda: self.server.status().server_pid is None)
        self.assertEqual(self.server.status().state, "stopped")
        with self.assertRaises(OSError):
            urllib.request.urlopen(url + "/v1/health", timeout=1)
        with self.server.running() as (url, _):  # and again after an idle stop
            self.assertEqual(urllib.request.urlopen(url + "/v1/health", timeout=5).status, 200)

    def test_a_use_right_after_it_was_told_to_rest_keeps_it_or_waits_for_the_next_start(self):
        with self.server.running() as (url, _):
            pass
        with self.server._cond:  # the watcher has not looked yet
            self.server.rest()
            with self.server.running(10) as (again, _):
                self.assertEqual(again, url)
        self.server.rest()
        with self.server.running() as (url, _):
            self.assertEqual(urllib.request.urlopen(url + "/v1/health", timeout=5).status, 200)
        self.server.rest()
        support.until(self, lambda: self.server.status().server_pid is None)
        self.assertEqual(self.server.status().state, "stopped")

    def test_switched_off_while_it_starts_it_stays_stopped(self):
        self.server.script.write_text("import time; time.sleep(60)", encoding="utf-8")
        got = []

        def use():
            with self.server.running() as (url, _):
                got.append(url)
        waiting = threading.Thread(target=use, daemon=True)
        waiting.start()
        support.until(self, lambda: self.server.status().server_pid is not None)
        plugins.resolved["motion_capture"] = False
        self.server.recheck()
        waiting.join(5)
        self.assertEqual((got, self.server.status().state), ([None], "stopped"))

    def test_switched_off_and_on_while_it_is_used_it_stops_and_runs_again(self):
        with self.server.running():
            first = self.server.status().server_pid
            plugins.resolved["motion_capture"] = False
            self.server.recheck()
            support.until(self, lambda: self.server.status().server_pid is None)
            with self.server.running() as (url, _):
                self.assertIsNone(url)
            self.assertEqual(self.server.status().state, "stopped")
            plugins.resolved["motion_capture"] = True
            self.server.recheck()
            support.until(self, lambda: self.server.status().state == "ready")
            self.assertNotEqual(self.server.status().server_pid, first)

    def test_switched_on_again_unused_it_waits_for_its_next_use(self):
        with self.server.running():
            pass
        for on in (False, True):
            plugins.resolved["motion_capture"] = on
            self.server.recheck()
            support.until(self, lambda: self.server.status().server_pid is None)
        self.assertEqual(self.server.status().state, "stopped")
        with self.server.running() as (url, _):
            self.assertIsNotNone(url)
