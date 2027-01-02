import json
from pathlib import Path
import sys
import tempfile
import threading
from types import SimpleNamespace
import unittest

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))

from api.context import ContextInputMixin  # noqa: E402
from character.focus import Focus  # noqa: E402
from character.gate import Gate  # noqa: E402
from daemon.context import ContextMixin  # noqa: E402
from observation.activity import assemble  # noqa: E402
from observation.attention import AttentionStore  # noqa: E402
from observation.blacklist import Blacklist  # noqa: E402
from observation.user_now import UserNow  # noqa: E402
from observation.user_state import BeforeAway, derive  # noqa: E402
from sessions.events import normalize_claude  # noqa: E402
from sessions.registry import Registry  # noqa: E402

T0 = 1792300000.0
START = 1797757200.0  # the scenarios' t = 0


def inputs(focus, sessions=()):
    """assemble()'s inputs with focus in front."""
    return {"now": T0, "focus": {"window_id": 2, "title": None, "since": T0, "secure_input": False, **focus},
            "page": None, "selection": None,
            "window_text": None, "observations": [], "sessions": list(sessions), "own_sessions": [], "events": []}


class _Clock:
    def __init__(self):
        self.now = START

    def __call__(self):
        return self.now


class _Own:
    """The own-session store as activity.snapshot() reads it."""

    def __init__(self):
        self.sessions = {}

    def put(self, body):
        self.sessions[body["session_id"]] = SimpleNamespace(native_id=None, to_dict=lambda body=dict(body): body)


class _Handler(ContextInputMixin):
    """The HTTP handler's input routes against the replay's stores; a rejected body is an error in the scenario."""

    def __init__(self, server):
        self.server = server

    def json(self, code, data):
        if code != 200:
            raise ValueError(f"{code} {data}")
        self.reply = data


class _Daemon(ContextMixin):
    """The server's activity() with typed_text and window_text consent granted, no judge or correction."""

    timeline = coding = None
    character_agent = None
    character, character_since = "aster", float("-inf")

    def __init__(self, attention, registry, own, user_now, gate, consent, text):
        self.capture = SimpleNamespace(window_text=lambda: text or None, observations_snapshot=lambda: [])
        self.attention, self.registry, self.sessions, self.user_now, self.gate = attention, registry, own, user_now, gate
        self.consent = consent
        self.before_away = BeforeAway()
        self._state_lock = threading.Lock()

    def external_session_activity_allowed(self):
        return True

    def _signals_open(self):
        return True

    def _session_rules(self):
        return lambda row: False

    def screen_text_allowed(self):
        return True


def _repeat(event):
    """One file event as single events: with "every", the body at t, t + every, ... up to "until" (inclusive), each
    "ramp" field (a dotted path: "idle_s", "input.key_idle_s")
    grown by its rate per second since t."""
    if "every" not in event:
        return [{k: event[k] for k in ("t", "kind", "body")}]
    out = []
    for step in range(int((event["until"] - event["t"]) / event["every"] + 1e-9) + 1):
        t = event["t"] + step * event["every"]
        body = json.loads(json.dumps(event["body"]))
        for path, rate in (event.get("ramp") or {}).items():
            *outer, key = path.split(".")
            holder = body
            for name in outer:
                holder = holder[name]
            value = round(holder[key] + rate * (t - event["t"]), 6)
            holder[key] = value
        out.append({"t": t, "kind": event["kind"], "body": body})
    return out


def load(path):
    """The scenario with its events expanded to single events in time order; at one time, in file order."""
    scenario = json.loads(Path(path).read_text(encoding="utf-8"))
    events = [single for event in scenario["events"] for single in _repeat(event)]
    return {**scenario, "events": sorted(events, key=lambda e: e["t"])}


def _stamped(kind, body, ts):
    if kind in ("sessions", "hook", "window_text"):
        return body
    return {**body, "ts": ts}


def replay(scenario):
    """(a check, the activity scene at its time) per check, in time order."""
    clock = _Clock()
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        policy = root / "config.json"
        policy.write_text('{"sense_input_counts": true}', encoding="utf-8")
        attention = AttentionStore(root / "attention.sqlite", Blacklist(root / "blacklist.json"),
                                   clock=clock)
        try:
            user_now, own, registry, text = UserNow(clock=clock), _Own(), Registry(epoch=1, clock=clock), {}
            gate = Gate()
            gate.user = user_now.snapshot
            consent = SimpleNamespace(snapshot=lambda: ({"typed_text": True},))
            handler = _Handler(SimpleNamespace(
                privacy_config=policy, user_now=user_now, gate=gate, coarse_logged=None, screen_paused=lambda: False,
                spatial=SimpleNamespace(at_table=lambda: False),
                attention=attention, focus=Focus(clock=clock), character_agent=None, thoughts=None, capture=SimpleNamespace(secure_input=lambda on: None),
                clock=clock, consent=consent, timeline=None, egress=None, stored_blacklist=lambda: attention.blacklist, paused_at=lambda ts: False))
            daemon = _Daemon(attention, registry, own, user_now, gate, consent, text)
            routes = {"coarse": handler._user_coarse, "attention": handler._window_beat,
                      "sessions": own.put,
                      "hook": lambda body: registry.ingest(normalize_claude(body, now=clock.now)),
                      "window_text": text.update}
            events, checks = scenario["events"], scenario["checks"]
            end = max(row["t"] for row in events + checks)
            times = sorted({row["t"] for row in events + checks} | set(range(int(end) + 1)))  # Spatial polls each second
            results, i = [], 0
            for t in times:
                clock.now = START + t
                while i < len(events) and events[i]["t"] <= t:
                    routes[events[i]["kind"]](_stamped(events[i]["kind"], events[i]["body"], clock.now))
                    i += 1
                user_now.tick(clock.now)
                scene = daemon.activity()
                results += [(check, scene) for check in checks if check["t"] == t]
            return results
        finally:
            attention.close()


