"""Activity evaluation: replays timed scenario inputs through agentd's own handlers and scores activity, doing and mode.

A scenario (fixtures/activity_eval/*.json) is {"name", "platform", "why", "events", "checks"}. Each event is
{"t": seconds from the start, "kind": "coarse" | "attention" | "events" | "sessions", "body"}; the replay sets every
"ts" in a body to the event's time. coarse, attention and events bodies are the POST bodies of /user/coarse,
/context/attention and /context/events and go through those handlers; a sessions body is one own coding session
({"session_id", "target", "cwd", "state", "title"}), added or replaced by session_id. An event with "every" and
"until" repeats its body (see _repeat), optionally with a "ramp" of fields that grow per second. Each check is {"t"} with any of
"activity", "doing", "mode"; a key left out is not scored.

Usage: python3 -I activity_eval.py [scenario dir]"""
from pathlib import Path
import json
import sys
import tempfile
import threading
from types import SimpleNamespace

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))
sys.path.insert(1, str(HERE))  # support, when run as a script under -I

from api.context import ContextInputMixin  # noqa: E402
from character.focus import Focus  # noqa: E402
from daemon.context import ContextMixin  # noqa: E402
from observation.attention import AttentionStore  # noqa: E402
from observation.blacklist import Blacklist  # noqa: E402
from observation.user_now import UserNow  # noqa: E402
from observation.user_state import UserState  # noqa: E402
from sessions.registry import Registry  # noqa: E402
from support import deny_blacklist  # noqa: E402

SCENARIOS = HERE / "fixtures" / "activity_eval"
T0 = 1797757200.0  # the scenarios' t = 0
KINDS = ("coarse", "attention", "events", "sessions")
SCORED = ("activity", "doing", "mode")
POLL = 1.0  # seconds between activity reads, as Spatial polls


class _Clock:
    def __init__(self):
        self.now = T0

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

    def _json(self, code, data):
        if code != 200:
            raise ValueError(f"{code} {data}")
        self.reply = data


class _Daemon(ContextMixin):
    """The server's activity() with typed_text and page_text consent granted, no interpreter, judge or correction."""

    correction = None
    activity_decisions = None
    capture = None
    timeline = None
    character_agent = None

    def __init__(self, attention, registry, own, user_now, gate, consent):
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
    if kind == "sessions":
        return body
    return {**body, "ts": ts}


def replay(scenario):
    """[{"t", "expect": {scored keys the check names}, "actual": {activity, doing, mode}}] per check, in time order."""
    clock = _Clock()
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        policy = root / "config.json"
        policy.write_text('{"sense_input_counts": true}', encoding="utf-8")
        attention = AttentionStore(root / "attention.sqlite", Blacklist(deny_blacklist(root / "blacklist.json")),
                                   clock=clock)
        try:
            user_now = UserNow(clock=clock)
            gate = SimpleNamespace(fullscreen=False, user_speaking=False, meeting=False, typing=False)
            consent = SimpleNamespace(snapshot=lambda: ({"typed_text": True},))
            own = _Own()
            server = SimpleNamespace(privacy_config=policy, user_now=user_now, gate=gate, coarse_logged=None,
                                     screen_paused=lambda: False, attention=attention, focus=Focus(clock=clock),
                                     character_agent=None, proactive=None, capture=None, clock=clock,
                                     consent=consent, paused_at=lambda ts: False)
            handler = _Handler(server)
            daemon = _Daemon(attention, Registry(epoch=1, clock=clock), own, user_now, gate, consent)
            routes = {"coarse": handler._user_coarse, "attention": handler._attention_beat,
                      "events": handler._attention_events, "sessions": own.put}
            events = sorted(scenario["events"], key=lambda e: e["t"])
            checks = sorted(scenario["checks"], key=lambda c: c["t"])
            end = max([e["t"] for e in events] + [c["t"] for c in checks])
            times = sorted({e["t"] for e in events} | {c["t"] for c in checks}
                           | {step * POLL for step in range(int(end / POLL) + 1)})
            results, i = [], 0
            for t in times:
                clock.now = T0 + t
                while i < len(events) and events[i]["t"] <= t:
                    event = events[i]
                    try:
                        routes[event["kind"]](_stamped(event["kind"], event["body"], clock.now))
                    except ValueError as error:
                        raise ValueError(f"{scenario['name']} t={event['t']} {event['kind']}: {error}") from None
                    i += 1
                user_now.tick(clock.now)
                scene = daemon.activity()
                actual = {"activity": scene["activity"], "doing": user_now.snapshot()["doing"], "mode": scene["mode"]}
                for check in checks:
                    if check["t"] == t:
                        results.append({"t": t, "expect": {k: check[k] for k in SCORED if k in check},
                                        "actual": actual})
            return results
        finally:
            attention.close()


def score(results):
    """{key: (right, asked)} over the checks."""
    return {key: (sum(r["expect"][key] == r["actual"][key] for r in results if key in r["expect"]),
                  sum(key in r["expect"] for r in results)) for key in SCORED}


def main(argv):
    folder = Path(argv[1]) if len(argv) > 1 else SCENARIOS
    totals = {key: [0, 0] for key in SCORED}
    paths = sorted(folder.glob("*.json"))
    for path in paths:
        scenario = load(path)
        results = replay(scenario)
        right = sum(all(r["expect"][k] == r["actual"][k] for k in r["expect"]) for r in results)
        scores = score(results)
        for key, (ok, asked) in scores.items():
            totals[key][0] += ok
            totals[key][1] += asked
        print(f"{scenario['name']}: {right}/{len(results)} checks ("
              + ", ".join(f"{key} {ok}/{asked}" for key, (ok, asked) in scores.items()) + ")")
        for r in results:
            wrong = {k: (v, r["actual"][k]) for k, v in r["expect"].items() if v != r["actual"][k]}
            if wrong:
                print(f"  t={r['t']:g}: " + ", ".join(f"{k} expected {e} got {a}" for k, (e, a) in wrong.items()))
    print("ACTIVITY-EVAL: " + ", ".join(f"{ok}/{asked} {key}" for key, (ok, asked) in totals.items())
          + f", {len(paths)} scenarios")


if __name__ == "__main__":
    main(sys.argv)
