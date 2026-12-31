"""agentd answers /health while it starts, and runs without an optional subsystem that fails."""
import contextlib
import http.client
import json
import os
from pathlib import Path
import shutil
import socket
import sqlite3
import subprocess
import sys
import tempfile
import time
import unittest

AGENTD = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(AGENTD))

from infra.store import open_store  # noqa: E402
from infra.store_copy import StoreCopy  # noqa: E402
from support import home_env, saved_config, wait_for  # noqa: E402

# Runs main() with a task recovery that waits for a file, and a memory pipeline and a voice that fail to start, as asked by env.
MAIN = """
import os, signal, sys, time
sys.path.insert(0, os.environ["TEST_AGENTD"])
import server
server.watch_parent()
import daemon.main
from character_agent.services.memory_pipeline import MemoryPipeline
from daemon.agentd_server import AgentdServer
from character_agent.harness.discovery import DiscoveryService
# A Codex installed here would go on writing to the home the test deletes.
DiscoveryService._local_candidates = lambda self: []
if os.environ.get("TEST_LOCK_WAIT"):
    daemon.main.LOCK_WAIT = float(os.environ["TEST_LOCK_WAIT"])
release = os.environ.get("TEST_RELEASE")
if release:
    recover = AgentdServer.tell_cut_off
    def slow(self):
        while not os.path.exists(release):
            time.sleep(.02)
        return recover(self)
    AgentdServer.tell_cut_off = slow
if os.environ.get("TEST_BREAK_MEMORY"):
    def broken(self):
        raise RuntimeError("memory start fixture")
    MemoryPipeline.start = broken
if os.environ.get("TEST_BREAK_VOICE"):
    import daemon.start_voice
    def broken(*args, **kwargs):
        raise RuntimeError("voice start fixture")
    daemon.start_voice.make_provider = broken
if os.environ.get("TEST_LATE_DAMAGE"):  # as when the file is damaged only after the check
    daemon.main.restore = lambda *_: None
if os.environ.get("TEST_KILLED"):  # once the store is open
    daemon.main.start_storage.start = lambda *_: os._exit(9)
if os.environ.get("TEST_STOPPED"):  # once ui-runtime.json is there, with time to end before the start goes on
    apply = AgentdServer.apply_saved_settings
    def stopped(self, language):
        signal.raise_signal(signal.SIGTERM)
        self._shut.wait(1)
        return apply(self, language)
    AgentdServer.apply_saved_settings = stopped
daemon.main.main()
"""


def request(port, method, path, token=None, body=None):
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=3)
    headers = {"Authorization": f"Bearer {token}"} if token else {}
    if body is not None:
        headers["Content-Type"] = "application/json"
    try:
        conn.request(method, path, body, headers)
        response = conn.getresponse()
        return response.status, json.loads(response.read())
    finally:
        conn.close()


