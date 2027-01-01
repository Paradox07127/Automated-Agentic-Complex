"""The installed motion service, with a small HTTP server in place of motion/server.py."""
import json
import logging
import os
from pathlib import Path
import threading
from types import SimpleNamespace
from unittest import mock

import support
import component_index_fixture as catalog
import test_components_store as packages
import test_motion_generate as walk
import test_motion_performer as base
from components.index import Index
from components.store import Store
from daemon.error_record import ErrorLog, _Raised
from infra.platform import COMPONENT_PLATFORM
from infra.service_http import ServiceError
from motion.installed import COMPONENT, OLDEST, WEIGHTS, InstalledProvider, Server
from motion.performer import Performer

# Prints the line motion/server.py prints once it listens. It takes a moment to start and to generate.
SCRIPT = """import argparse, http.server, io, json, pathlib, time, traceback, zipfile
p = argparse.ArgumentParser()
p.add_argument('--port', type=int)
p.add_argument('--token-file', type=pathlib.Path)
p.add_argument('--backend')
p.add_argument('--hymotion')
args, _ = p.parse_known_args()
token = args.token_file.read_text(encoding='utf-8')
time.sleep(0.3)
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        body = json.dumps({'ok': True, 'format': 'endfield-soma30-npz/v1', 'model': f'{args.backend}-test {pathlib.Path(args.hymotion or ".").parent.parent.name}'.strip(), 'capabilities': {'root': args.hymotion is None, 'segments': 4, 'max_seconds': 10},
                           'parameters': {'steps': {'min': 1, 'max': 10, 'default': 8}}, 'joints': []}).encode()
        if self.path == '/v1/generate':
            self.rfile.read(int(self.headers['Content-Length']))
            if (args.token_file.parent / 'full').exists():
                try:
                    raise RuntimeError('MPS backend out of memory (MPS allocated: 9 GB) while reading /Users/jane/song.wav')
                except RuntimeError:
                    traceback.print_exc()
                self.send_response(500)
                self.end_headers()
                return
            time.sleep(0.6)
            motion = io.BytesIO()
            with zipfile.ZipFile(motion, 'w') as archive:
                for name in ('fps', 'posed_joints', 'global_rot_mats', 'foot_contacts', 'smooth_root_pos'):
                    archive.writestr(name + '.npy', b'')
            body = motion.getvalue()
        self.send_response(200 if self.headers.get('Authorization') == f'Bearer {token}' else 401)
        self.end_headers()
        self.wfile.write(body)
    do_POST = do_GET
    def log_message(self, *a): pass
srv = http.server.ThreadingHTTPServer(('127.0.0.1', args.port), H)
print(f'listening on 127.0.0.1:{srv.server_address[1]} model ARDY-test device cpu', flush=True)
srv.serve_forever()
"""