class ScenarioTest(unittest.TestCase):
    """Timed inputs through agentd's own handlers, to what she thinks the user is doing.

    A scenario is {"name", "platform", "why", "events", "checks"}. An event is {"t": seconds from the start, "kind",
    "body"}, its body repeated by "every" and "until" (see _repeat): coarse and attention bodies are POST
    bodies whose "ts" the replay sets, a hook body is Claude Code's hook payload, a sessions body is one own coding session,
    a window_text body is the text read from the front window. A check is {"t"} with the scene's keys it expects."""

    def test_each_scenario_gives_the_scenes_it_expects(self):
        for path in sorted((HERE / "fixtures" / "activity_eval").glob("*.json")):
            scenario = load(path)
            for check, scene in replay(scenario):
                with self.subTest(scenario["name"], t=check["t"]):
                    self.assertEqual({"t": check["t"], **{key: scene[key] for key in check if key != "t"}}, check)


class ThreadTest(unittest.TestCase):
    def test_a_folder_that_becomes_a_repository_names_the_open_document(self):
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=sys.platform == "win32") as tmp:
            ledger = Path(tmp) / "ledger"
            window = {"app": "Code", "bundle_id": "com.microsoft.VSCode", "window_id": 2}
            record = {**window, "kind": "focus", "doc": str(ledger / "main.py"), "text": None, "target": None, "ts": T0}
            thread = lambda: derive([record], [], window, None, T0)["thread"]  # noqa: E731
            ledger.mkdir()
            self.assertIsNone(thread())
            (ledger / ".git").mkdir()
            self.assertEqual(thread(), "ledger")


class WindowsTerminalTest(unittest.TestCase):
    """A Windows session is tied to the front window only when the app the hook found it running in is in front."""

    def test_an_unrelated_approval_does_not_name_the_project(self):
        approval = {"display_session": "claude:a", "source": "claude", "cwd": "/work/ledger", "state": "awaiting_approval"}
        payroll = {"display_session": "claude:z", "source": "claude", "cwd": "/work/payroll", "state": "running"}
        for title, path, subject in (("main.py — payroll", "", "payroll"), ("main.py", "/work/payroll", "payroll"),
                                     ("main.py", "", "main.py")):
            with self.subTest(title=title, path=path):
                scene = inputs({"app": "Code", "bundle_id": "com.microsoft.VSCode", "title": title}, [approval, payroll])
                scene["window_text"] = {"text": path}
                result = assemble(scene, UserNow().snapshot())
                self.assertIn("claude:a", result["related_session_ids"])
                self.assertEqual(result["subject"], subject)

    def test_a_newer_look_still_under_way_hides_no_text_already_read(self):
        scene = inputs({"app": "Code", "bundle_id": "com.microsoft.VSCode", "title": "main.py"},
                       [{"display_session": "claude:z", "source": "claude", "cwd": "/work/payroll", "state": "running"}])
        read = {"window_id": 2, "requested_at": T0 - 2, "status": "ready", "text": "/work/payroll"}
        scene["observations"] = [read, {**read, "requested_at": T0 - 1, "status": "pending", "text": None}]
        self.assertEqual(assemble(scene, UserNow().snapshot())["subject"], "payroll")

    def test_the_title_names_the_session_by_its_folder_alone_with_either_separator(self):
        for root, sep, folder in (("C:\\Users\\alice\\src", "\\", "payroll"), ("/Users/alice/src", "/", "payroll"),
                                  ("/Users/alice/src", "/", "Pay-Roll v2")):
            with self.subTest(sep=sep, folder=folder):
                origin = {"kind": "unknown", "term_program": "windowsterminal.exe", "bundle_id": None}
                named = {"display_session": "claude:pay", "source": "claude", "cwd": root + sep + folder + sep,
                         "state": "running", "origin": origin}
                other = {**named, "display_session": "claude:led", "cwd": root + sep + "ledger"}
                result = assemble(inputs({"app": "Terminal", "bundle_id": "WindowsTerminal.exe",
                                          "title": f"{folder} - Windows Terminal"}, sessions=[other, named]), UserNow().snapshot())
                self.assertEqual(result["related_session_ids"], ["claude:pay"])
                self.assertFalse(any("alice" in fact for fact in result["facts"]), result["facts"])
