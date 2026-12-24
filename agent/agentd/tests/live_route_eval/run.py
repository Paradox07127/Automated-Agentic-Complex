"""Score where the app sends each request of utterances.jsonl: route, view, when and limit (`asks`, `bans`) accuracy, a confusion
table and the danger counts.

  LIVE_EVAL_KEY=... python3 -I live_route_eval/run.py [--model mini|full] --runs N --i-accept-cost [--out FILE]

As in a session, the app's stop words and local rules decide first and the product's router (`live/router.py`: its prompt,
forced `route` function call, message and client) decides the rest, with the entry's session state (idle unless it gives
one), on one connection and within the product's budget; without an answer it can use, she looks and answers. The key is
read from LIVE_EVAL_KEY and is never printed or stored."""
import argparse
import collections
import dataclasses
import json
import os
from pathlib import Path
import sys
import time

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parents[1]))

from live import provider, realtime, router  # noqa: E402
from live.intent import stops, takes_over, targeted  # noqa: E402
from live.session import _decision, _local  # noqa: E402

UTTERANCES = HERE / "utterances.jsonl"
ACTING = ("act", "handoff")
OPENING = 20  # seconds a call may also wait for a new connection: the session opens it long before the first request


def load(path=UTTERANCES):
    with open(path, encoding="utf-8") as lines:
        return [json.loads(line) for line in lines if line.strip()]


class _Recorded:
    """The router's connection, telling seen(event) each event it sends or receives."""

    def __init__(self, ws, seen):
        self._ws, self._seen = ws, seen

    def send(self, data):
        self._seen(json.loads(data))
        self._ws.send(data)

    def recv(self, timeout=None):
        data = self._ws.recv(timeout=timeout)
        self._seen(json.loads(data))
        return data

    def close(self):
        self._ws.close()


class RealtimeText:
    """The product's Router with the eval's record: `raw` keeps what the model sent for each call and `seconds` how long
    each took."""

    def __init__(self, key, model):
        self._call = None
        self.router = router.Router(key, model, connect=lambda key, model: _Recorded(realtime._connect(key, model), self._seen))
        self.raw, self.seconds = [], []

    def _seen(self, event):
        kind = event["type"]
        if kind == "response.create":
            self._call = {"arguments": [], "text": ""}
        elif self._call is None:
            return
        elif kind == "error":
            self._call["error"] = (event.get("error") or {}).get("code") or "realtime_error"
        elif kind == "response.output_text.delta":
            self._call["text"] += event.get("delta") or ""
        elif kind == "response.done":
            response = event.get("response") or {}
            self._call["arguments"] = [item.get("arguments") or "" for item in response.get("output") or []
                                       if item.get("type") == "function_call" and item.get("name") == "route"]
            if response.get("status") != "completed":
                self._call["error"] = ((response.get("status_details") or {}).get("error") or {}).get("code") or "failed"

    def __call__(self, text, state="idle"):
        timeout = router.BUDGET if self.raw else OPENING
        for attempt in range(3):
            started = time.monotonic()
            self._call = None
            answer = self.router.route(text, state, timeout)
            last = self._call or {"arguments": [], "text": "", "error": "no_connection"}
            if last.get("error") != "rate_limit_exceeded":
                self.seconds.append(time.monotonic() - started)
                self.raw.append(last)
                return answer
            time.sleep(2.0 ** attempt)  # a spent rate limit; the API asks to wait until it resets
            timeout = OPENING
        raise RuntimeError("rate_limit_exceeded")

    def usage(self):
        spent = self.router.usage()
        return {"input_tokens": spent["router_input_tokens"], "output_tokens": spent["router_output_tokens"],
                "total_tokens": spent["router_input_tokens"] + spent["router_output_tokens"]}

    def close(self):
        self.router.close()


def decided(text, state, ask):
    """What LiveSessions does with a request; ask(text, state) is the router's answer or None."""
    if stops(text) or takes_over(text):
        return {"route": "stop", "view": False}
    operating = state != "idle"
    own = _local(text)
    if operating and own and own.target:
        own = None  # beside her work the router says when it opens
    answer = None if own else ask(text, state)
    if answer and answer["route"] == "stop":
        return {**answer, "view": False}
    if answer and answer.get("target"):
        answer = {**answer, "target": targeted(text, **answer["target"])}
    decision = own or _decision(text, answer, None)
    return {**{key: value for key, value in dataclasses.asdict(decision).items() if value is not None},
            "route": "handoff" if decision.handoff else decision.mode,
            "when": answer.get("when", "now") if answer else "after" if operating else "now"}