class InstalledMotionTest(base.MotionCase):
    def setUp(self):
        super().setUp()
        self.store = self.server.component_store = Store(self.state / "components")
        self.server.component_index = Index(None)
        (self.state / "server.py").write_text(SCRIPT, encoding="utf-8")
        self.installed = Server(self.state / "run", lambda: self.store.payload(COMPONENT, OLDEST), self.state / "server.py",
                                lambda: self.settings.model, self.store.payload)
        self.addCleanup(self.installed.close)
        self.provider = InstalledProvider(self.installed)
        self.provider.skeleton = lambda url, token: {}

    def install(self, version=OLDEST):
        folder = self.store.root / COMPONENT / version
        support.component_python(folder / "payload")
        (folder / "component.json").write_text(json.dumps({"platform": "macos-arm64", "bytes": 1}), encoding="utf-8")
        (self.store.root / "installed.json").write_text(json.dumps({COMPONENT: version}), encoding="utf-8")

    def test_a_model_that_runs_out_of_memory_is_recorded_with_what_ran(self):
        self.install()
        lines = []
        log = logging.getLogger("voice.providers.local_proc")
        handler = _Raised(ErrorLog(lines.append))
        log.addHandler(handler)
        self.addCleanup(log.removeHandler, handler)
        self.installed.root.mkdir(parents=True, exist_ok=True)
        (self.installed.root / "full").touch()
        with self.assertRaises(ServiceError):
            self.provider.generate(COMPONENT, "the user's", [("waves", 2.0)], timeout=20)
        [record] = map(json.loads, lines)
        self.assertEqual({key: record[key] for key in ("code", "cause", "stage", "req", "pid")},
                         {"code": "engine_failed", "cause": "gpu_out_of_memory", "stage": "running", "req": "engine motion",
                          "pid": self.installed.status().server_pid})
        self.assertEqual(record["engine"], {"version": OLDEST, "model": "ardy",
                                            "device": "cuda" if COMPONENT_PLATFORM == "windows-x64" else "mps"})
        [link] = record["errors"]
        self.assertEqual(link["type"], "RuntimeError")
        self.assertRegex(link["at"][0], r"^services/motion/server\.py:\d+:0$")
        self.assertNotIn("jane", lines[0])

    def test_every_request_finds_the_service_whenever_it_last_started_and_keeps_it_running(self):
        self.install()
        self.installed.IDLE_S = 0.2
        ask = lambda timeout: self.provider.generate(COMPONENT, "the user's", [("waves", 2.0), ("bows", 2.0)], timeout=timeout)  # noqa: E731
        with self.assertRaisesRegex(ServiceError, "timeout"):
            self.provider.generate(COMPONENT, None, [("waves", 2.0)], timeout=0.05)
        support.until(self, lambda: self.installed.status().state == "ready")  # it went on starting
        self.provider.health(COMPONENT, None)
        first, token_file = self.installed.status(), self.installed.root / "token"
        self.assertEqual(token_file.read_text(encoding="utf-8"), first.token)
        if os.name == "posix":
            self.assertEqual(token_file.stat().st_mode & 0o777, 0o600)
        self.assertTrue(ask(10))  # takes longer than the idle time
        self.assertEqual(self.installed.status().server_pid, first.server_pid)
        support.until(self, lambda: self.installed.status().server_pid is None)
        self.assertEqual(self.provider.parameters(COMPONENT)["steps"]["max"], 10)
        self.assertTrue(ask(10))  # two parts, which only the health read before the stop allows
        self.assertNotIn(self.installed.status().token, (None, first.token))

    def test_its_model_is_in_memory_only_from_a_chat_turn_until_five_idle_minutes_or_until_she_hides(self):
        self.install()
        motion = self.server.motion = Performer(self.settings, self.server.registry.publish_event, lambda: base.fixture_package(self.state / "pkg"),
                                                self.state / "cache", offer=lambda spec: (True, None), client=self.provider,
                                                retarget=base.FakeRetarget, installed=self.installed, service_url=COMPONENT)
        running = lambda: self.installed.status().server_pid is not None  # noqa: E731
        ready = lambda: self.installed.status().state == "ready" and not self.installed._streams  # noqa: E731
        self.server.desk, self.server.character = SimpleNamespace(visible=lambda on: None), "birch"
        self.server.set_avatar(True, "user")
        motion.request(walk.request())  # a walk of her own plays the game's clip instead
        support.until(self, lambda: any(e.get("event") == "motion" and e["reason"] == "no_service" for e in self.server.registry.intents))
        self.assertFalse(running())
        motion.prewarm("generated")
        support.until(self, ready)
        self.assertEqual(self.installed.idle_s(), 300)
        self.installed.IDLE_S = 0.1
        support.until(self, lambda: not running())
        del self.installed.IDLE_S
        motion.prewarm("generated")
        support.until(self, ready)
        self.server.set_avatar(False, "user")
        support.until(self, lambda: not running())

    def test_hiding_her_ends_a_start_at_once_and_a_motion_being_made_keeps_it_no_longer(self):
        self.install()
        motion = self.server.motion = Performer(self.settings, lambda *args: None, lambda: base.fixture_package(self.state / "pkg"),
                                                self.state / "cache", offer=lambda spec: (True, None), client=self.provider, trace=self.trace,
                                                retarget=base.FakeRetarget, installed=self.installed, service_url=COMPONENT,
                                                generation=lambda: 4)
        gone = lambda: self.installed._thread is None  # noqa: E731
        (self.state / "server.py").write_text(SCRIPT.replace("time.sleep(0.3)", "time.sleep(60)"), encoding="utf-8")
        for ask in (lambda: motion.prewarm("generated"), lambda: motion.start([("waves", 2.0)], 4, "trace-1")):
            motion.show(True)
            ask()
            support.until(self, lambda: self.installed.status().server_pid is not None)
            motion.show(False)
            support.until(self, gone, timeout=3)
        (self.state / "server.py").write_text(SCRIPT, encoding="utf-8")
        motion.show(True)
        with mock.patch("motion.performer.PERFORM_BUDGET", 20.0):
            motion.start([("bows", 2.0)], 4, "trace-2")
            support.until(self, lambda: motion._sending and self.installed._streams)
            motion.show(False)
            support.until(self, gone)

    def test_its_text_encoder_loads_as_it_starts_unless_it_is_to_leave_the_card_free(self):
        self.installed.root.mkdir()
        for platform, warms, told in (("windows-x64", True, True), ("windows-x64", False, False), ("macos-arm64", True, False)):
            self.installed.warms = lambda: warms
            with mock.patch("motion.installed.COMPONENT_PLATFORM", platform):
                self.assertEqual("--warm" in self.installed._options(self.state, {})[0], told)

    def test_her_body_is_read_while_the_service_still_starts(self):
        self.install()
        read, before = threading.Event(), []

        def retarget(package, cache_dir):
            read.set()
            return base.FakeRetarget(package, cache_dir)
        motion = self.server.motion = Performer(self.settings, lambda *args: None, lambda: base.fixture_package(self.state / "pkg"),
                                                self.state / "cache", offer=lambda spec: (True, None), client=self.provider,
                                                retarget=retarget, installed=self.installed, service_url=COMPONENT)
        motion.show(True)
        with mock.patch.object(motion, "_start_service", lambda ended: before.append(read.wait(5))):
            motion.prewarm("generated")
            support.until(self, lambda: before)
        self.assertEqual(before, [True])

    def test_the_first_motion_waits_for_a_service_that_starts_for_longer_than_a_question_to_it_may_take(self):
        self.install()
        motion = self.server.motion = Performer(self.settings, lambda *args: None, lambda: base.fixture_package(self.state / "pkg"),
                                                self.state / "cache", offer=lambda spec: (True, None), client=self.provider, trace=self.trace,
                                                retarget=base.FakeRetarget, installed=self.installed, service_url=COMPONENT,
                                                generation=lambda: 4)
        motion.show(True)
        with mock.patch("motion.provider.DOCUMENT_TIMEOUT", 0.25), mock.patch("motion.performer.PERFORM_BUDGET", 20.0):
            motion.start([("waves", 2.0)], 4, "trace-1")
            support.until(self, lambda: self.traced)
        self.assertEqual([(kind, attrs.get("reason")) for kind, _, attrs in self.traced], [("motion.published", None)])

    def test_a_motion_the_user_tries_is_made_when_she_hides_while_the_service_still_starts(self):
        self.install()
        motion = self.server.motion = Performer(self.settings, lambda *args: None, lambda: base.fixture_package(self.state / "pkg"),
                                                self.state / "cache", offer=lambda spec: (True, None), client=self.provider,
                                                retarget=base.FakeRetarget, installed=self.installed, service_url=COMPONENT)
        motion.show(True)
        made = []
        trying = threading.Thread(target=lambda: made.append(motion.try_motion("waves", 2.0)), daemon=True)
        with mock.patch("motion.provider.DOCUMENT_TIMEOUT", 0.25):
            trying.start()
            support.until(self, lambda: self.installed.status().state == "starting")
            motion.show(False)
            trying.join(20)
        self.assertEqual(len(made), 1)

    def test_an_update_ends_the_service_that_runs_from_the_old_files_and_the_next_request_runs_the_new_ones(self):
        self.install()
        data, entry = packages.archive(COMPONENT, "1.10", COMPONENT_PLATFORM, setup="")
        opener = catalog.FakeOpener({**catalog.listing([entry]), entry["url"]: data})
        self.store._opener = opener
        self.server.component_index = Index(catalog.INDEX_URL, COMPONENT_PLATFORM, opener, {"runtime.python": "3.13.9"})
        self.server.motion = Performer(self.settings, lambda *args: None, lambda: base.fixture_package(self.state / "pkg"),
                                       self.state / "cache", offer=lambda spec: (True, None), client=self.provider,
                                       retarget=base.FakeRetarget, installed=self.installed, service_url=COMPONENT)
        self.provider.health(COMPONENT, None)
        self.assertIsNotNone(self.installed.status().server_pid)
        self.request("POST", "/components/refresh", {})
        self.assertEqual(self.request("POST", "/components/install", {"id": COMPONENT, "version": "1.10"})[0], 202)
        support.until(self, lambda: self.store.jobs()[0]["state"] in ("done", "failed"))
        self.assertEqual((self.store.jobs()[0]["reason"], self.installed.status().server_pid), (None, None))
        self.assertFalse((self.store.root / COMPONENT / OLDEST).exists())
        self.provider.health(COMPONENT, None)
        self.assertIsNotNone(self.installed.status().server_pid)

    def test_it_works_as_soon_as_a_component_it_runs_with_is_installed_and_not_once_that_is_removed(self):
        self.server.motion = Performer(self.settings, lambda *args: None, lambda: base.fixture_package(self.state / "pkg"),
                                       self.state / "cache", offer=lambda spec: (True, None), client=self.provider,
                                       retarget=base.FakeRetarget, installed=self.installed, service_url=COMPONENT)
        self.server.motion.show(True)
        for version in (None, "1.1"):  # the second has the models of an earlier app's service
            with self.subTest(version), self.assertNoLogs("voice.providers.local_proc"):
                if version is not None:
                    self.install(version)
                self.assertEqual(self.request("POST", "/motion/test", {}), (200, {"ok": False, "reason": "no_service"}))
                self.server.motion.prewarm("generated")
                self.assertIsNone(self.installed.status().server_pid)
        self.install()
        self.assertEqual(self.request("GET", "/motion/settings")[1]["ranges"], {})
        self.assertEqual(self.installed.status().state, "stopped")  # looking at the settings loads no model
        # A first start that took most of its own time leaves the motion all of its time.
        clock, start = self.server.motion.clock, self.server.motion._start_service

        def slow_start(ended, seconds):
            start(ended, seconds)
            self.server.motion.clock = lambda: clock() + seconds
        with mock.patch.object(self.server.motion, "_start_service", slow_start):
            status, tested = self.request("POST", "/motion/test", {})
        self.assertEqual((status, tested["ok"], tested.get("model")), (200, True, "ardy-test"), tested)
        self.assertIsNotNone(self.installed.status().server_pid)
        self.assertEqual(self.request("GET", "/motion/settings")[1]["ranges"]["steps"]["max"], 10)
        self.assertEqual(self.request("POST", "/components/remove", {"id": COMPONENT})[0], 200)
        self.assertEqual((self.installed.status().server_pid, self.store.installed()), (None, []))
        self.assertEqual(self.request("POST", "/motion/test", {}), (200, {"ok": False, "reason": "no_service"}))

    def test_another_motion_model_runs_once_its_own_component_is_there_and_makes_no_motion_along_a_route(self):
        self.install()
        self.server.motion = Performer(self.settings, lambda *args: None, lambda: base.fixture_package(self.state / "pkg"),
                                       self.state / "cache", offer=lambda spec: (True, None), client=self.provider,
                                       retarget=base.FakeRetarget, installed=self.installed, service_url=COMPONENT)
        asked = lambda: self.request("POST", "/motion/test", {})[1]  # noqa: E731
        route = lambda: self.provider.generate(COMPONENT, None, [("walks", 2.0)], timeout=10, constraints={"root": []})  # noqa: E731
        self.assertEqual(asked()["model"], "ardy-test")
        self.assertTrue(route())
        self.settings.model = "hymotion"
        self.server.motion.renew()
        self.assertEqual(asked(), {"ok": False, "reason": "no_service"})
        weights = WEIGHTS["hymotion"]
        (self.store.root / weights / "1.0/payload").mkdir(parents=True)
        (self.store.root / "installed.json").write_text(json.dumps({COMPONENT: OLDEST, weights: "1.0"}), encoding="utf-8")
        self.assertEqual(asked()["model"], f"hymotion-test {weights}")
        with self.assertRaisesRegex(ServiceError, "unsupported_constraints"):
            route()
        self.assertEqual(self.request("POST", "/components/remove", {"id": weights})[0], 200)
        self.assertIsNone(self.installed.status().server_pid)
