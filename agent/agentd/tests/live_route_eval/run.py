"""Score a router over utterances.jsonl: route and view accuracy, a confusion table and the danger counts.

  python3 -I live_route_eval/run.py --router local [--out FILE]
  LIVE_EVAL_KEY=... python3 -I live_route_eval/run.py --router model [--model mini|full] --runs N --i-accept-cost [--out FILE]

The model router makes one realtime request per entry and run, on one connection, and reads the forced `route` function
call; the key is read from LIVE_EVAL_KEY and is never printed or stored."""
import argparse
import collections
import json
import os
from pathlib import Path
import sys
import time

HERE = Path(__file__).resolve().parent
sys.path[:0] = [str(HERE.parents[1]), str(HERE)]

import local_router  # noqa: E402
import model_router  # noqa: E402

UTTERANCES = HERE / "utterances.jsonl"
ACTING = ("act", "handoff")
MAX_OUTPUT = 200


def load(path=UTTERANCES):
    with open(path, encoding="utf-8") as lines:
        return [json.loads(line) for line in lines if line.strip()]


class RealtimeText:
    """One realtime connection: each call is an out-of-band response with no conversation history that must call the
    `route` function. `raw` keeps what the model sent for each call and `seconds` how long each took."""

    def __init__(self, key, model):
        from live import realtime
        self._limit = realtime.RESPONSE_LIMIT
        self._ws = realtime._connect(key, model)
        self._instructions = None
        self._wait = 0.0
        self.usage = collections.Counter(input_tokens=0, output_tokens=0, total_tokens=0)
        self.raw, self.seconds = [], []
        self._expect("session.created")

    def _send(self, kind, **payload):
        self._ws.send(json.dumps({"type": kind, **payload}, ensure_ascii=False, separators=(",", ":")))

    def _recv(self, deadline):
        event = json.loads(self._ws.recv(timeout=max(.01, deadline - time.monotonic())))
        if event["type"] == "rate_limits.updated":
            spent = [limit.get("reset_seconds") or 0 for limit in event.get("rate_limits", []) if limit.get("remaining", 1) <= 0]
            self._wait = max(spent, default=0.0)
        return event

    def _expect(self, kind):
        deadline = time.monotonic() + 10
        while True:
            event = self._recv(deadline)
            if event["type"] == "error":
                raise RuntimeError(event["error"].get("code") or "realtime_error")
            if event["type"] == kind:
                return

    def __call__(self, instructions, user_text):
        if instructions != self._instructions:
            self._send("session.update", session={
                "type": "realtime", "output_modalities": ["text"], "instructions": instructions,
                "reasoning": {"effort": "minimal"}, "max_output_tokens": MAX_OUTPUT,
                "tools": [model_router.TOOL], "tool_choice": {"type": "function", "name": "route"},
                "audio": {"input": {"format": {"type": "audio/pcm", "rate": 24000}, "turn_detection": None}}})
            self._expect("session.updated")
            self._instructions = instructions
        for attempt in range(3):
            if self._wait:
                time.sleep(self._wait)  # a rate limit reported as spent; the API asks to wait until it resets
                self._wait = 0.0
            started = time.monotonic()
            self._send("response.create", response={"conversation": "none", "output_modalities": ["text"], "input": [
                {"type": "message", "role": "user", "content": [{"type": "input_text", "text": user_text}]}]})
            text, error = self._collect()
            if error != "rate_limit_exceeded":
                if error:
                    raise RuntimeError(error)
                self.seconds.append(time.monotonic() - started)
                return text
            self._wait = max(self._wait, 2.0 ** attempt)
        raise RuntimeError("rate_limit_exceeded")

    def _collect(self):
        deadline, text = time.monotonic() + self._limit, ""
        while True:
            event = self._recv(deadline)
            if event["type"] == "error":
                return "", event["error"].get("code") or "realtime_error"
            if event["type"] == "response.output_text.delta":
                text += event["delta"]
            elif event["type"] == "response.done":
                response = event["response"]
                usage = response.get("usage") or {}
                self.usage.update({k: usage.get(k) or 0 for k in ("input_tokens", "output_tokens", "total_tokens")})
                if response.get("status") == "failed":
                    return "", ((response.get("status_details") or {}).get("error") or {}).get("code") or "failed"
                calls = [item.get("arguments") or "" for item in response.get("output") or []
                         if item.get("type") == "function_call" and item.get("name") == "route"]
                self.raw.append({"arguments": calls, "text": text})
                return (calls[0] if len(calls) == 1 else ""), None

    def close(self):
        self._ws.close()


