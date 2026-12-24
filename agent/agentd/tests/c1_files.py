"""The C1 messages the other processes read, checked for agentd's tests: one message (`check_message`) against its
definition under protocol/C1-agent-events/messages and RULES, and a sequence of them (`check_file`)."""
import json
from pathlib import Path
import re

import support  # noqa: F401  (puts agentd on sys.path)
from c1 import (ENDED, HOLD_TRIGGERS, LAYER_CHANNELS, PAYLOADS, PLAY_FIELDS, STROKE_TRIGGERS,  # noqa: E402
                UNIT_FIELDS, contends)
from infra import schema  # noqa: E402

DEFINITIONS = {path.stem: schema.load(path)
               for path in (Path(__file__).resolve().parents[3] / "protocol/C1-agent-events/messages").glob("*.json")}
TARGETS = {"idle": (None,), "observe": ("window", "point", None), "short_walk": ("window", "point", "edge", "step", "stage"),
           "sit": ("window", "object", None), "hold_window_edge": ("window",),
           "attend_session": ("session",), "accompany": (None,), "listen": ("user", None), "think": (None,), "face": (None,),
           "perform": (None,), "dispatch_unit": ("point", "rect")}
UNIT_HOLD_S = (0.3, 10)
UNIT_TTL_S = (0.5, 30)
TTL_S = (0.5, 120)
BACK_ID = re.compile(r"u(?:[0-9]|[1-5][0-9]|6[0-3])")
BACK_PLACES = ("deck_user", "hand_user")  # places only back cards take; hand_her takes only faces


def _clip(m):
    """Problems with a perform's clip chain: its hold and hold_s name its own clips, and it plays on its own."""
    clip = m["clip"]
    if "chain" not in clip:
        return []
    problems, clips = [], [clip["id"]] + clip["chain"]
    if "hold" in clip and clip["hold"] not in clips:
        problems.append("clip.hold is its id or one of its chain")
    if not all(k in clips and k != clip.get("hold") for k in clip.get("hold_s", {})):
        problems.append("clip.hold_s maps its id and chain but the hold to finite seconds > 0")
    if m.get("layer", "base") != "base" or "within" in m or "loop" in m or m.get("start", "now") != "now":
        problems.append("a clip chain plays on layer base only, without within or loop, and starts now")
    if "hold" in clip and "request_end" not in m["exit"]:
        problems.append("a clip chain with a hold lists request_end in its exit")
    return problems


def _play(m):
    """Problems with how a perform plays: its layer's channels, and loop, ttl_s and within for that layer."""
    layer, problems = m.get("layer", "base"), []
    if m["channels"] != LAYER_CHANNELS[layer]:
        problems.append(f"a perform on layer {layer} uses channels {LAYER_CHANNELS[layer]}")
    if "loop" in m and layer != "base":
        problems.append("loop is true or false, and only on a base perform")
    if "ttl_s" in m and not TTL_S[0] <= m["ttl_s"] <= TTL_S[1]:
        problems.append(f"ttl_s is a number in {TTL_S[0]}-{TTL_S[1]}")
    if "within" in m and (layer != "base" or "clip" not in m):
        problems.append("within is only on a base clip perform")
    return problems


def _unit(m):
    """Problems with a dispatch_unit's act, hold_s, returns and ttl_s, and its channel."""
    problems = [f"a dispatch_unit has {k}" for k in UNIT_FIELDS + ("ttl_s",) if k not in m]
    if "hold_s" in m and not UNIT_HOLD_S[0] <= m["hold_s"] <= UNIT_HOLD_S[1]:
        problems.append(f"hold_s is a number in {UNIT_HOLD_S[0]}-{UNIT_HOLD_S[1]}")
    if "ttl_s" in m and not UNIT_TTL_S[0] <= m["ttl_s"] <= UNIT_TTL_S[1]:
        problems.append(f"a dispatch_unit's ttl_s is a number in {UNIT_TTL_S[0]}-{UNIT_TTL_S[1]}")
    if m["channels"] != ["companion"]:
        problems.append("a dispatch_unit uses channels ['companion']")
    return problems


def _behavior(m):
    problems, kind, kind_of = [], m["type"], (m["target"] or {}).get("kind")
    if kind_of not in TARGETS[kind]:
        problems.append(f"{kind} does not take target {kind_of!r}")
    if kind == "hold_window_edge" and kind_of == "window" and m["target"].get("side") is None:
        problems.append("hold_window_edge needs a side")
    if kind_of == "stage" and not {"across", "depth"} & m["target"].keys():
        problems.append("a stage target names across, depth or both")
    if kind == "face":
        if m.get("facing_yaw") is None:
            problems.append("face needs finite facing_yaw in -180...180")
        if m["channels"] != ["full_body"]:
            problems.append("face uses full_body only")
    elif m.get("facing_yaw") is not None:
        problems.append("facing_yaw is only valid on face")
    if kind == "perform":
        payloads = [k for k in PAYLOADS if k in m]
        if len(payloads) != 1:
            problems.append(f"perform carries exactly one of {PAYLOADS}")
        elif payloads == ["clip"]:
            problems += _clip(m)
        problems += _play(m)
    elif any(k in m for k in PAYLOADS + PLAY_FIELDS if not (k == "ttl_s" and kind == "dispatch_unit")):
        problems.append(f"{PAYLOADS + PLAY_FIELDS} are only valid on perform, but a dispatch_unit's ttl_s")
    if kind == "dispatch_unit":
        problems += _unit(m)
    elif any(k in m for k in UNIT_FIELDS):
        problems.append(f"{UNIT_FIELDS} are only valid on dispatch_unit")
    elif "companion" in m["channels"]:
        problems.append("the companion channel is a dispatch_unit's only")
    if kind == "attend_session" and m.get("display_session") != (m["target"] or {}).get("display_session"):
        problems.append("attend_session names its session in display_session and target")
    if "request_end" in m["exit"] and kind != "perform":
        problems.append("request_end is in the exit of a perform only")
    return problems


