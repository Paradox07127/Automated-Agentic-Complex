#!/usr/bin/env python3
"""Acceptance against ControlFixture.app only, with computer use switched on in Settings; no permission automation or user data."""
import argparse
import json
import re
from pathlib import Path
import sys
import time

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "agent" / "agentd"))
from tool_gateway.computer_use import ComputerControlClient, ComputerControlConfig, ComputerUseError


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--support-dir", required=True, type=Path)
    parser.add_argument("--session", default="own:control-acceptance")
    parser.add_argument("--exercise-fixture", action="store_true", help="Write synthetic text and press the fixture button")
    args = parser.parse_args()
    run = args.support_dir / "run"
    client = ComputerControlClient(ComputerControlConfig(str(run / "computer-control.sock")), args.session, allow_control=args.exercise_fixture)
    fixture = "local.agenticcomplex.controlfixture"
    checks = []

    def emit(name, **fields):
        checks.append({"check": name, **fields})
        print(json.dumps(checks[-1], ensure_ascii=False), flush=True)

    def observe():
        return client.call("desktop_observe", {"target": target, "include_text": True, "fresh": True}, internal=True)

    def unique(snapshot, text):
        """The number of the one tree line whose text, after its number, matches the pattern `text`."""
        candidates = [m.group(1) for line in snapshot["tree"].split("\n") if (m := re.fullmatch(r"\t*(\d+) " + text, line))]
        if len(candidates) != 1:
            raise RuntimeError("Fixture element was missing or ambiguous; no action taken")
        return candidates[0]

    status = client.call("desktop_status", {"target": {"bundle_id": fixture}})
    emit("status", enabled=status["enabled"], ax_trusted=status["ax_trusted"], windows=len(status.get("windows", [])))
    # The shell also matches an app by its exe or shown name, so only a window of this exact id is read, by pid and window.
    windows = [w for w in status.get("windows", []) if w["bundle_id"] == fixture]
    if len(windows) != 1:
        raise RuntimeError("Fixture window was missing or ambiguous; no action taken")
    target = {"pid": windows[0]["pid"], "window_id": windows[0]["window_id"]}
    snapshot = observe()
    emit("observation", lines=snapshot["lines"], includes_image="image" in snapshot)
    if not args.exercise_fixture:
        return 0

    field = unique(snapshot, r"text field.*")
    # New on every run, so a fixture left open by an earlier run cannot answer for this one.
    text = f"Agentic Complex synthetic acceptance {time.time_ns()}"
    result = client.call("desktop_act", {"snapshot_id": snapshot["snapshot_id"], "action": "set_value", "element_id": field, "text": text})
    emit("write", effect=result["effect"])
    if result["effect"] != "confirmed":
        raise RuntimeError("Synthetic text write was not confirmed")
    try:
        client.call("desktop_act", {"snapshot_id": snapshot["snapshot_id"], "action": "press", "element_id": field})
        raise RuntimeError("Consumed snapshot unexpectedly remained actionable")
    except ComputerUseError as error:
        if error.code != "unknown_snapshot":
            raise
        emit("client_replay_blocked", code=error.code)
    snapshot = observe()
    field = unique(snapshot, r"text field.*")
    result = client.call("desktop_verify", {"snapshot_id": snapshot["snapshot_id"], "element_id": field, "expected_value": text})
    if result.get("verified") is not True:
        raise RuntimeError("Synthetic text did not read back exactly")
    emit("text_verified", verified=True)

    time.sleep(0.3)  # Product deliberately limits effects to at most one per 250ms.
    snapshot = observe()
    button = unique(snapshot, r"button 执行测试.*")
    client.call("desktop_act", {"snapshot_id": snapshot["snapshot_id"], "action": "press", "element_id": button})
    snapshot = observe()
    expected = f"桥已打通 · {text}"
    label = unique(snapshot, r"static text.*" + re.escape(expected) + r".*")
    result = client.call("desktop_verify", {"snapshot_id": snapshot["snapshot_id"], "element_id": label, "expected_value": expected})
    if result.get("verified") is not True:
        raise RuntimeError("Fixture button effect did not read back")
    emit("button_verified", verified=True)
    emit("cancelled", cancelled=client.call("desktop_cancel", {}).get("cancelled"))
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except ComputerUseError as error:
        print(json.dumps({"blocked": error.code, "message": error.message}, ensure_ascii=False))
        raise SystemExit(2)
