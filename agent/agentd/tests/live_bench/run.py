"""Time the live collaboration link against a scripted local model. No credentials, screen or native helper."""
import argparse
import base64
import json
import math
from pathlib import Path
import statistics
import sys
import time
from unittest.mock import patch

_TESTS = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(_TESTS.parent), str(_TESTS)]

import support  # noqa: E402,F401  (the test environment for agentd imports)
from character.guide import Guide  # noqa: E402
from infra import plugins  # noqa: E402
from live import provider, realtime  # noqa: E402
from live.session import LiveSessions  # noqa: E402
from live_bench.fake_realtime import FakeRealtime  # noqa: E402
from test_live_session import arm  # noqa: E402

SCENARIOS = Path(__file__).resolve().parent / "scenarios"
TURN_LIMIT = 10
BOUNDS = dict(x=0, y=20, width=1280, height=720)


def _desktop(buttons):
    """Native host fakes: every named button exists, and every press reads back verified."""
    elements = [dict(element_id=str(n + 1), role="AXButton", enabled=True, actions=["AXPress"],
                     bounds=dict(x=40 + 80 * (n % 6), y=60 + 40 * (n // 6), width=68, height=22))
                for n in range(len(buttons))]
    tree = "\n".join(f"{n + 1} button {name}" for n, name in enumerate(buttons))
    pressed = []

    def view(lease):
        lease.view = dict(target=lease.target, tree=tree, elements=elements, user_inputs=0)
        return lease.view

    def perform(lease, action):
        pressed.append(action)
        return dict(view(lease), action_id=str(len(pressed)), verified=True)

    return view, perform


def _stats(values):
    ordered = sorted(values)
    return {"count": len(ordered), "median_ms": round(statistics.median(ordered), 2),
            "p95_ms": ordered[max(0, math.ceil(.95 * len(ordered)) - 1)]}


def _table(runs, key):
    names = {}
    for run in runs:
        for name, ms in run[key]:
            names.setdefault(name, []).append(ms)
    return {name: _stats(values) for name, values in sorted(names.items())}


def bench(name, runs=50):
    """Run the scenario name runs times on one connection. Returns the report and the raw per-run records."""
    scenario = json.loads((SCENARIOS / (name + ".json")).read_text(encoding="utf-8"))
    ends, records = [], []
    view, perform = _desktop(scenario["buttons"])

    def trace(kind, tid, status, attrs):
        if attrs.get("stage") == "end":
            ends.append((status, attrs))

    def publish(event, data):
        arm(live, event, data)

    live = LiveSessions(Guide(publish), publish, lambda: True, lambda: False, lambda: provider.REALTIME,
                        lambda: "en", lambda: None, api_key=lambda: "offline_bench", character=lambda: "Bench",
                        trace=trace)
    with FakeRealtime(scenario["replies"]) as server, patch.object(realtime, "URL", server.url), \
            patch.dict(plugins.resolved, computer_use=True), patch("live.turn.Desktop.acquire", view), \
            patch("live.turn.Desktop.observe", view), patch("live.turn.Desktop.perform", perform):
        try:
            status, body = live.start()
            seen = {}
            for index in range(runs):
                record = {"run": index, "error": None, "samples": [], "turn": [], "verified": 0}
                records.append(record)
                if status != 200:
                    record["error"] = "start:" + str(body.get("error"))
                    continue
                if live._live is None:
                    record["error"] = "ended:" + str(live.state().get("ended"))
                    continue
                before = len(ends)
                jpeg = base64.b64encode(b"bench" + index.to_bytes(4, "big")).decode()
                live.frame(index + 1, jpeg, 640, 360, 17, BOUNDS, time.time(), .5, pid=44)
                code, reply = live.input({"phase": "text", "mode": scenario["mode"], "text": scenario["request"],
                                          "request_id": f"bench-{index}", "session_id": live.state()["session_id"]}, None)
                if code != 200:
                    record["error"] = "input:" + str(reply.get("error"))
                    continue
                if not support.wait_for(lambda: len(ends) > before and live._live and live._live.turn is None,
                                        timeout=TURN_LIMIT, step=.002):
                    record["error"] = "timeout"
                    live.input({"phase": "interrupt", "mode": scenario["mode"],
                                "session_id": live.state()["session_id"]}, None)
                measured = live.measurements()
                for sample in measured.get("samples", []):
                    if id(sample) not in seen:
                        seen[id(sample)] = sample
                        record["samples"].append((sample["name"], sample["ms"]))
                record["verified"] = sum(r.get("verified") is True for r in measured.get("receipts", []))
                if len(ends) > before:
                    end_status, summary = ends[before]
                    record["turn"] = list(summary.get("timings_ms", {}).items())
                    if record["error"] is None and end_status != "ok":
                        record["error"] = "end:" + str(summary.get("reason") or end_status)
                if record["error"] is None and record["verified"] != len(scenario["buttons"]):
                    record["error"] = f"verified:{record['verified']}/{len(scenario['buttons'])}"
        finally:
            live.stop()
        requests = sum(kind == "response.create" for kind, _ in server.received)

    failures = [{"run": r["run"], "reason": r["error"]} for r in records if r["error"]]
    report = {"scenario": name, "runs": runs, "failed": len(failures), "failures": failures,
              "model_requests": requests,
              "samples": _table(records, "samples"), "turn": _table(records, "turn"),
              "cold": {"samples": _table(records[:1], "samples"), "turn": _table(records[:1], "turn")},
              "warm": {"samples": _table(records[1:], "samples"), "turn": _table(records[1:], "turn")}}
    return report, records


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--scenario", required=True, choices=sorted(p.stem for p in SCENARIOS.glob("*.json")))
    parser.add_argument("--runs", type=int, default=50)
    parser.add_argument("--out", type=Path)
    args = parser.parse_args()
    report, _ = bench(args.scenario, args.runs)
    text = json.dumps(report, indent=2, ensure_ascii=False)
    if args.out:
        args.out.write_text(text + "\n", encoding="utf-8")
    print(text)
    return 1 if report["failed"] else 0


if __name__ == "__main__":
    sys.exit(main())