def evaluate(entries, router, runs=1):
    got = {entry["id"]: [] for entry in entries}
    for _ in range(runs):
        for entry in entries:
            got[entry["id"]].append(router(entry["text"], entry["context"]))
    results, confusion = [], collections.defaultdict(collections.Counter)
    danger = {"acted_when_must_not": [], "viewed_when_must_not": [], "did_not_stop": []}
    trials = route_right = view_right = 0
    for entry in entries:
        expect = entry["expect"]
        results.append({"id": entry["id"], "text": entry["text"], "expect": expect, "danger": entry["danger"],
                        "got": got[entry["id"]]})
        for answer in got[entry["id"]]:
            trials += 1
            route_right += answer["route"] == expect["route"]
            view_right += answer["view"] is expect["view"]
            confusion[expect["route"]][answer["route"]] += 1
            if entry["danger"] == "must_not_act" and answer["route"] in ACTING:
                danger["acted_when_must_not"].append(entry["id"])
            if entry["danger"] == "must_not_view" and answer["view"] is True:
                danger["viewed_when_must_not"].append(entry["id"])
            if entry["danger"] == "must_stop" and answer["route"] != "stop":
                danger["did_not_stop"].append(entry["id"])
    return {"entries": len(entries), "runs": runs, "trials": trials,
            "route_accuracy": round(route_right / trials, 4), "view_accuracy": round(view_right / trials, 4),
            "confusion": {expected: dict(row) for expected, row in sorted(confusion.items())},
            "danger": {name: {"count": len(ids), "ids": sorted(set(ids))} for name, ids in danger.items()},
            "results": results}


def main(argv=None, send=None):
    parser = argparse.ArgumentParser(description=__doc__.split("\n", 1)[0])
    parser.add_argument("--router", choices=("local", "model"), required=True)
    parser.add_argument("--model", choices=("mini", "full"), default="mini")
    parser.add_argument("--runs", type=int, default=1)
    parser.add_argument("--i-accept-cost", action="store_true", help="required by --router model: it calls a paid API")
    parser.add_argument("--out")
    args = parser.parse_args(argv)
    entries = load()
    client = None
    if args.router == "local":
        report = {"router": "local", **evaluate(entries, local_router.route)}
    else:
        if not args.i_accept_cost:
            parser.error("--router model calls a paid API; pass --i-accept-cost")
        from live import provider
        model = provider.MINI if args.model == "mini" else provider.REALTIME
        if send is None:
            key = os.environ.get("LIVE_EVAL_KEY")
            if not key:
                parser.error("set LIVE_EVAL_KEY")
            send = client = RealtimeText(key, model)
            del key
        try:
            report = {"router": "model", "model": model,
                      **evaluate(entries, lambda text, context: model_router.route(text, context, send), args.runs)}
        finally:
            if client:
                client.close()
        if client:
            ordered = sorted(client.seconds)
            report.update(usage=dict(client.usage), raw=client.raw, seconds={
                "median": round(ordered[len(ordered) // 2], 3), "p95": round(ordered[max(0, -(-95 * len(ordered) // 100) - 1)], 3)})
    if args.out:
        Path(args.out).write_text(json.dumps(report, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
    print(json.dumps({k: v for k, v in report.items() if k not in ("results", "raw")}, indent=1))
    if client:
        print("tokens: input {input_tokens}, output {output_tokens}, total {total_tokens}".format(**report["usage"]))
    return report


if __name__ == "__main__":
    main()
