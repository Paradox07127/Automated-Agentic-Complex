"""Run main in an isolated process: what each plug-in switch lets it read, keep, send and write."""
import contextlib
import json
import os
from pathlib import Path
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import time
import unittest

AGENTD = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(AGENTD), str(AGENTD / "tests")]

from infra.plugins_generated import PLUGINS  # noqa: E402
from infra.store import open_store  # noqa: E402
from support import home_env  # noqa: E402
from test_user_store_migrations import V2_MOVED  # noqa: E402

IDS = ("light_ai", "voice", "screen_awareness", "screen_reading", "daily_brief", "coding_sessions", "personal_agent",
       "computer_use", "external_access", "motion_generation", "motion_capture",
       "dance", "card_game", "game_dailies", "screen_live")


def probe():
    import threading
    from contextlib import closing
    from unittest.mock import patch

    sys.path[:0] = [str(AGENTD), str(AGENTD / "tests")]
    from character_agent.harness.discovery import DiscoveryService
    from character_agent.services.jobs import JobStore
    from character_agent.services.semantic import SemanticService
    from daemon.main import AgentdServer, main
    from daemon.split_store import move_out
    from infra import paths, plugins
    from observation import summary
    from personal.memory import Memory
    from personal.timed import merge
    from traces.trace_store import TraceStore
    from voice.breeze_models import BreezeModels
    from support import fetch

    state = Path(sys.argv[sys.argv.index("--state-dir") + 1])
    state.mkdir(exist_ok=True)
    # Recovery starts the job workers only when there is queued work.
    with closing(open_store(paths.agentd_db(state), move_out, merge)) as db:
        JobStore(Memory(db)).submit("fixture", {})
        if os.environ.get("TEST_SETTLE"):  # a line gone quiet long enough for memory extraction to ask the model
            from personal.history import History
            History(db, character_id="birch").record(
                turn_id=os.urandom(8).hex(), source="text", character_id="birch", persona_revision="1", user_text="I drink tea at nine",
                reply="Noted", state="completed", started_at=time.time() - 1200)

    asked, resumed = [], []  # every model call asked for; the downloads an earlier run left, gone on with
    ask = SemanticService.run

    def run(service, purpose, *args, **kwargs):
        asked.append(purpose)
        return ask(service, purpose, *args, **kwargs)

    def stored():
        """{table: rows} of what the screen plug-ins keep, in the files that exist."""
        counts = {}
        for path, tables in ((paths.activity_db(state), ("observation_frames", "coding_entries")),
                             (paths.attention_db(state), ("events",)),
                             (paths.timeline_db(state), ("timeline",))):
            if path.is_file():
                with closing(sqlite3.connect(path)) as db:
                    counts.update({t: db.execute(f"SELECT count(*) FROM {t}").fetchone()[0] for t in tables})
        return counts

    observed = threading.Event()

    def candidates(_discovery):
        observed.wait(15)
        return []

    def serve(server):
        if saved := os.environ.get("TEST_SAVED"):  # by the shell, while agentd starts
            Path(sys.argv[sys.argv.index("--privacy-config") + 1]).write_text(saved, encoding="utf-8")
        while server.startup_stage != "ready":
            time.sleep(.01)
        assert paths.ui_runtime(state).is_file()
        code, caps = fetch(server, "GET", "/capabilities")
        assert code == 200
        agent = server.character_agent
        today = time.strftime("%Y-%m-%d")
        snapshot = {"caps": caps, "degraded": server.degraded, "mute": server.muted, "sent": server.egress.without_keys("sk-ant-" + "a1B2" * 12),
                    "resumed": resumed, "brief": [fetch(server, "GET", f"/brief/{query}")[0] for query in (f"day?date={today}", f"range?from={today}&to={today}")]}
        if os.environ.get("TEST_USER_COARSE"):
            for age in (2, 1):
                assert fetch(server, "POST", "/user/coarse", {
                    "ts": time.time() - age, "idle_s": 0, "locked": False, "asleep": False,
                    "window": {"front": {"app": "Editor", "bundle_id": "x.Editor", "pid": 1, "window_id": 7, "title": "notes"},
                               "mouse": None, "secure_input": False}})[0] == 200
                server.tally.her(time.time() - age, "sit")
            snapshot["kept"] = [stored(), sorted({key for _, _, key in server.tally.rollup(today, today)[0]})]
            snapshot["privacy_rules"] = paths.blacklist(state).exists()
            snapshot["shared"] = server.consent.snapshot()[0]
        if os.environ.get("TEST_SWITCH"):
            observed.set()  # the fixture job below ends only once its model was looked for
            config = Path(sys.argv[sys.argv.index("--privacy-config") + 1])
            ways = {"card_game": "/play/blackjack", "screen_live": "/live/state", "motion_capture": "/mocap/settings",
                    "motion_generation": "/motion/settings", "personal_agent": "/agent/runs", "coding_sessions": "/sessions",
                    "daily_brief": "/observation/briefs", "game_dailies": "/dailies"}

            def now():
                return {"runs": [i for i in plugins.LIVE if plugins.on(i)],
                        "answers": {i: fetch(server, "GET", path)[0] for i, path in ways.items()},
                        "outside": [json.loads(paths.integration_runtime(state).read_text(encoding="utf-8"))["integration_token"] is not None,
                                    fetch(server, "GET", "/integration/motions", token=server.integration_token)[0]],
                        "reads": sorted(kind for kind, on in server.consent.snapshot()[0].items() if on),
                        "cards": len(server.broker.pending()),
                        "works": {"sessions": server.sessions is not None, "jobs": agent.jobs is not None,
                                  "brief": agent.worklog is not None and any(t.name == "worklog" for t in threading.enumerate()),
                                  "thoughts": [server.signals.worklog is server.worklog, server.signals.sessions is server.sessions]},
                        "counts": server.desk.running() is not None,
                        "desktop": server.computer_control is not None, "generates": server.motion.service_url}

            server.set_avatar(True, "user")
            snapshot["switched"] = [now()]
            pasted = Path.home() / ".cursor/mcp.json"
            pasted.parent.mkdir()
            pasted.write_text(json.dumps({"mcpServers": {"agentic-complex": {
                "command": str(config.parent / "bin/agentic-complex"), "args": ["mcp"]}}}), encoding="utf-8")
            for on in (True, False, True):
                config.write_text(json.dumps({"share_screen_text": True, "plugins": dict.fromkeys(plugins.LIVE, on)}), encoding="utf-8")
                assert fetch(server, "POST", "/settings/changed", {"ui_language": "en"}) == (200, {"ok": True})
                snapshot["switched"].append(now())
                assert ("agentic-complex" in pasted.read_text(encoding="utf-8")) == (on and len(snapshot["switched"]) == 2)
                if on:
                    while agent.jobs.store.list(states=("queued", "running"), limit=1):  # the fixture, which fails; one switched off sooner is taken up again
                        time.sleep(.01)
                    reminder = {"text": "tea", "due_at": time.time() + 600}
                    assert fetch(server, "POST", "/integration/reminders", reminder, token=server.integration_token)[0] == 202
        if os.environ.get("TEST_CONTEXT"):
            now = time.time()
            for i in range(121):
                fetch(server, "POST", "/user/coarse", {
                    "ts": now - 130 + i, "idle_s": 0.0, "locked": False, "asleep": False,
                    "window": {"front": {"app": "Editor", "bundle_id": "x.Editor", "pid": 1, "window_id": 7, "title": "notes"},
                               "mouse": None, "secure_input": False}})
            # Today starts before the beats even just after midnight.
            with patch("daemon.context.midnight", return_value=now - 3600):
                snapshot["context"] = server.context()
                server.gate.set_muted({"break"})
                snapshot["context_break_muted"] = server.context()
        if kept := os.environ.get("TEST_KEPT"):
            from support import add_episode
            observations, consents = agent.observations, ("background_screenshots", "screenshots", "window_text")
            if kept == "store":
                png = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR" + (16).to_bytes(4, "big") * 2 + b"kept-frame-pixels"
                assert observations.ingest_image(7, "request", png, {"app": "Canvas"}, consent="background_screenshots")
                for consent in consents:
                    add_episode(server.episodes, time.time() - 60, time.time(), consent, f"kept-{consent}-words",
                                projects=[{"subject": consent}],
                                requires=[consent])
                server.proactive_log.shown("kept", "thought", "scene", None, "kept-thought-words", None, None, time.time())
            else:
                if kept != "read":  # the settings the shell saves meanwhile; the daemon's poll alone applies them
                    Path(sys.argv[sys.argv.index("--privacy-config") + 1]).write_text(kept, encoding="utf-8")
                server.sync_privacy()
            snapshot["frames"] = len(observations.search(limit=30)["items"]) if observations is not None else \
                server.activity_db.execute("SELECT count(*) FROM observation_frames").fetchone()[0]
            snapshot["episodes"] = sorted(e["title"] for e in server.episodes.between(0, time.time()))
            on_disk = b"".join(Path(f"{file(state)}{suffix}").read_bytes() for file in (paths.agentd_db, paths.activity_db) for suffix in ("", "-wal"))
            snapshot["on_disk"] = [on_disk.count(b"kept-frame-pixels"),
                                   sorted(c for c in consents if f"kept-{c}-words".encode() in on_disk),
                                   b"kept-thought-words" in on_disk]
        if os.environ.get("TEST_ASKED"):
            snapshot["cards"] = [card["kind"] for card in server.stack_view.view()["cards"]]
            with server.runs.lock:
                server.runs.db.execute("INSERT OR IGNORE INTO character_interactions VALUES ('q','r','question','answered',1,?,?,?,0,NULL,0)", (
                    json.dumps({"questions": [{"id": "a", "question": "Which day?", "options": []}]}),
                    json.dumps({"answers": {"a": ["Friday"]}}), time.time()))
                server.runs.db.commit()
        if clear := os.environ.get("TEST_CLEAR"):
            if clear == "store":
                png = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR" + (16).to_bytes(4, "big") * 2 + b"pixels"
                assert agent.observations.ingest_image(7, "request", png, {"app": "Canvas"}, consent="background_screenshots")
                with server.attention.lock:
                    server.attention.db.execute("INSERT INTO events (bucket, start, duration, data) VALUES ('window', ?, 1, '{}')", (time.time(),))
                    server.attention.db.commit()
                with server.activity_db as db:
                    db.execute("INSERT INTO coding_entries (character_id, at, agent, session, role, text) VALUES ('birch', ?, 'claude', 's', 'stop', 'done')", (time.time(),))
                with server.timeline.lock:
                    server.timeline.db.execute("INSERT INTO timeline (ts, kind) VALUES (?, 'key')", (time.time(),))
                    server.timeline.db.commit()
            else:
                snapshot["before"] = stored()
                for path in ("/observation?range=15m", "/attention"):
                    assert fetch(server, "DELETE", path)[0] == 200
                snapshot["left"] = stored()
        if settle := os.environ.get("TEST_SETTLE"):
            summary.CHECK_EVERY = 0
            # As the shell does once agentd is ready: whether she is shown.
            assert fetch(server, "PUT", "/avatar/visibility", {"visible": settle == "shown", "reason": "user"})[0] == 200

            now = time.time()
            if plugins.on("screen_awareness"):  # ten minutes that ended while she was hidden, due for their summary once she is shown
                record = dict.fromkeys(("bundle_id", "pid", "window_id", "url_host", "target", "keys", "text", "tree"))
                server.timeline.ingest([{**record, "ts": now // 600 * 600 - 1200 + i, "kind": "window", "app": "Editor",
                                         "window_title": f"draft {i}"} for i in range(3)])
            # The shell's screen intake for each screen plug-in that runs: heartbeats and a window's text.
            before, intake = stored(), []
            if plugins.on("screen_awareness"):
                intake += [fetch(server, "POST", "/user/coarse", {
                    "ts": now - 3 + i, "idle_s": 0.0, "locked": False, "asleep": False,
                    "window": {"front": {"app": "Editor", "bundle_id": "x.Editor", "pid": 1, "window_id": 7, "title": "notes"},
                               "mouse": None, "secure_input": False}}) for i in range(3)]
            if plugins.on("screen_awareness") or plugins.on("screen_reading"):
                intake.append(fetch(server, "POST", "/context/text", {"window_id": 7, "app": "Editor", "bundle_id": "x.Editor",
                                                                       "title": "notes", "text": "tea at nine", "source": "ax"}))
            if settle == "shown" and plugins.on("screen_awareness"):
                from support import wait_for
                wait_for(lambda: {"memory_extract", "observation_summary"} <= set(asked), 10)
            else:
                time.sleep(1.2)  # the ticker's beats and the workers' first rounds, which do nothing
            snapshot.update(intake=intake, kept=[before, stored()])
            snapshot["asked"] = asked
        print("snapshot " + json.dumps(snapshot), flush=True)
        observed.set()

    def bind(server):
        server.server_port = server.server_address[1]

    if os.environ.get("TEST_TRACE_BUSY"):
        patch.object(TraceStore, "forget", side_effect=sqlite3.OperationalError("busy")).start()
    with patch.object(AgentdServer, "server_bind", bind), patch.object(AgentdServer, "server_activate"), \
            patch.object(AgentdServer, "serve_forever", serve), patch.object(AgentdServer, "shutdown"), \
            patch.object(DiscoveryService, "_local_candidates", candidates), \
            patch.object(BreezeModels, "resume", lambda models: resumed.append("voice model")), \
            patch.object(SemanticService, "run", run):
        main()
    assert not paths.ui_runtime(state).exists(), "orderly shutdown left the daemon address published"