class MainStartupTest(unittest.TestCase):
    def start(self, stale=(), args=(), settings={}, home=None, **env):
        """stale: runtime file names a previous run left in the state directory; settings: more of what config.json holds; home: of an
        agentd that ended, to start again."""
        if home is None:
            self.tmp = tempfile.TemporaryDirectory()
            self.addCleanup(self.tmp.cleanup)
            home = Path(self.tmp.name)
            (home / ".claude").mkdir()
        self.state = home / "state"
        for name in stale:
            self.state.mkdir(mode=0o700, exist_ok=True)
            (self.state / name).write_text(json.dumps({"schema": 1, "base_url": "http://127.0.0.1:1", "ui_token": "old"}),
                                           encoding="utf-8")
        # /health answers during recovery, before ui-runtime.json names the port, so the port is picked first.
        with socket.socket() as probe:
            probe.bind(("127.0.0.1", 0))
            self.port = probe.getsockname()[1]
        self.process = subprocess.Popen(
            [sys.executable, "-I", "-c", MAIN, "--parent-pid", str(os.getpid()), "--port", str(self.port),
             "--state-dir", str(self.state),
             *saved_config(home, proactive_speech=False, mute=True, **settings), "--plugin-on", "screen_awareness",
             "--plugin-on", "personal_agent", "--plugin-on", "coding_sessions", *args],
            env=home_env(home, TEST_AGENTD=str(AGENTD), **env),
            # Windows agentd stops at its stdin's EOF: the shell gives it a pipe it closes to stop it.
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
        self.addCleanup(self.stop)
        deadline = time.monotonic() + 10
        while self.process.poll() is None and time.monotonic() < deadline:
            try:
                request(self.port, "GET", "/health")
                return
            except OSError:
                time.sleep(.02)
        self.process.kill()
        self.fail("agentd never answered /health:\n" + self.process.communicate()[0].decode(errors="replace"))

    def stop(self):
        if self.process.poll() is None:
            if sys.platform == "win32": self.process.stdin.close()
            else: self.process.terminate()
        try:
            self.output = self.process.communicate(timeout=10)[0].decode(errors="replace")
        except subprocess.TimeoutExpired:
            self.process.kill()
            self.output = self.process.communicate()[0].decode(errors="replace")

    def ready(self):
        deadline, body = time.monotonic() + 10, None
        while time.monotonic() < deadline:
            status, body = request(self.port, "GET", "/health")
            if body["status"] == "ok":
                # ui-runtime.json is written only once agentd is ready
                self.ui = json.loads((self.state / "ui-runtime.json").read_text(encoding="utf-8"))["ui_token"]
                return status, body
            time.sleep(.02)
        self.fail(f"agentd did not become ready: {body}")

    def test_starting_loads_no_numpy(self):
        # The app holds no bytecode of numpy, so each start would compile it again.
        code = f"import sys; sys.path.insert(0, {str(AGENTD)!r}); import daemon.main; sys.exit('numpy' in sys.modules)"
        self.assertEqual(subprocess.run([sys.executable, "-I", "-c", code], timeout=30).returncode, 0)

    def test_a_stop_while_the_start_still_reads_the_stores_ends_it_cleanly(self):
        with tempfile.TemporaryDirectory() as home:
            state = Path(home) / "state"
            ended = subprocess.run([sys.executable, "-I", "-c", MAIN, "--port", "0", "--state-dir", str(state)],
                                   env=home_env(home, TEST_AGENTD=str(AGENTD), TEST_STOPPED="1"), stdin=subprocess.DEVNULL,
                                   stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=30)
            self.assertEqual((ended.returncode, b"agentd: shut down cleanly" in ended.stdout, (state / "ui-runtime.json").exists()),
                             (0, True, False), ended.stdout.decode(errors="replace"))

    def test_a_file_no_character_names_leaves_the_library_after_the_start(self):
        library = Path(tempfile.mkdtemp()) / "character-libraries/main"
        self.addCleanup(shutil.rmtree, library.parents[1])
        left = library / "packages/gone/1.0.0.acchar"
        left.parent.mkdir(parents=True)
        left.write_bytes(b"")
        (library / "current.json").write_text(json.dumps({"schema": "endfield-character-library/v2", "revision": 1, "characters": []}),
                                              encoding="utf-8")
        self.start(args=("--character-catalog", str(library / "current.json")))
        self.ready()
        deadline = time.monotonic() + 10
        while left.exists() and time.monotonic() < deadline: time.sleep(.02)
        self.assertFalse(left.exists())

    def test_a_character_catalog_that_does_not_read_leaves_the_rest_running(self):
        library = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, library)
        (library / "current.json").write_text("{", encoding="utf-8")
        self.start(args=("--character-catalog", str(library / "current.json")))
        self.ready()

    def test_health_answers_starting_until_recovery_finishes_and_other_routes_wait(self):
        release = Path(tempfile.mkdtemp()) / "release"
        self.addCleanup(lambda: (release.unlink(missing_ok=True), release.parent.rmdir()))
        runtime = ("ui-runtime.json", "events-runtime.json", "integration-runtime.json")
        self.start(runtime, TEST_RELEASE=str(release))
        deadline = time.monotonic() + 10
        while request(self.port, "GET", "/health")[1].get("stage") != "recovery" and time.monotonic() < deadline:
            time.sleep(.02)
        self.assertEqual(request(self.port, "GET", "/health"),
                         (200, {"status": "starting", "stage": "recovery", "degraded": [], "c6_contract": "v1"}))
        # A previous run's runtime files are gone before serving: no client starts with their stale tokens.
        self.assertEqual([name for name in runtime if (self.state / name).exists()], [])
        # Any token, stale or none, waits: the ui token is not published until ready.
        self.assertEqual(request(self.port, "GET", "/state"), (503, {"error": "starting"}))
        self.assertEqual(request(self.port, "GET", "/state", "previous-run-token"), (503, {"error": "starting"}))
        hook = (self.state / "hook.token").read_text(encoding="utf-8").strip()
        self.assertEqual(request(self.port, "POST", "/hook/claude", hook, b"{}"), (503, {"error": "starting"}))
        release.touch()
        self.assertEqual(self.ready(), (200, {"status": "ok", "degraded": [], "c6_contract": "v1"}))
        self.assertEqual(request(self.port, "GET", "/state", self.ui)[0], 200)
        self.assertTrue((self.state / "events-runtime.json").exists())
        # 外部智能体接入 is off: what its program reads tells it so.
        self.assertIsNone(json.loads((self.state / "integration-runtime.json").read_text(encoding="utf-8"))["integration_token"])
        self.stop()
        self.assertEqual(self.process.returncode, 0, self.output)
        self.assertEqual([name for name in runtime if (self.state / name).exists()], [])

    def test_a_second_agentd_on_the_same_folder_ends_and_leaves_the_first_ones_files(self):
        self.start()
        self.ready()
        files = {path.name: path.read_bytes() for path in self.state.glob("*-runtime.json")}
        second = subprocess.run([sys.executable, "-I", "-c", MAIN, "--port", "0", "--state-dir", str(self.state)],
                                env=home_env(self.tmp.name, TEST_AGENTD=str(AGENTD), TEST_LOCK_WAIT="0.2"),
                                stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=20)
        self.assertEqual(second.returncode, 1, second.stdout)
        self.assertIn(b"another agentd is still running", second.stdout)
        trace = self.state / "trace-archive" / "old.jsonl"
        trace.parent.mkdir(exist_ok=True)
        trace.write_bytes(b"kept")
        reset = subprocess.run([sys.executable, "-I", str(AGENTD / "server.py"), "--state-dir", str(self.state), "--reset-local-data"],
                               env=home_env(self.tmp.name), capture_output=True, timeout=20)
        self.assertEqual((reset.returncode, json.loads(reset.stdout).get("error"), trace.exists()), (1, "state_in_use", True))
        self.assertEqual({path.name: path.read_bytes() for path in self.state.glob("*-runtime.json")}, files)
        self.assertEqual(request(self.port, "GET", "/state", self.ui)[0], 200)

    def test_a_damaged_main_store_ends_it_with_a_code_of_its_own_and_stays_as_it_was(self):
        with tempfile.TemporaryDirectory() as folder:
            store = Path(folder) / "agentd.sqlite"
            with contextlib.closing(sqlite3.connect(store)) as db:
                db.execute("CREATE TABLE facts (text TEXT)")
                db.executemany("INSERT INTO facts VALUES (?)", [("x" * 4000,)] * 9)
                db.commit()
            whole = store.read_bytes()
            store.unlink()
            with contextlib.closing(open_store(store)) as db:  # one page that only a later step of the start reads
                page = db.execute("SELECT rootpage FROM sqlite_master WHERE name = 'episodes'").fetchone()[0]
                size = db.execute("PRAGMA page_size").fetchone()[0]
            later = bytearray(store.read_bytes())
            later[(page - 1) * size:page * size] = b"x" * size
            for name, left in (("rubbish", b"not a database " * 512), ("cut short", whole[:len(whole) // 2]), ("one page", bytes(later))):
                with self.subTest(name):
                    store.write_bytes(left)
                    ended = subprocess.run([sys.executable, "-I", str(AGENTD / "server.py"), "--port", "0", "--state-dir", folder],
                                           env=home_env(folder), stdin=subprocess.DEVNULL,
                                           capture_output=True, text=True, encoding="utf-8", timeout=20)
                    self.assertRegex(ended.stderr.splitlines()[-1], "error: store_damaged: .*agentd.sqlite")
                    self.assertEqual((ended.returncode, store.read_bytes()), (2, left))

    def test_a_damaged_main_store_is_replaced_by_its_copy_and_the_user_is_told(self):
        self.start()
        self.ready()
        self.assertEqual(request(self.port, "POST", "/memory/facts", self.ui, json.dumps({"text": "喜欢茶"}))[0], 201)
        copy, store = self.state / "agentd.backup.sqlite", self.state / "agentd.sqlite"
        self.stop()
        with contextlib.closing(open_store(store)) as db:
            copies = StoreCopy(db, print)
            copy.unlink(missing_ok=True)
            copies.tick()
            copies.thread.join(20)
            made = time.strftime("%Y-%m-%d %H:%M", time.localtime(copy.stat().st_mtime))
            page = db.execute("SELECT rootpage FROM sqlite_master WHERE name = 'facts'").fetchone()[0]
        with store.open("r+b") as file:
            file.seek((page - 1) * 4096)
            file.write(b"x" * 4096)
        # Seen only while it runs: it ends as one the shell starts again.
        late = subprocess.run([sys.executable, "-I", "-c", MAIN, "--port", "0", "--state-dir", str(self.state)],
                              env=home_env(self.tmp.name, TEST_AGENTD=str(AGENTD), TEST_LATE_DAMAGE="1"), stdin=subprocess.DEVNULL,
                              stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=20)
        self.assertEqual((late.returncode, b"store_damaged" in late.stdout, copy.exists()), (1, False, True), late.stdout)
        # The start that puts the copy in place ends before the user is told.
        cut = subprocess.run([sys.executable, "-I", "-c", MAIN, "--port", "0", "--state-dir", str(self.state)],
                             env=home_env(self.tmp.name, TEST_AGENTD=str(AGENTD), TEST_KILLED="1"), stdin=subprocess.DEVNULL,
                             stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=20)
        self.assertEqual((cut.returncode, copy.exists()), (9, False), cut.stdout)
        self.start(home=Path(self.tmp.name))
        self.ready()
        self.assertEqual([fact["text"] for fact in request(self.port, "GET", "/memory", self.ui)[1]["facts"]], ["喜欢茶"])
        told = lambda: [m["text"] for m in request(self.port, "GET", "/desktop/inbox", self.ui)[1]["recent"]]  # noqa: E731
        self.assertTrue(wait_for(told, 5))
        self.assertEqual(told(), [f"存放对话和记忆的文件损坏了，已经换成 {made} 的备份。那之后的对话、记忆、提醒和任务都没有了"])
        records = [json.loads(line) for path in Path(self.tmp.name).rglob("agentd-error.jsonl") for line in path.read_text(encoding="utf-8").splitlines()]
        self.assertEqual([record["code"] for record in records], ["store_restored"])
        self.assertTrue((self.state / "agentd.sqlite.unreadable").exists())
        self.stop()
        self.start(home=Path(self.tmp.name))
        self.ready()
        self.assertEqual(told(), [])

    def test_memory_start_failure_leaves_agentd_running_and_named_in_health(self):
        self.start(TEST_BREAK_MEMORY="1")
        status, body = self.ready()
        self.assertEqual(status, 200)
        self.assertEqual(body["degraded"], ["memory_pipeline"])
        self.assertEqual(request(self.port, "GET", "/state", self.ui)[0], 200)
        self.stop()
        self.assertIn("memory start fixture", self.output)

    def test_a_voice_that_cannot_start_leaves_agentd_running_without_speech(self):
        self.start(settings={"voice_provider": "gsv_api", "services": {"tts_api": {"mode": "url", "url": "http://127.0.0.1:9"}}},
                   TEST_BREAK_VOICE="1")
        self.assertEqual(self.ready()[1]["degraded"], ["speech"])
        tts = request(self.port, "GET", "/diag/state", self.ui)[1]["connections"]["tts"]
        self.assertEqual((tts["configured"], tts["provider"], tts["state"], tts["reason"]), (False, "none", "off", "start_failed"))
        self.stop()
        self.assertIn("voice start fixture", self.output)