def _cards(m):
    problems, listed = [], set()
    for n, card in enumerate(m["cards"]):
        back = BACK_ID.fullmatch(card["id"]) is not None
        if card["place"] in BACK_PLACES and not back or card["place"] == "hand_her" and back:
            problems.append(f"cards[{n}]: only faces go to hand_her, only back cards to {' and '.join(BACK_PLACES)}")
        if card["id"] in listed:
            problems.append(f"cards[{n}]: {card['id']} is listed twice")
        listed.add(card["id"])
    return problems


def _receipt(m):
    if m.get("reason") in ("connection_lost", "user_play") and m["phase"] != "cancelled":
        return [f"{m['reason']} is a reason of cancelled only"]
    return []


def _entry(trigger, c):
    """Problems with a reaction entry's held loop, timed loops and stroke times (v2.8). Whether a clip loops is in the
    character's pack, which the checker does not read."""
    problems, clips = [], [c["clip"]] + c.get("chain", [])
    if "hold" in c and (trigger not in HOLD_TRIGGERS or c["hold"] not in clips):
        problems.append(f"reactions.{trigger}: hold is its clip or one of its chain, and only on {HOLD_TRIGGERS}")
    if not all(k in clips and k != c.get("hold") for k in c.get("hold_s", {})):
        problems.append(f"reactions.{trigger}: hold_s maps its clip and chain but the hold to finite seconds > 0")
    if "stroke_s" in c and (trigger not in STROKE_TRIGGERS or not all(k in clips for k in c["stroke_s"])):
        problems.append(f"reactions.{trigger}: stroke_s maps its clip and chain to seconds >= 0, only on "
                        f"{STROKE_TRIGGERS}")
    return problems


def _snapshot(m):
    problems = [f"behaviors[{n}]: {p}" for n, b in enumerate(m["behaviors"]) for p in _behavior(b)]
    return problems + [p for trigger, choices in m.get("reactions", {}).items() for c in choices for p in _entry(trigger, c)]


# What protocol/C1-agent-events/messages/<event>.json cannot say, for a message that fits it.
RULES = {"snapshot": _snapshot, "behavior": _behavior, "receipt": _receipt,
         "cards": _cards}


def check_message(message):
    """Problems with one message, its SSE event name in `event`; [] when it is a valid C1 message."""
    definition = DEFINITIONS.get(message.get("event"))
    if definition is None:
        return [f"unknown event {message.get('event')!r}"]
    data = {k: v for k, v in message.items() if k != "event"}
    problems = [f"{path or '$'}: {what}" for path, what in schema.problems(definition, data)]
    rule = RULES.get(message["event"])
    return problems or (rule(data) if rule else [])


def _activity(behavior):
    """What a behavior does, for the renewal rule: its type and target, and a perform's layer and payload too."""
    key = [behavior.get("type"), behavior.get("target")]
    if behavior.get("type") == "perform":
        key += [behavior.get("layer", "base")] + [behavior.get(k) for k in PAYLOADS]
    return json.dumps(key, sort_keys=True)


def check_file(messages):
    """Problems with a sequence of messages: each message, seq order, known behavior_ids, and what runs together."""
    problems, last = [], None
    running = {}  # behavior_id -> _activity of behaviors no receipt or cancel has ended
    sent = {}  # behavior_id -> its behavior message
    for i, message in enumerate(messages):
        problems += [f"#{i}: {p}" for p in check_message(message)]
        event, name = message["event"], message.get("behavior_id")
        if event != "receipt":
            if last is not None and message["seq"] <= last:
                problems.append(f"#{i}: seq does not increase")
            last = message["seq"]
        if event == "snapshot":  # it lists every running behavior
            sent.update((b["behavior_id"], b) for b in message["behaviors"])
            running = {b["behavior_id"]: _activity(b) for b in message["behaviors"]}
        elif event == "behavior":
            key, replaced = _activity(message), message.get("replaces")
            running = {b: k for b, k in running.items()
                       if b != replaced and (replaced is None or sent[b].get("within") != replaced)}
            if same := [b for b, k in running.items() if k == key]:
                problems.append(f"#{i}: {same[0]} with the same type and target still runs; renew it with replaces")
            if displaced := [b for b in running if contends(sent[b], message)
                             and set(message["channels"]) & set(sent[b]["channels"])]:
                problems.append(f"#{i}: overlaps {displaced[0]}; name it in replaces or cancel it (replaced) first")
            sent[name], running[name] = message, key
        elif event in ("receipt", "behavior_cancel") and name not in sent:
            problems.append(f"#{i}: behavior_id {name!r} was not sent before")
        elif event == "behavior_cancel" and message["reason"] == "exit" and message["condition"] not in sent[name]["exit"]:
            problems.append(f"#{i}: condition {message['condition']!r} is not in the behavior's exit")
        # a chain released with request_end plays its tail and runs until its terminal receipt
        if message.get("phase") in ENDED or event == "behavior_cancel" and message.get("condition") != "request_end":
            running = {b: k for b, k in running.items() if name not in (b, sent[b].get("within"))}
    return problems
