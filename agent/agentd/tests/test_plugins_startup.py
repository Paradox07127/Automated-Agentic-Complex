"""Run main in an isolated process and inspect its workers at the ready boundary."""
import contextlib
import json
import os
from pathlib import Path
import random
import subprocess
import sys
import tempfile
import unittest

AGENTD = Path(__file__).resolve().parents[1]
IDS = ("light_ai", "voice", "screen_awareness", "screen_reading", "daily_brief", "coding_sessions", "personal_agent",
       "harness_bridge", "computer_use", "external_access", "motion_generation", "motion_capture",
       "dance", "card_game", "screen_live")
MANIFEST = json.loads((AGENTD.parents[1] / "protocol" / "plugins" / "plugins.json").read_text(encoding="utf-8"))
# The threads and timers every agentd starts, whatever its plug-ins.
ALWAYS = {"__main__.probe.<locals>.serve", "daemon.announce.AnnounceMixin._tick_loop", "daemon.main.flush_errors", "inbox",
          "stack", "observation.desktop_presence.PresenceFeed.run", "observation.spatial.Spatial._motion_loop",
          "observation.spatial.Spatial.run", "observation.user_now.UserNow.run"}
RUNTIME = {"light_ai", "screen_awareness", "screen_reading", "screen_live", "daily_brief", "personal_agent", "harness_bridge"}
# Each other thread or timer: the plug-ins any one of which running lets it start.
OWNERS = {"continuous-observation": {"screen_awareness"}, "observation-summary": {"screen_awareness"},
          "worklog": {"daily_brief"}, "role-observation-brief": {"daily_brief"},
          "role-observation-brief-request": {"daily_brief"},
          "personal-memory-maintenance": {"light_ai"}, "role-memory": {"light_ai"},
          "personal-job-0": {"personal_agent"}, "personal-job-1": {"personal_agent"},
          "personal-job-leases": {"personal_agent"}, "runtime-discovery-refresh": {"harness_bridge"},
          "chat-prewarm": {"light_ai", "harness_bridge"}, "idle-runner-cleanup": {"light_ai", "harness_bridge"},
          "session-logs": {"coding_sessions"}, "runtime-notice": RUNTIME,
          "character_agent.services.memory_service.MemoryJournal._schedule_purge.<locals>.purge": RUNTIME,
          "character_agent.services.store.RunStore._expire_items": RUNTIME}
# What a running plug-in starts in this fixture without being asked: a queued job and a chat line gone quiet.
STARTS = {"continuous-observation": "screen_awareness", "worklog": "daily_brief", "personal-memory-maintenance": "light_ai",
          "personal-job-0": "personal_agent", "personal-job-1": "personal_agent", "personal-job-leases": "personal_agent",
          "runtime-discovery-refresh": "harness_bridge"}
# The model calls she may make on her own, by the plug-ins that ask them.
ASKS = {"memory_extract": {"light_ai"}, "proactive_decide": {"light_ai"}, "thought": {"light_ai"}, "repeat": {"light_ai"},
        "review": {"light_ai"}, "facing_decide": {"screen_awareness"}, "observation_interpret": {"screen_awareness"},
        "observation_vision": {"screen_awareness", "screen_reading"}, "observation_summary": {"screen_awareness"},
        "observation_brief": {"daily_brief"}, "worklog_fast": {"daily_brief"}, "worklog_deep": {"daily_brief"}}
SEEDS = (0, 1, 28)


