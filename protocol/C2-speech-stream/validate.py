"""Check one C2 speech-timeline NDJSON stream. Exit 0 when valid.

Each event's shape is its definition under messages/<event>.json; `check` adds the rules across a stream's lines."""
import json
from pathlib import Path
import sys

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parents[1] / "agent" / "agentd"))

from infra import schema  # noqa: E402

MESSAGES = {p.stem: schema.load(p) for p in sorted((HERE / "messages").glob("*.json"))}
IDS = ("session_epoch", "turn_id", "speech_id")
# Segment fields required only when speech.begin.engine.kind is "gsv" (GPT-SoVITS, 1920 samples per token).
GSV_SEGMENT = ("semantic_tokens", "token_hop_samples")


def check(lines):
    events = [json.loads(l) for l in lines if l.strip()]
    if not events or not isinstance(events[0], dict) or events[0].get("event") != "speech.begin":
        return "first line must be speech.begin"
    for n, e in enumerate(events):
        definition = MESSAGES.get(e.get("event")) if isinstance(e, dict) else None
        if definition is None:
            return f"line {n}: unknown event"
        found = next(schema.problems(definition, e), None)
        if found:
            return f"line {n}: {e['event']}{'.' + found[0] if found[0] else ''}: {found[1]}"
    gsv = events[0]["engine"]["kind"] == "gsv"
    ids = tuple(events[0][k] for k in IDS)
    segments, next_audio, revisions, ended = {}, 0, {}, False
    for n, e in enumerate(events):
        kind = e["event"]
        if e["seq"] != n or tuple(e[k] for k in IDS) != ids:
            return f"line {n}: seq or ids"
        if ended:
            return f"line {n}: event after end"
        if kind == "speech.begin" and n:
            return f"line {n}: second begin"
        if kind == "segment":
            if gsv and any(k not in e for k in GSV_SEGMENT):
                return f"line {n}: gsv segment without semantic_tokens or token_hop_samples"
            if gsv and (e["token_hop_samples"] != 1920 or e["speech_samples"] != 1920 * e["semantic_tokens"]):
                return f"line {n}: speech_samples != 1920*tokens"
            segments[e["segment_index"]] = e
        if kind == "audio":
            if e["start_sample"] != next_audio:
                return f"line {n}: audio not contiguous"
            next_audio += e["samples"]
        if kind == "cues":
            seg = segments.get(e["segment_index"])
            if seg is None:
                return f"line {n}: cues before segment"
            if e["revision"] <= revisions.get(e["segment_index"], 0):
                return f"line {n}: revision must increase"
            revisions[e["segment_index"]] = e["revision"]
            lo, hi = seg["start_sample"], seg["start_sample"] + seg["speech_samples"]
            if not all(lo <= c["start"] < c["end"] <= hi for c in e["items"]):
                return f"line {n}: cue outside segment"
        if kind == "complete":
            if e["total_samples"] != next_audio or e["segments"] != len(segments):
                return f"line {n}: totals"
            ended = True
        if kind == "cancelled":
            ended = True
    return None if ended else "stream has no complete/cancelled"


if __name__ == "__main__":
    with open(sys.argv[1], encoding="utf-8") as f:
        err = check(f.readlines())
    if err:
        print(err)
    sys.exit(1 if err else 0)