class PluginStartupTest(unittest.TestCase):
    def run_main(self, *flags, directory=None, settings=None, **env):
        with tempfile.TemporaryDirectory() if directory is None else contextlib.nullcontext(directory) as directory:
            config = Path(directory) / "config.json"
            config.write_text(json.dumps({"mute": True, **(settings or {})}), encoding="utf-8")
            return subprocess.run([sys.executable, "-I", str(Path(__file__).resolve()),
                                   "--port", "48810", "--state-dir", str(Path(directory) / "state"),
                                   "--privacy-config", str(config), *flags],
                                  env=home_env(directory, **env),
                                  capture_output=True, text=True,
                                  encoding="utf-8", timeout=25)

    def snapshot(self, *flags, **env):
        result = self.run_main(*flags, **env)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertNotIn("Exception in thread", result.stderr)
        self.assertNotRegex(result.stderr, "stack: .* not read")
        return json.loads(next(line[9:] for line in result.stdout.splitlines() if line.startswith("snapshot ")))

    def test_queued_work_waits_for_character_and_observation_deletions(self):
        from character_agent.services.jobs import JobStore
        from personal.memory import Memory

        with tempfile.TemporaryDirectory() as directory:
            state = Path(directory) / "state"
            state.mkdir()
            catalog = Path(directory) / "current.json"
            catalog.write_text("{", encoding="utf-8")
            record = catalog.parent / ".uninstall-cleanup/character-aster.json"
            record.parent.mkdir()
            record.write_text(json.dumps({"stage": "facts", "state_dir": os.path.normcase(str(state.resolve()))}), encoding="utf-8")
            flags = "--plugin-on", "light_ai", "--plugin-on", "personal_agent", "--character-catalog", str(catalog)
            with contextlib.closing(open_store(state / "agentd.sqlite")) as db:
                memory = Memory(db)
                hers = memory.add("private", "asserted_by_user", owner="aster")
                fact = memory.add("trip", "observed_context", evidence=["episode:7"])
                memory.record_uses([(fact, 1)], "trip-plan", "mentioned")
                memory.delete_derived([7])
                job = JobStore(memory).submit("trip", {"user_request": "plan"}, source_turn_id="trip-plan")
            self.snapshot(*flags, directory=directory)
            with contextlib.closing(open_store(state / "agentd.sqlite")) as db:
                jobs = JobStore(Memory(db))
                self.assertEqual(jobs.get(job["job_id"])["state"], "interrupted")
                self.assertEqual([j["state"] for j in jobs.list() if j["title"] == "fixture"], ["queued"])
                self.assertIsNone(db.execute("SELECT 1 FROM personal_job_events WHERE state='running'").fetchone())
            self.assertTrue(record.exists())
            catalog.write_text(json.dumps({"revision": 1, "characters": []}), encoding="utf-8")
            self.snapshot(*flags, directory=directory)
            with contextlib.closing(open_store(state / "agentd.sqlite")) as db:
                memory = Memory(db)
                self.assertIsNone(db.execute("SELECT 1 FROM facts WHERE fact_id = ?", (hers,)).fetchone())
                self.assertFalse(JobStore(memory).list(states=("queued",)))

    def test_a_busy_trace_store_does_not_hold_queued_work(self):
        from character_agent.services.jobs import JobStore
        from personal.memory import Memory

        with tempfile.TemporaryDirectory() as directory:
            state = Path(directory) / "state"
            state.mkdir()
            with contextlib.closing(open_store(state / "agentd.sqlite")) as db:
                memory = Memory(db)
                fact = memory.add("trip", "observed_context", evidence=["episode:7"])
                memory.record_uses([(fact, 1)], "trip-plan", "mentioned")
                memory.delete_derived([7])
            self.snapshot("--plugin-on", "light_ai", "--plugin-on", "personal_agent", directory=directory, TEST_TRACE_BUSY="1")
            with contextlib.closing(open_store(state / "agentd.sqlite")) as db:
                memory = Memory(db)
                self.assertEqual(memory.pending_erasures(), [fact])
                self.assertFalse(JobStore(memory).list(states=("queued",)))

    def test_an_unreadable_character_or_removal_record_does_not_hold_other_work(self):
        from character_agent.services.jobs import JobStore
        from personal.memory import Memory

        for damaged in ("entry", "record"):
            with self.subTest(damaged=damaged), tempfile.TemporaryDirectory() as directory:
                state = Path(directory) / "state"
                state.mkdir()
                catalog = Path(directory) / "current.json"
                entries = [{"id": "aster"}] if damaged == "entry" else []
                catalog.write_text(json.dumps({"revision": 1, "characters": entries}), encoding="utf-8")
                record = catalog.parent / ".uninstall-cleanup/character-aster.json"
                record.parent.mkdir()
                intent = {"stage": "facts", "state_dir": os.path.normcase(str(state.resolve()))}
                record.write_text(json.dumps(intent) if damaged == "entry" else "{", encoding="utf-8")
                with contextlib.closing(open_store(state / "agentd.sqlite")) as db:
                    fact = Memory(db).add("private", "asserted_by_user", owner="aster")
                self.snapshot("--plugin-on", "light_ai", "--plugin-on", "personal_agent",
                              "--character-catalog", str(catalog), directory=directory)
                with contextlib.closing(open_store(state / "agentd.sqlite")) as db:
                    memory = Memory(db)
                    self.assertEqual([(f["fact_id"], f["text"]) for f in memory.active()], [(fact, "private")])
                    self.assertTrue(record.exists())
                    self.assertFalse(JobStore(memory).list(states=("queued",)))

    def test_a_coding_success_replayed_at_start_makes_the_projects_scheduled_work_due(self):
        from character_agent.services.jobs import JobStore
        from personal.memory import Memory
        from personal.timed import Timed

        with tempfile.TemporaryDirectory() as directory:
            state = Path(directory) / "state"
            state.mkdir()
            with contextlib.closing(open_store(state / "agentd.sqlite")) as db:
                item = Timed(db).add("检查", does="work", instruction="检查结果", event={"kind": "session_done", "project": "Endfield"})
                jobs = JobStore(Memory(db))
                job = jobs.submit("修复", {"engine": "codex", "folder": str(state / "Endfield")})
                jobs.claim(coding=True)
                jobs.settle(job["job_id"], "succeeded")
            self.snapshot("--plugin-on", "light_ai", "--plugin-on", "personal_agent", directory=directory)
            with contextlib.closing(open_store(state / "agentd.sqlite")) as db:
                self.assertFalse([e for e in JobStore(Memory(db)).pending_events() if e["job_id"] == job["job_id"]])
                self.assertIsNotNone(Timed(db).get(item["id"])["at"])

    def test_a_question_agentd_gives_back_as_it_starts_is_on_the_desktop_once_it_is_ready(self):
        with tempfile.TemporaryDirectory() as directory:
            cards = [self.snapshot("--plugin-on", "light_ai", "--plugin-on", "personal_agent", directory=directory, TEST_ASKED="1")["cards"] for _ in range(2)]
        self.assertEqual(cards, [[], ["question"]])

    def test_a_plug_in_that_is_off_or_a_character_hidden_does_no_background_work(self):
        with tempfile.TemporaryDirectory() as directory:
            for on, shown in ((True, "hidden"), (True, "shown"), (False, "shown")):
                with self.subTest(on=on, shown=shown):
                    flags = [arg for i in IDS for arg in ("--plugin-on" if on else "--plugin-off", i)]
                    state = self.snapshot(*flags, directory=directory, settings={"share_screen_text": True}, TEST_SETTLE=shown)
                    self.assertEqual((state["caps"]["plugins"], state["degraded"], state["resumed"]),
                                     (dict.fromkeys(IDS, on), [], ["voice model"] if on else []))
                    self.assertEqual({"memory_extract", "observation_summary"} & set(state["asked"]),
                                     {"memory_extract", "observation_summary"} if on and shown == "shown" else set())
                    # Hidden, the screen intake takes nothing; shown, it takes the heartbeats.
                    answers, (before, after) = [answer for _, answer in state["intake"]], state["kept"]
                    if on and shown == "shown":
                        self.assertNotEqual(after, before)
                    else:
                        self.assertEqual((state["asked"], after), ([], before))
                        self.assertEqual([answer["paused"] for answer in answers], [True] * 4 if on else [])

    def test_what_screen_awareness_declares_it_sends_goes_with_each_turn_only_while_it_runs(self):
        # The activity category, today's active time and the most used apps, with every sharing switch off.
        items = ("Scene: ", "Active today: 2 min; most used: Editor 2 min", "At the computer for ")
        state = self.snapshot("--plugin-on", "screen_awareness", TEST_CONTEXT="1")
        on = state["context"]
        off = self.snapshot("--plugin-off", "screen_awareness", TEST_CONTEXT="1")["context"]
        for item in items:
            self.assertIn(item, on)
            self.assertNotIn(item, off)
        self.assertNotIn("Editor", off)
        self.assertEqual([item in state["context_break_muted"] for item in items], [True, True, False])

    def test_reports_of_the_version_before_survive_a_start_without_the_daily_brief(self):
        with tempfile.TemporaryDirectory() as directory:
            state, now = Path(directory) / "state", time.time()
            state.mkdir()
            with contextlib.closing(open_store(state / "agentd.sqlite")) as db:
                for statement in V2_MOVED:
                    db.execute(statement)
                db.execute("PRAGMA user_version = 2")
                frame = ("obs-1", "aster", now, "native_ax", "k", "r", 0, '["window_text"]', '{"app": "Mail"}', "h", None)
                db.execute(f"INSERT INTO observation_frames VALUES ({', '.join('?' * len(frame))})", frame)
                db.execute("INSERT INTO observation_work_events VALUES ('work-1', 'aster', ?, 't', '{}', ?, 'a')",
                           (now, json.dumps([{"id": "obs-1", "requires": ["window_text"]}])))
                db.execute("INSERT INTO observation_briefs VALUES ('b', 'aster', 'daily', '2026-11-04', 'UTC', 0, 0, ?, 'completed', 1, ?, ?, 0)",
                           (now, json.dumps({"observed_details": [{"detail": "wrote the report"}]}),
                            json.dumps([{"kind": "work_event", "id": "work-1"}])))
                db.commit()
            for brief in ("--plugin-off", "--plugin-on"):
                self.snapshot("--plugin-on", "screen_awareness", "--plugin-off", "light_ai", brief, "daily_brief",
                              directory=directory, settings={"share_screen_text": True})
            with contextlib.closing(sqlite3.connect(state / "agentd.sqlite")) as db:
                self.assertEqual(db.execute("SELECT date, headline FROM day_summaries").fetchall(), [("2026-11-04", "wrote the report")])
                self.assertIsNone(db.execute("SELECT 1 FROM sqlite_master WHERE name = 'observation_briefs'").fetchone())

    def test_a_start_with_chat_off_begins_no_topic_and_drops_an_earlier_version_s_trace_archive(self):
        with tempfile.TemporaryDirectory() as directory:
            state = Path(directory) / "state"
            (state / "trace-archive").mkdir(parents=True)
            (state / "trace-archive" / "2026-10-01.jsonl.gz").write_bytes(b"archived trace text")
            for chat, topics in (("--plugin-off", 0), ("--plugin-on", 1)):
                self.snapshot(chat, "light_ai", directory=directory,
                              AGENTD_DEV_CATALOG=str(AGENTD / "tests/fixtures/characters/current.json"))
                with contextlib.closing(sqlite3.connect(state / "agentd.sqlite")) as db:
                    self.assertEqual(db.execute("SELECT COUNT(*) FROM conversations").fetchone()[0], topics)
            self.assertFalse((state / "trace-archive").exists())

    def test_a_switch_that_needs_no_restart_gives_what_a_start_with_it_gives(self):
        live = [entry["id"] for entry in PLUGINS if entry["restart"] == "none"]
        run = lambda way: self.snapshot(  # noqa: E731
            *[arg for i in live for arg in (way, i)], "--computer-control-socket", str(Path(tempfile.gettempdir()) / "none.sock"),
            settings={"share_screen_text": True, "services": {"motion": {"mode": "url", "url": "http://127.0.0.1:9"}}}, TEST_SWITCH="1")["switched"]
        [off, begun, ended, again], [on, *_] = run("--plugin-off"), run("--plugin-on")
        self.assertEqual((off["runs"], on["runs"], off["counts"], on["counts"]), ([], live, True, True))
        self.assertEqual((off["answers"], off["outside"], off["reads"], off["desktop"], off["generates"]),
                         (dict.fromkeys(on["answers"], 409), [False, 409], [], False, None))
        self.assertEqual((on["answers"], on["outside"], on["reads"], on["desktop"], on["generates"]),
                         (dict.fromkeys(on["answers"], 200), [True, 200], ["window_text"], True, "http://127.0.0.1:9"))
        self.assertEqual([begun, ended, again], [on, off, on])

    def test_a_start_takes_the_pasted_entry_out_only_where_the_user_turned_external_access_off(self):
        for name, plugins, flags, stays in (("turned off", {"external_access": False}, (), False),
                                            ("defaults for a damaged config.json", {}, ("--settings-defaulted",), True),
                                            ("AI chat off", {"external_access": True, "light_ai": False}, (), True)):
            with self.subTest(name), tempfile.TemporaryDirectory() as directory:
                pasted = Path(directory) / ".cursor/mcp.json"
                pasted.parent.mkdir()
                pasted.write_text(json.dumps({"mcpServers": {"agentic-complex": {
                    "command": str(Path(directory) / "bin/agentic-complex"), "args": ["mcp"]}}}), encoding="utf-8")
                self.snapshot(*flags, directory=directory, settings={"plugins": plugins})
                self.assertEqual("agentic-complex" in pasted.read_text(encoding="utf-8"), stays)

    def test_what_is_saved_while_agentd_starts_holds_once_it_is_ready(self):
        run = lambda mute, saved: self.snapshot(settings={"mute": mute, "redact_sensitive": mute},  # noqa: E731
                                                TEST_SAVED=json.dumps({"mute": saved, "redact_sensitive": saved}))
        on, off = run(False, True), run(True, False)
        self.assertEqual((on["mute"], off["mute"]), (True, False))
        self.assertNotEqual(on["sent"], off["sent"])

    def test_live_alone_initializes_window_privacy_without_observers(self):
        state = self.snapshot("--plugin-on", "screen_live", "--plugin-off", "screen_awareness",
                              "--plugin-off", "screen_reading", TEST_USER_COARSE="1")
        self.assertTrue(state["privacy_rules"])
        self.assertFalse(any(state["shared"].values()))
        self.assertEqual(state["kept"][1], ["her:sit"])
        self.assertFalse(any(state["kept"][0].values()), state["kept"][0])
        self.assertEqual(state["brief"], [200, 200])

    def test_a_restart_keeps_what_the_screenshot_switches_still_allow_and_takes_what_they_no_longer_do(self):
        background, attached, text = "background_screenshots", "screenshots", "window_text"
        awareness, reading = ("--plugin-on", "screen_awareness"), ("--plugin-off", "screen_awareness", "--plugin-on", "screen_reading")
        both = {"share_screen_text": True, "share_screenshots": True, "share_background_screenshots": True}
        run = lambda directory, kept, flags, settings: self.snapshot(  # noqa: E731
            *flags, directory=directory, settings=settings, TEST_KEPT=kept,
            AGENTD_DEV_CATALOG=str(AGENTD / "tests/fixtures/characters/current.json"))
        first = self.enterContext(tempfile.TemporaryDirectory())
        self.assertEqual(run(first, "store", awareness, both)["frames"], 1)
        for name, flags, settings, frames, episodes, *kept in (
                ("unchanged", awareness, both, 1, [background, attached, text]),
                ("background off", awareness, {**both, "share_background_screenshots": False}, 0, [attached, text]),
                ("all off", awareness, {}, 0, []),
                ("screen reading alone", reading, both, 1, [background, attached, text]),
                ("screen reading alone, background turned off live", reading, both, 0, [attached, text],
                 json.dumps({**both, "share_background_screenshots": False}))):
            with self.subTest(name), tempfile.TemporaryDirectory() as directory:
                shutil.copytree(first, directory, dirs_exist_ok=True)
                state = run(directory, *kept or ["read"], flags, settings)
                self.assertEqual((state["frames"], state["episodes"]), (frames, episodes))
                self.assertEqual(state["on_disk"], [frames, episodes, settings == both and not kept],
                                 "deleted, but left in the file or its -wal")

    def test_with_awareness_off_the_deletes_take_what_it_stored(self):
        both = {"share_screen_text": True, "share_screenshots": True, "share_background_screenshots": True, "share_agent_sessions": True}
        stored = {"observation_frames": 1, "coding_entries": 1, "events": 1, "timeline": 1}
        with tempfile.TemporaryDirectory() as directory:
            run = lambda clear, *flags: self.snapshot(  # noqa: E731
                *flags, directory=directory, settings=both, TEST_CLEAR=clear,
                AGENTD_DEV_CATALOG=str(AGENTD / "tests/fixtures/characters/current.json"))
            run("store", "--plugin-on", "screen_awareness", "--plugin-on", "coding_sessions")
            state = run("off", "--plugin-on", "coding_sessions")
        self.assertEqual((state["before"], state["left"]), (stored, dict.fromkeys(stored, 0)))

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


if __name__ == "__main__":
    probe()