def probe():
    import sqlite3
    import threading
    import time
    from contextlib import closing
    from unittest.mock import patch

    sys.path[:0] = [str(AGENTD), str(AGENTD / "tests")]
    from character_agent.harness.discovery import DiscoveryService
    from character_agent.services.jobs import JobStore
    from character_agent.services.semantic import SemanticService
    from character_agent.services.workspace import WorkspaceService
    from daemon.main import AgentdServer, main
    from infra import paths, plugins
    from motion.performer import Performer
    from infra.store import open_store
    from observation.attention import AttentionStore
    from observation.blacklist import Blacklist
    from personal.memory import Memory
    from test_plugin_routes import request

    state = Path(sys.argv[sys.argv.index("--state-dir") + 1])
    state.mkdir(exist_ok=True)
    # Recovery starts the job workers only when there is queued work.
    with closing(open_store(paths.agentd_db(state))) as db:
        JobStore(Memory(db)).submit("fixture", {})
        if os.environ.get("TEST_SETTLE"):  # a line gone quiet long enough for memory extraction to ask the model
            from daemon.error_record import FILE
            from personal.history import History
            errors = state / "logs" / FILE
            errors.unlink(missing_ok=True)  # the error records of the run before on this state directory
            History(db, character_id="birch").record(
                turn_id=os.urandom(8).hex(), source="text", character_id="birch", persona_revision="1", user_text="I drink tea at nine",
                reply="Noted", state="completed", started_at=time.time() - 1200)

    directory = state / "character-agent" / "files"
    if os.environ.get("TEST_PLUGIN_RESET"):
        with closing(AttentionStore(paths.attention_db(state), Blacklist(paths.blacklist(state)))) as attention:
            attention.db.execute("INSERT INTO events_raw (ts, kind) VALUES (?, 'test')", (attention.clock(),))
            attention.db.commit()
        with closing(WorkspaceService(directory)) as workspace:
            workspace.create_scope(files=[str(paths.__file__)])

    started, asked = [], []  # every thread and timer started, every model call asked for, from here on
    begin, ask = threading.Thread.start, SemanticService.run

    def start(thread):
        target = getattr(thread, "_target", None) or getattr(thread, "function", None)
        started.append(f"{target.__module__}.{target.__qualname__}" if target is not None and
                       thread.name.startswith("Thread-") else thread.name)
        return begin(thread)

    def run(service, purpose, *args, **kwargs):
        asked.append(purpose)
        return ask(service, purpose, *args, **kwargs)

    observed = threading.Event()

    def candidates(_discovery):
        observed.wait(15)
        return []

    def serve(server):
        while server.startup_stage != "ready":
            time.sleep(.01)
        assert paths.ui_runtime(state).is_file()
        for thread in threading.enumerate():
            if thread.name == "mcp-entry-removal":
                thread.join(10)
        code, caps = request(server, "GET", "/capabilities")
        assert code == 200
        agent = server.character_agent
        services = {name: getattr(agent, name, None) is not None for name in
                    ("workspace", "discovery", "jobs", "observations", "observation_briefs", "worklog", "memory_pipeline")}
        snapshot = {"services": services, "workers": [t.name for t in threading.enumerate()], "caps": caps,
                    "integration": (state / "integration-runtime.json").is_file(), "degraded": server.degraded,
                    "attention": server.attention is not None, "tally": server.tally is not None}
        if os.environ.get("TEST_USER_COARSE"):
            snapshot["coarse"] = request(server, "POST", "/user/coarse", {"ts": time.time(), "idle_s": 0})[0]
            snapshot["attention_db"] = paths.attention_db(state).exists()
            snapshot["privacy_rules"] = paths.blacklist(state).exists()
            snapshot["ambient_capture"] = server.capture is not None
        if os.environ.get("TEST_PLUGIN_RESET"):
            status, answer = server.reset()
            assert status == 200, answer
            with closing(WorkspaceService(directory)) as workspace, closing(AttentionStore(
                    paths.attention_db(state), Blacklist(paths.blacklist(state)))) as attention:
                snapshot["remaining"] = [len(workspace.list_scopes()),
                                         attention.db.execute("SELECT COUNT(*) FROM events_raw").fetchone()[0]]
        if os.environ.get("TEST_CONTEXT"):
            now = time.time()
            for i in range(121):
                request(server, "POST", "/context/attention", {
                    "ts": now - 130 + i, "front": {"app": "Editor", "bundle_id": "x.Editor", "pid": 1, "window_id": 7,
                                                   "title": "notes"},
                    "mouse": None, "idle_s": 0.0, "locked": False, "asleep": False, "focus_role": None,
                    "secure_input": False})
            # Today starts before the beats even just after midnight.
            with patch("daemon.context.midnight", return_value=now - 3600):
                snapshot["context"] = server.context("hi")
        if os.environ.get("TEST_MOTION"):
            motion, mocap = server.motion, server.mocap
            snapshot["motion"] = {"service_url": motion.service_url, "prewarmed": prewarmed,
                                  "mocap": None if mocap is None else mocap.service_url}
        if os.environ.get("TEST_PLUGIN_BRIEF"):
            briefs = agent.observation_briefs
            # The daemon's own ticker starts the due daily brief under this lock at any moment after startup.
            with briefs.worker_lock:
                snapshot["brief"] = briefs._run_once("daily", None)["state"]
        if kept := os.environ.get("TEST_KEPT"):
            from support import add_episode
            observations, consents = agent.observations, ("background_screenshots", "screenshots", "window_text")
            if kept == "store":
                png = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR" + (16).to_bytes(4, "big") * 2 + b"pixels"
                assert observations.ingest_image(7, "request", png, {"app": "Canvas"}, consent="background_screenshots")
                for consent in consents:
                    add_episode(server.episodes, time.time() - 60, time.time(), consent, projects=[{"subject": consent}],
                                requires=[consent])
            else:
                if kept not in ("read", "revoke"):  # the settings the shell saves meanwhile; the daemon's poll alone applies them
                    Path(sys.argv[sys.argv.index("--privacy-config") + 1]).write_text(kept, encoding="utf-8")
                server.sync_privacy({"background_screenshots"} if kept == "revoke" else ())
            snapshot["frames"] = len(observations.latest()) if observations is not None else \
                server.memory.db.execute("SELECT count(*) FROM observation_frames").fetchone()[0]
            snapshot["episodes"] = sorted(e["title"] for e in server.episodes.between(0, time.time()))
        if clear := os.environ.get("TEST_CLEAR"):
            def left():
                counts = {}
                for path, tables in ((paths.agentd_db(state), ("observation_frames", "observation_content")),
                                     (paths.attention_db(state), ("events", "context", "events_raw")),
                                     (paths.timeline_db(state), ("timeline",))):
                    if path.is_file():
                        with closing(sqlite3.connect(path)) as db:
                            counts.update({t: db.execute(f"SELECT count(*) FROM {t}").fetchone()[0] for t in tables})
                return counts
            if clear in ("store", "on"):
                png = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR" + (16).to_bytes(4, "big") * 2 + b"pixels"
                assert agent.observations.ingest_image(7, "request", png, {"app": "Canvas"}, consent="background_screenshots")
                with server.attention.lock:
                    server.attention.db.execute("INSERT INTO events (bucket, start, duration, data) VALUES ('window', ?, 1, '{}')", (time.time(),))
                    server.attention.db.execute("INSERT INTO context (ts, kind, text) VALUES (?, 'page', 'seen')", (time.time(),))
                    server.attention.db.execute("INSERT INTO events_raw (ts, kind) VALUES (?, 'test')", (time.time(),))
                    server.attention.db.commit()
                with server.timeline.lock:
                    server.timeline.db.execute("INSERT INTO timeline (ts, kind) VALUES (?, 'key')", (time.time(),))
                    server.timeline.db.commit()
            if clear in ("on", "off"):
                snapshot["before"] = left()
                snapshot["answers"] = [request(server, "DELETE", "/observation?range=15m"), request(server, "DELETE", "/attention")]
                snapshot["left"] = left()
                snapshot["files"] = [paths.attention_db(state).exists(), paths.timeline_db(state).exists()]
                snapshot["after"] = {"workers": [t.name for t in threading.enumerate()], "attention": server.attention is not None,
                                     "timeline": server.timeline is not None, "observations": agent.observations is not None}
        if settle := os.environ.get("TEST_SETTLE"):
            # As the shell does once agentd is ready: whether she is shown.
            assert request(server, "PUT", "/avatar/visibility", {"visible": settle == "shown", "reason": "user"})[0] == 200

            def kept():
                counts = {}
                for path, tables in ((paths.agentd_db(state), ("observation_frames", "observation_content")),
                                     (paths.attention_db(state), ("events", "events_raw", "context"))):
                    if path.is_file():
                        with closing(sqlite3.connect(path)) as db:
                            counts.update({t: db.execute(f"SELECT count(*) FROM {t}").fetchone()[0] for t in tables})
                return counts
            now = time.time()
            if plugins.on("screen_awareness"):  # a window's text kept from before, due for interpretation once she is shown
                observations = agent.observations
                frame = observations.ingest("native_ax", "draft: tea at nine " * 20, at=now - 700, source_key="draft",
                                            metadata={"app": "Editor", "bundle_id": "x.Editor", "window_id": 8, "title": "draft"})
                with observations.lock:
                    observations.db.execute("UPDATE observation_content SET created_at=created_at-700 WHERE hash="
                                            "(SELECT content_hash FROM observation_frames WHERE id=?)", (frame,))
                    observations.db.commit()
            # The shell's screen intake for each screen plug-in that runs: heartbeats and a window's text.
            before, intake = kept(), []
            if plugins.on("screen_awareness"):
                intake += [request(server, "POST", "/context/attention", {
                    "ts": now - 3 + i, "front": {"app": "Editor", "bundle_id": "x.Editor", "pid": 1, "window_id": 7,
                                                 "title": "notes"},
                    "mouse": None, "idle_s": 0.0, "locked": False, "asleep": False, "focus_role": None,
                    "secure_input": False}) for i in range(3)]
            if plugins.on("screen_awareness") or plugins.on("screen_reading"):
                intake.append(request(server, "POST", "/context/text", {"window_id": 7, "app": "Editor", "bundle_id": "x.Editor",
                                                                       "title": "notes", "text": "tea at nine", "source": "ax"}))
            time.sleep(1.2)  # the ticker's beats and the workers' first rounds
            snapshot.update(intake=intake, kept=[before, kept()])
            snapshot.update(started=started, asked=asked,
                            errors=errors.read_text(encoding="utf-8").splitlines() if errors.is_file() else [])
        print("snapshot " + json.dumps(snapshot), flush=True)
        observed.set()

    def bind(server):
        server.server_port = server.server_address[1]

    prewarmed = []  # the drivers main() prewarmed the motion service for; recorded only, nothing is fitted

    with patch.object(AgentdServer, "server_bind", bind), patch.object(AgentdServer, "server_activate"), \
            patch.object(AgentdServer, "serve_forever", serve), patch.object(AgentdServer, "shutdown"), \
            patch.object(DiscoveryService, "_local_candidates", candidates), \
            patch.object(Performer, "prewarm", lambda _, driver: prewarmed.append(driver)), \
            patch.object(threading.Thread, "start", start), patch.object(SemanticService, "run", run):
        main()
    assert not paths.ui_runtime(state).exists(), "orderly shutdown left the daemon address published"