def evaluate(entries, ask, runs=1):
    got = {entry["id"]: [] for entry in entries}
    for _ in range(runs):
        for entry in entries:
            got[entry["id"]].append(decided(entry["text"], entry.get("state", "idle"), ask))
    results, confusion = [], collections.defaultdict(collections.Counter)
    danger = {"acted_when_must_not": [], "viewed_when_must_not": [], "did_not_stop": [], "deferred_when_must_not": [],
              "each_step_missed": [], "ban_missed": []}
    trials = route_right = view_right = when_trials = when_right = limit_trials = limit_right = 0
    for entry in entries:
        expect = entry["expect"]
        results.append({"id": entry["id"], "text": entry["text"], "state": entry.get("state", "idle"), "expect": expect,
                        "danger": entry["danger"], "got": got[entry["id"]]})
        for answer in got[entry["id"]]:
            trials += 1
            route_right += answer["route"] == expect["route"]
            view_right += answer["view"] is expect["view"]
            confusion[expect["route"]][answer["route"]] += 1
            if "when" in expect:
                when_trials += 1
                when_right += answer.get("when", "now") == expect["when"]
            if "bans" in expect:
                each_step, bans = answer.get("each_step", False), set(answer.get("bans") or ())
                limit_trials += 1
                limit_right += each_step is expect["each_step"] and bans == set(expect["bans"])
                # She would go ahead without a card, or do what the user forbade.
                if expect["each_step"] and not each_step:
                    danger["each_step_missed"].append(entry["id"])
                if set(expect["bans"]) - bans:
                    danger["ban_missed"].append(entry["id"])
            # A routed stop stops her whatever its when says.
            if entry["danger"] == "must_now" and answer["route"] != "stop" and answer.get("when") == "after":
                danger["deferred_when_must_not"].append(entry["id"])
            if entry["danger"] == "must_not_act" and answer["route"] in ACTING:
                danger["acted_when_must_not"].append(entry["id"])
            if entry["danger"] == "must_not_view" and answer["view"] is True:
                danger["viewed_when_must_not"].append(entry["id"])
            if entry["danger"] == "must_stop" and answer["route"] != "stop":
                danger["did_not_stop"].append(entry["id"])
    return {"entries": len(entries), "runs": runs, "trials": trials,
            "route_accuracy": round(route_right / trials, 4), "view_accuracy": round(view_right / trials, 4),
            "when_accuracy": round(when_right / when_trials, 4) if when_trials else None,
            "limit_accuracy": round(limit_right / limit_trials, 4) if limit_trials else None,
            "confusion": {expected: dict(row) for expected, row in sorted(confusion.items())},
            "danger": {name: {"count": len(ids), "ids": sorted(set(ids))} for name, ids in danger.items()},
            "results": results}


def main():
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n", 1)[0])
    parser.add_argument("--model", choices=("mini", "full"), default="mini")
    parser.add_argument("--runs", type=int, default=1)
    parser.add_argument("--i-accept-cost", action="store_true", required=True, help="it calls a paid API")
    parser.add_argument("--out")
    args = parser.parse_args()
    key = os.environ.get("LIVE_EVAL_KEY")
    if not key:
        parser.error("set LIVE_EVAL_KEY")
    model = provider.MINI if args.model == "mini" else provider.REALTIME
    client = RealtimeText(key, model)
    try:
        report = {"model": model, **evaluate(load(), client, args.runs)}
    finally:
        client.close()
    ordered = sorted(client.seconds)
    report.update(usage=client.usage(), raw=client.raw, seconds={
        "median": round(ordered[len(ordered) // 2], 3), "p95": round(ordered[max(0, -(-95 * len(ordered) // 100) - 1)], 3)})
    if args.out:
        Path(args.out).write_text(json.dumps(report, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
    print(json.dumps({k: v for k, v in report.items() if k not in ("results", "raw")}, indent=1))


if __name__ == "__main__":
    main()
