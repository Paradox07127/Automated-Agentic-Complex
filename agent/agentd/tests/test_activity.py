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
from observation.user_state import UserState  # noqa: E402
from sessions.events import normalize_claude  # noqa: E402
from sessions.registry import Registry  # noqa: E402
from support import deny_blacklist  # noqa: E402

T0 = 1792300000.0
START = 1797757200.0  # the scenarios' t = 0


def inputs(focus, dwell=0.0, sessions=()):
    """assemble()'s inputs with focus in front for dwell seconds."""
    return {"now": T0, "focus": {"id": "focus:a", "window_id": 2, "title": None, "since": T0 - dwell, "secure_input": False,
                                 "fullscreen": False, **focus},
            "dwell_s": dwell, "presence": None, "user": None, "page": None, "recent_pages": [], "selection": None,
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
        self.sessions[body["session_id"]] = SimpleNamespace(to_dict=lambda body=dict(body): body)


class _Handler(ContextInputMixin):
    """The HTTP handler's input routes against the replay's stores; a rejected body is an error in the scenario."""

    def __init__(self, server):
        self.server = server

    def json(self, code, data):
        if code != 200:
            raise ValueError(f"{code} {data}")
        self.reply = data


class _Daemon(ContextMixin):
    """The server's activity() with typed_text and page_text consent granted, no interpreter, judge or correction."""

    correction = None
    timeline = None
    character_agent = None

    def __init__(self, attention, registry, own, user_now, gate, consent, text):
        self.capture = SimpleNamespace(window_text=lambda: text or None, observations_snapshot=lambda: [])
        self.attention, self.registry, self.sessions, self.user_now, self.gate = attention, registry, own, user_now, gate
        self.consent = consent
        self.user_state = UserState()
        self._state_lock = threading.Lock()

    def external_session_activity_allowed(self):
        return True

    def page_text_allowed(self):
        return True


def _repeat(event):
    """One file event as single events: with "every", the body at t, t + every, ... up to "until" (inclusive), each
    "ramp" field (a dotted path, a list index as a number: "idle_s", "input.key_idle_s", "events.0.value_len")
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
                holder = holder[int(name)] if isinstance(holder, list) else holder[name]
            value = round(holder[key] + rate * (t - event["t"]), 6)
            # an integer field stays an integer: /context/events rejects a float value_len
            holder[key] = int(value) if type(holder[key]) is int and value == int(value) else value
        out.append({"t": t, "kind": event["kind"], "body": body})
    return out


def load(path):
    """The scenario with its events expanded to single events in time order; at one time, in file order."""
    scenario = json.loads(Path(path).read_text(encoding="utf-8"))
    events = [single for event in scenario["events"] for single in _repeat(event)]
    return {**scenario, "events": sorted(events, key=lambda e: e["t"])}


def _stamped(kind, body, ts):
    if kind == "events":
        return {**body, "events": [{**e, "ts": ts} for e in body["events"]]}
    if kind in ("sessions", "hook", "window_text"):
        return body
    return {**body, "ts": ts}


def replay(scenario):
    """(a check, the activity scene with user_now's "doing" at its time) per check, in time order."""
    clock = _Clock()
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        policy = root / "config.json"
        policy.write_text('{"sense_input_counts": true}', encoding="utf-8")
        attention = AttentionStore(root / "attention.sqlite", Blacklist(deny_blacklist(root / "blacklist.json")),
                                   clock=clock)
        try:
            user_now, own, registry, text = UserNow(clock=clock), _Own(), Registry(epoch=1, clock=clock), {}
            gate = Gate()
            gate.user = user_now.snapshot
            consent = SimpleNamespace(snapshot=lambda: ({"typed_text": True},))
            handler = _Handler(SimpleNamespace(
                privacy_config=policy, user_now=user_now, gate=gate, coarse_logged=None, screen_paused=lambda: False,
                attention=attention, focus=Focus(clock=clock), character_agent=None, proactive=None, capture=None,
                clock=clock, consent=consent, timeline=None, paused_at=lambda ts: False))
            daemon = _Daemon(attention, registry, own, user_now, gate, consent, text)
            routes = {"coarse": handler._user_coarse, "attention": handler._window_beat,
                      "events": handler._attention_events, "browser": handler._browser, "sessions": own.put,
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
                scene = {**daemon.activity(), "doing": user_now.snapshot()["doing"]}
                results += [(check, scene) for check in checks if check["t"] == t]
            return results
        finally:
            attention.close()


class ScenarioTest(unittest.TestCase):
    """Timed inputs through agentd's own handlers, to what she thinks the user is doing.

    A scenario is {"name", "platform", "why", "events", "checks"}. An event is {"t": seconds from the start, "kind",
    "body"}, its body repeated by "every" and "until" (see _repeat): coarse, attention, events and browser bodies are POST
    bodies whose "ts" the replay sets, a hook body is Claude Code's hook payload, a sessions body is one own coding session,
    a window_text body is the text read from the front window. A check is {"t"} with the scene's keys it expects."""

    def test_each_scenario_gives_the_scenes_it_expects(self):
        for path in sorted((HERE / "fixtures" / "activity_eval").glob("*.json")):
            scenario = load(path)
            for check, scene in replay(scenario):
                with self.subTest(scenario["name"], t=check["t"]):
                    self.assertEqual({"t": check["t"], **{key: scene[key] for key in check if key != "t"}}, check)


class CorrectionTest(unittest.TestCase):
    def test_a_holding_correction_replaces_the_rules(self):
        code = {"app": "Code", "bundle_id": "com.microsoft.VSCode", "title": "ledger.py"}
        correction = {"activity": "reading", "until": T0 + 120, "focus_id": "focus:a"}
        inferred = assemble(inputs(code, 100.0))
        self.assertEqual((inferred["activity"], inferred["corrected"]), ("editing_code", False))
        result = assemble(inputs(code, 100.0), correction=correction)
        self.assertEqual({k: result[k] for k in ("activity", "confidence", "corrected", "can_interrupt", "facts",
                                                 "focus_id")},
                         {"activity": "reading", "confidence": 1.0, "corrected": True, "can_interrupt": True,
                          "facts": inferred["facts"], "focus_id": "focus:a"})
        # A hold flag still blocks interrupting.
        self.assertFalse(assemble(inputs({**code, "fullscreen": True}, 100.0), correction=correction)["can_interrupt"])
        # A focus id of null holds on any focus.
        self.assertTrue(assemble(inputs(code, 100.0), correction={**correction, "focus_id": None})["corrected"])


class WindowsTerminalTest(unittest.TestCase):
    """A waiting Windows session is tied to the front window only when the app the hook found it running in is in front."""

    def test_the_title_names_the_session_by_its_folder_alone_with_either_separator(self):
        for root, sep in (("C:\\Users\\alice\\src", "\\"), ("/Users/alice/src", "/")):
            with self.subTest(sep=sep):
                origin = {"kind": "unknown", "term_program": "windowsterminal.exe", "bundle_id": None}
                waiting = {"display_session": "claude:pay", "source": "claude", "cwd": root + sep + "payroll" + sep,
                           "state": "awaiting_approval", "origin": origin}
                other = {**waiting, "display_session": "claude:led", "cwd": root + sep + "ledger", "state": "running"}
                result = assemble(inputs({"app": "Terminal", "bundle_id": "WindowsTerminal.exe",
                                          "title": "payroll - Windows Terminal"}, sessions=[other, waiting]))
                self.assertNotIn("approval_elsewhere", result["holds"])
                self.assertFalse(any("alice" in fact for fact in result["facts"]), result["facts"])