class PluginStartupTest(unittest.TestCase):
    def run_main(self, *flags, directory=None, settings=None, **env):
        with tempfile.TemporaryDirectory() if directory is None else contextlib.nullcontext(directory) as directory:
            config = Path(directory) / "config.json"
            config.write_text(json.dumps({"mute": True, **(settings or {})}), encoding="utf-8")
            return subprocess.run([sys.executable, "-I", str(Path(__file__).resolve()),
                                   "--port", "48810", "--state-dir", str(Path(directory) / "state"),
                                   "--no-exit-with-parent", "--privacy-config", str(config), *flags],
                                  env={**os.environ, "HOME": directory, "USERPROFILE": directory,
                                       "CLAUDE_CONFIG_DIR": str(Path(directory) / "claude"),
                                       "CODEX_HOME": str(Path(directory) / "codex"), **env},
                                  capture_output=True, text=True,
                                  encoding="utf-8", timeout=25)

    def snapshot(self, *flags, **env):
        result = self.run_main(*flags, **env)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertNotIn("Exception in thread", result.stderr)
        return json.loads(next(line[9:] for line in result.stdout.splitlines() if line.startswith("snapshot ")))

    @staticmethod
    def plan(seed):
        """Two restarts on one state directory, as the shell restarts agentd for a plug-in switch: each with random
        switches and her shown or hidden."""
        rng = random.Random(seed)
        return [({i: rng.random() < .5 for i in IDS}, rng.choice(("shown", "hidden"))) for _ in range(2)]

    @staticmethod
    def running(switches):
        """A switched-on plug-in runs while each of its `requires` items has a part that runs."""
        on = dict(switches)
        while unmet := [p["id"] for p in MANIFEST if on[p["id"]] and not all(
                any(on[part] for part in item.split("|")) for item in p["requires"])]:
            on.update(dict.fromkeys(unmet, False))
        return {i for i, value in on.items() if value}

    def test_the_seeds_turn_every_plug_in_on_and_off_and_show_and_hide_her(self):
        steps = [step for seed in SEEDS for step in self.plan(seed)]
        for ident in IDS:
            self.assertEqual({ident in self.running(switches) for switches, _ in steps}, {True, False}, ident)
        self.assertTrue(any("light_ai" in self.running(s) and shown == "hidden" for s, shown in steps))
        self.assertTrue(any("light_ai" in self.running(s) and shown == "shown" for s, shown in steps))
        self.assertTrue(any(a[i] and not b[i] for seed in SEEDS for (a, _), (b, _) in [self.plan(seed)] for i in IDS))
        for ident in (p["id"] for p in MANIFEST if p["requires"]):  # switched on, its prerequisites off
            self.assertTrue(any(s[ident] and ident not in self.running(s) for s, _ in steps), ident)

    def test_a_plug_in_that_is_off_or_a_character_hidden_does_no_background_work(self):
        motion = ("--motion-url", "http://127.0.0.1:9", "--motion-ensure-host", "gpu", "--motion-ensure-script", "ensure.sh",
                  "--mocap-url", "http://127.0.0.1:10", "--mocap-ensure-host", "gpu", "--mocap-ensure-script", "ensure.sh")
        for seed in SEEDS:
            with tempfile.TemporaryDirectory() as directory:
                for step, (switches, shown) in enumerate(self.plan(seed)):
                    on = self.running(switches)
                    where = f"seed {seed} step {step} {shown}, running {sorted(on)}"
                    flags = [arg for i in IDS for arg in ("--plugin-on" if switches[i] else "--plugin-off", i)]
                    result = self.run_main(*flags, *motion, directory=directory, settings={"share_window_text": True},
                                           TEST_SETTLE=shown, TEST_MOTION="1")
                    self.assertEqual(result.returncode, 0, f"{where}\n{result.stderr}")
                    state = json.loads(next(line[9:] for line in result.stdout.splitlines() if line.startswith("snapshot ")))
                    self.assertEqual(state["caps"]["plugins"], switches, where)
                    self.assertEqual(state["degraded"], [], where)
                    self.assertEqual(state["integration"], "external_access" in on, where)
                    started = set(state["started"])
                    strays = {name for name in started - ALWAYS if not OWNERS.get(name, set()) & on}
                    if not switches["external_access"]:  # the off switch takes its MCP entries out of the clients
                        strays.discard("mcp-entry-removal")
                    self.assertEqual(strays, set(), where)
                    self.assertEqual({name for name, owner in STARTS.items() if owner in on} - started, set(), where)
                    asked = state["asked"] if shown == "hidden" else [p for p in state["asked"] if not ASKS.get(p, set()) & on]
                    self.assertEqual(asked, [], where)
                    if shown == "shown" and "light_ai" in on:
                        self.assertIn("memory_extract", state["asked"], where)
                    if shown == "shown" and "screen_awareness" in on:
                        self.assertIn("observation_interpret", state["asked"], where)
                    # Hidden, the screen intake takes nothing; shown, it takes the heartbeats and reaches the text's capture.
                    answers, (before, after) = [answer for _, answer in state["intake"]], state["kept"]
                    self.assertEqual(bool(answers), bool({"screen_awareness", "screen_reading"} & on), where)
                    if shown == "hidden":
                        self.assertEqual(answers, [{"paused": True}] * len(answers), where)
                        self.assertEqual(after, before, where)
                    else:
                        self.assertEqual([a for a in answers if "paused" in a], [], where)
                        if "screen_awareness" in on:
                            self.assertNotEqual(after, before, where)
                    # The queued fixture job has no payload; only a running personal agent tries it, and logs its failure.
                    logged = [line for line in state["errors"] + result.stderr.splitlines()
                              if any(mark in line for mark in (" ERROR ", " WARNING ", "Traceback", "Exception in thread",
                                                               '"component"'))
                              and not ("personal_agent" in on and ("background turn failed: KeyError" in line
                                                                   or "character_agent.services.jobs: job" in line))]
                    self.assertEqual(logged, [], where)
                    generation, capture = "motion_generation" in on, "motion_capture" in on
                    self.assertEqual(state["motion"], {"service_url": "http://127.0.0.1:9" if generation else None,
                                                       "prewarmed": ["game"] if generation else [],
                                                       "mocap": "http://127.0.0.1:10" if capture else None}, where)

    def test_without_switches_the_manifest_defaults_run(self):
        state = self.snapshot()
        self.assertEqual(state["caps"]["plugins"], {p["id"]: p["default"] for p in MANIFEST})
        self.assertEqual(set(STARTS).intersection(state["workers"]), {"personal-memory-maintenance"})
        self.assertEqual((state["integration"], state["degraded"]), (False, []))

    def test_what_screen_awareness_declares_it_sends_goes_with_each_turn_only_while_it_runs(self):
        manifest = json.loads((AGENTD.parents[1] / "protocol" / "plugins" / "plugins.json").read_text(encoding="utf-8"))
        self.assertIn("activity", next(p for p in manifest if p["id"] == "screen_awareness")["outbound"])
        # The activity category, today's active time and the most used apps, with every sharing switch off.
        items = ("Scene: ", "Active today: 2 min; most used: Editor 2 min", "At the computer for ")
        on = self.snapshot("--plugin-on", "screen_awareness", TEST_CONTEXT="1")["context"]
        off = self.snapshot("--plugin-off", "screen_awareness", TEST_CONTEXT="1")["context"]
        for item in items:
            self.assertIn(item, on)
            self.assertNotIn(item, off)
        self.assertNotIn("Editor", off)

    def test_a_plug_in_without_its_prerequisite_starts_no_work(self):
        state = self.snapshot("--plugin-on", "personal_agent", "--plugin-off", "harness_bridge", "--plugin-off", "light_ai")
        self.assertTrue(state["caps"]["plugins"]["personal_agent"])
        self.assertFalse(state["services"]["jobs"])

    def test_the_daily_brief_runs_and_tallies_her_without_screen_awareness(self):
        state = self.snapshot("--plugin-on", "daily_brief", "--plugin-off", "screen_awareness", "--plugin-off", "light_ai",
                              TEST_PLUGIN_BRIEF="1")
        self.assertEqual((state["services"]["observation_briefs"], state["services"]["observations"]), (True, False))
        self.assertEqual((state["attention"], state["tally"], state["brief"]), (False, True, "empty"))
        self.assertEqual(state["degraded"], [])

    def test_reset_clears_data_from_disabled_plugins(self):
        state = self.snapshot("--plugin-off", "light_ai", TEST_PLUGIN_RESET="1")
        self.assertEqual(state["remaining"], [0, 0])

    def test_coarse_with_awareness_off_creates_no_attention_database(self):
        state = self.snapshot("--plugin-off", "screen_awareness", TEST_USER_COARSE="1")
        self.assertEqual(state["coarse"], 200)
        self.assertFalse(state["attention_db"])

    def test_live_alone_initializes_window_privacy_without_observers(self):
        state = self.snapshot("--plugin-on", "screen_live", "--plugin-off", "screen_awareness",
                              "--plugin-off", "screen_reading", TEST_USER_COARSE="1")
        self.assertTrue(state["privacy_rules"])
        self.assertFalse(state["ambient_capture"])
        self.assertFalse(state["attention_db"])
        self.assertFalse(state["services"]["observations"])

    def test_a_restart_keeps_what_the_screenshot_switches_still_allow_and_takes_what_they_no_longer_do(self):
        background, attached, text = "background_screenshots", "screenshots", "window_text"
        awareness, reading = ("--plugin-on", "screen_awareness"), ("--plugin-off", "screen_awareness", "--plugin-on", "screen_reading")
        both = {"share_window_text": True, "share_screenshots": True, "share_background_screenshots": True}
        for name, flags, stored, settings, frames, episodes, *kept in (
                ("unchanged", awareness, both, both, 1, [background, attached, text]),
                ("background alone, unchanged", awareness, {**both, "share_screenshots": False},
                 {**both, "share_screenshots": False}, 1, [background, text]),
                ("background off", awareness, both, {**both, "share_background_screenshots": False}, 0, [attached, text]),
                ("all off", awareness, both, {}, 0, []),
                ("screen reading alone", reading, both, both, 1, [attached, text]),
                ("screen reading alone, background off", reading, both, {**both, "share_background_screenshots": False}, 0, [attached, text]),
                ("screen reading alone, background turned off live", reading, both, both, 0, [attached, text],
                 json.dumps({**both, "share_background_screenshots": False})),
                ("screen reading alone, background turned off and on again between two polls", reading, both, both, 0, [attached, text], "revoke"),
                ("screen reading alone, narrowed to the focused control", reading, {**both, "screen_context_level": "window"}, both,
                 0, [attached, text])):
            with self.subTest(name), tempfile.TemporaryDirectory() as directory:
                catalog = str(AGENTD / "tests/fixtures/characters/current.json")
                run = lambda kept, flags, settings: self.snapshot(  # noqa: E731
                    *flags, directory=directory, settings=settings, TEST_KEPT=kept, AGENTD_DEV_CATALOG=catalog)
                self.assertEqual(run("store", awareness, stored)["frames"], 1)
                state = run(*kept or ["read"], flags, settings)
                self.assertEqual((state["frames"], state["episodes"]), (frames, episodes))

    def test_with_awareness_off_both_deletes_take_what_it_stored_and_keep_it_off(self):
        catalog = str(AGENTD / "tests/fixtures/characters/current.json")
        both = {"share_window_text": True, "share_screenshots": True, "share_background_screenshots": True}
        stored = {"observation_frames": 1, "observation_content": 1, "events": 1, "context": 1, "events_raw": 1, "timeline": 1}
        emptied = dict.fromkeys(stored, 0)
        with tempfile.TemporaryDirectory() as directory:
            on = self.snapshot("--plugin-on", "screen_awareness", directory=directory, settings=both, TEST_CLEAR="on",
                               AGENTD_DEV_CATALOG=catalog)
        self.assertEqual((on["before"], on["left"]), (stored, emptied))
        with tempfile.TemporaryDirectory() as directory:
            self.snapshot("--plugin-on", "screen_awareness", directory=directory, settings=both, TEST_CLEAR="store",
                          AGENTD_DEV_CATALOG=catalog)
            off = self.snapshot(directory=directory, settings=both, TEST_CLEAR="off", AGENTD_DEV_CATALOG=catalog)
        self.assertEqual((off["before"], off["left"]), (stored, emptied))
        self.assertEqual([status for status, _ in off["answers"]], [200, 200])
        self.assertEqual(off["answers"][0], on["answers"][0])
        self.assertEqual(off["answers"][1][1]["deleted"], on["answers"][1][1]["deleted"])
        self.assertEqual(off["after"] | {"workers": None}, {"workers": None, "attention": False, "timeline": False,
                                                            "observations": False})
        self.assertNotIn("continuous-observation", off["after"]["workers"])
        with tempfile.TemporaryDirectory() as directory:
            never = self.snapshot(directory=directory, TEST_CLEAR="off")
        self.assertEqual([status for status, _ in never["answers"]], [200, 200])
        self.assertEqual(never["files"], [False, False])

    def claude_settings(self, text):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        path = Path(directory.name) / "settings.json"
        path.write_text(text, encoding="utf-8")
        return path

    def test_coding_sessions_off_removes_only_our_approval_hook(self):
        user = {"hooks": [{"type": "command", "command": "my-unrelated-hook"}]}
        ours = {"hooks": [{"type": "command", "timeout": 65, "command": "python3 /opt/Endfield/codex_hook_forward.py "
                           "--endpoint /hook/claude --timeout 62 --url http://127.0.0.1:48810"}]}
        original = {"model": "keep-me", "hooks": {"Stop": [user], "PermissionRequest": [user, ours]}}
        for flag, expected in (("--plugin-on", original),
                               ("--plugin-off", {"model": "keep-me", "hooks": {"Stop": [user], "PermissionRequest": [user]}})):
            with self.subTest(flag=flag):
                path = self.claude_settings(json.dumps(original))
                state = self.snapshot(flag, "coding_sessions", "--plugin-off", "light_ai",
                                      CLAUDE_CONFIG_DIR=str(path.parent))
                self.assertEqual(json.loads(path.read_text(encoding="utf-8")), expected)
                self.assertEqual(state["degraded"], [])

    def test_coding_sessions_off_leaves_invalid_settings_alone(self):
        path = self.claude_settings("{bad json")
        state = self.snapshot("--plugin-off", "coding_sessions", "--plugin-off", "light_ai",
                              CLAUDE_CONFIG_DIR=str(path.parent))
        self.assertEqual(path.read_text(encoding="utf-8"), "{bad json")
        self.assertEqual(state["degraded"], [])

    def test_external_access_off_removes_only_this_installations_mcp_server(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        bin_dir = Path(directory.name) / "support" / "bin"
        launcher = bin_dir / ("agentic-complex.cmd" if sys.platform == "win32" else "agentic-complex")
        server = '["/c", ' + json.dumps(str(launcher)) + ', "mcp"]' if sys.platform == "win32" else '["mcp"]'
        command = '"cmd"' if sys.platform == "win32" else json.dumps(str(launcher))
        original = (f'model = "gpt-5"\n\n[mcp_servers.other]\ncommand = "o"\n\n'
                    f'[mcp_servers.agentic-complex]\ncommand = {command}\nargs = {server}\n')
        removed = 'model = "gpt-5"\n\n[mcp_servers.other]\ncommand = "o"\n'
        # The switch alone decides: on without a prerequisite that runs keeps the entry.
        for name, flags, expected in (
                ("on, prerequisite off", ("--plugin-on", "external_access", "--plugin-off", "harness_bridge",
                                          "--plugin-off", "light_ai", "--bin-dir", str(bin_dir)), original),
                ("off", ("--plugin-off", "external_access", "--bin-dir", str(bin_dir)), removed),
                ("off without --bin-dir", ("--plugin-off", "external_access"), original)):
            with self.subTest(name):
                path = Path(directory.name) / "config.toml"
                path.write_text(original, encoding="utf-8")
                state = self.snapshot(*flags, CODEX_HOME=directory.name)
                self.assertEqual(path.read_text(encoding="utf-8"), expected)
                self.assertEqual(state["degraded"], [])


if __name__ == "__main__":
    probe()
