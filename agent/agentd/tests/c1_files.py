"""Test checks of whole C1 files: a fixture's message sequence (`check_file`) and a player fixture
(`check_player_fixture`), on top of c1.check_message."""
import json

import support  # noqa: F401  (puts agentd on sys.path)
from c1 import (ENDED, EXIT_RECEIPTS, MOTION_STATE_KEYS, MOTION_STATE_PHASES, ORIGINS, PAYLOADS, REACTION_TRIGGERS,  # noqa: E402
                USER_PHASES, check_message, contends)

WITHIN = ("sit", "climb_window_top")  # behaviors a base clip perform may play within
ENDED_TRIGGERS = ("pat", "present")  # triggers a player fixture's local step may end
PLAYER_KEYS = {"name", "character", "steps", "expect"}  # and the optional poses


def _int(value):
    return isinstance(value, int) and not isinstance(value, bool)


def _str_or_none(value):
    return value is None or isinstance(value, str) and value != ""

def _receipt_fits(receipt, behavior, renewal, last_phase):
    """Problems with a receipt against the behavior it answers."""
    if behavior is None:
        return []
    problems, phase, at, end = [], receipt.get("phase"), receipt.get("at_ms"), behavior.get("expires_at_ms")
    if _int(at) and _int(end):
        if phase == "expired" and at < end and "ttl_s" not in behavior:
            problems.append("expired before expires_at_ms")
        if phase != "expired" and at > end:
            problems.append(f"{phase} after expires_at_ms; the behavior expired first")
    if renewal and last_phase is None and phase != "running":
        problems.append("a renewal has no entry motion: its first receipt is running")
    target = behavior.get("target") or {}
    gaze = bool(behavior.get("channels")) and set(behavior["channels"]) <= {"eyes", "head"}  # attend_session@user
    if target.get("kind") == "session" and target.get("window_id") is None and not gaze \
            and (phase in ("running", "completed") or phase == "blocked" and receipt.get("reason") != "target_gone"):
        problems.append("a session target without window_id ends blocked / target_gone")
    if receipt.get("turn_generation") != behavior.get("turn_generation"):
        problems.append("a receipt carries its behavior's turn_generation")
    return problems


def _activity(behavior):
    """What a behavior does, for the renewal rule: its type and target, and a perform's layer and payload too."""
    key = [behavior.get("type"), behavior.get("target")]
    if behavior.get("type") == "perform":
        key += [behavior.get("layer", "base")] + [behavior.get(k) for k in PAYLOADS]
    return json.dumps(key, sort_keys=True)


def check_file(data):
    """Problems with one fixture file {description, messages}: each message, seq order, known behavior_ids."""
    if not isinstance(data, dict) or not isinstance(data.get("description"), str) \
            or not isinstance(data.get("messages"), list) or not data["messages"]:
        return ["a fixture is {description, messages: [...]}"]
    problems, seen, last = [], set(), None
    running = {}  # behavior_id -> (type, target) of behaviors no receipt or cancel has ended
    phases = {}  # behavior_id -> its last receipt phase
    clauses = set()  # (utterance_id, clause_id, spoken_text_revision) that already have a clause_intent
    sent = {}  # behavior_id -> its behavior message
    renewals = set()  # behavior_ids that renew a running behavior of the same type and target
    exited = {}  # behavior_id -> the condition of its behavior_cancel / exit
    for i, message in enumerate(data["messages"]):
        problems += [f"#{i}: {p}" for p in check_message(message)]
        if not isinstance(message, dict):
            continue
        # a chain released with request_end plays its tail and runs until its terminal receipt
        released = message.get("event") == "behavior_cancel" and message.get("reason") == "exit" \
            and message.get("condition") == "request_end"
        if "seq" in message and message["event"] != "receipt":
            if last is not None and message["seq"] <= last:
                problems.append(f"#{i}: seq does not increase")
            last = message["seq"]
        resumed = message.get("behaviors") if message.get("event") == "snapshot" else None
        if isinstance(resumed, list):
            running.clear()  # a snapshot lists every running behavior
        for behavior in resumed if isinstance(resumed, list) else ():
            if isinstance(behavior, dict) and phases.get(behavior.get("behavior_id")) in ENDED:
                problems.append(f"#{i}: snapshot resumes an ended behavior; renew it under a new behavior_id")
            if isinstance(behavior, dict):  # a resumed behavior counts as sent
                sent[behavior.get("behavior_id")] = behavior
                seen.add(behavior.get("behavior_id"))
                running[behavior.get("behavior_id")] = _activity(behavior)
        if message.get("event") == "behavior":
            if "within" in message and not (message["within"] in running
                                            and sent.get(message["within"], {}).get("type") in WITHIN):
                problems.append(f"#{i}: within names no running behavior of {WITHIN}")
            key = _activity(message)
            same = [b for b, k in running.items() if k == key and b != message.get("replaces")]
            if same:
                problems.append(f"#{i}: {same[0]} with the same type and target still runs; renew it with replaces")
            if running.get(message.get("replaces")) == key and \
                    sent.get(message.get('replaces'),{}).get('facing_yaw') == message.get('facing_yaw'):
                renewals.add(message.get("behavior_id"))
            for b in [b for b in running if message.get("replaces") and sent.get(b, {}).get("within") == message["replaces"]]:
                del running[b]  # a clip within a sit or climb ends when it is replaced
            channels = set(message.get("channels") or ())
            displaced = [b for b in running if b != message.get("replaces") and contends(sent.get(b, {}), message)
                         and channels & set(sent.get(b, {}).get("channels") or ())]
            if displaced:
                problems.append(f"#{i}: overlaps {displaced[0]}; name it in replaces or cancel it (replaced) first")
            sent[message.get("behavior_id")] = message
            if exited.get(message.get("replaces")) == "request_end":
                del exited[message["replaces"]]
            running.pop(message.get("replaces"), None)
            running[message.get("behavior_id")] = key
            seen.add(message.get("behavior_id"))
        elif message.get("event") in ("receipt", "behavior_cancel") and message.get("behavior_id") not in seen:
            problems.append(f"#{i}: behavior_id {message.get('behavior_id')!r} was not sent before")
        elif message.get("event") == "behavior_cancel" and not released or message.get("phase") in ENDED:
            running.pop(message.get("behavior_id"), None)
            for b in [b for b in running if sent.get(b, {}).get("within") == message.get("behavior_id")]:
                del running[b]  # a clip within a sit or climb ends with it
        if message.get("event") == "behavior_cancel" and message.get("reason") == "exit":
            if message.get("condition") not in (sent.get(message.get("behavior_id")) or {}).get("exit", ()):
                problems.append(f"#{i}: condition {message.get('condition')!r} is not in the behavior's exit")
            exited[message.get("behavior_id")] = message.get("condition")
        elif message.get("event") == "behavior_cancel" and exited.get(message.get("behavior_id")) == "request_end":
            del exited[message["behavior_id"]]
        if message.get("event") == "clause_intent" and message.get("clause_id") is not None:
            key = tuple(message.get(k) for k in ("utterance_id", "clause_id", "spoken_text_revision"))
            if key in clauses:
                problems.append(f"#{i}: a second clause_intent for {key}; agentd sends at most one")
            clauses.add(key)
        if message.get("event") == "receipt":
            problems += [f"#{i}: {p}" for p in _receipt_fits(message, sent.get(message.get("behavior_id")),
                                                             message.get("behavior_id") in renewals,
                                                             phases.get(message.get("behavior_id")))]
            last_phase = phases.get(message.get("behavior_id"))
            condition = exited.get(message.get("behavior_id"))
            ends = (EXIT_RECEIPTS[condition], "expired") if condition == "request_end" \
                else (EXIT_RECEIPTS.get(condition),)
            if condition in EXIT_RECEIPTS and message.get("phase") not in ends:
                problems.append(f"#{i}: after an exit on {condition} the receipt is {' or '.join(ends)}")
            if last_phase is None and message.get("phase") not in ("prepared", "running", "rejected"):
                problems.append(f"#{i}: the first receipt of a behavior is prepared, running or rejected")
            if last_phase in ENDED:
                problems.append(f"#{i}: a receipt after the terminal phase {last_phase}")
            phases[message.get("behavior_id")] = message.get("phase")
    return problems


def _expected_state(state, sent):
    """Problems with an expected motion_state (C3 motion_state without clip) against the behaviors the steps sent."""
    if not isinstance(state, dict) or set(state) != MOTION_STATE_KEYS:
        return [f"motion_state is exactly {sorted(MOTION_STATE_KEYS)}; a fixture leaves out the clip"]
    problems = []
    if state["origin"] not in ORIGINS:
        problems.append(f"origin is one of {ORIGINS}")
    if state["behavior_id"] is None and state["origin"] == "agent":
        problems.append("a null behavior_id is a local reaction's or a user play's")
    elif state["behavior_id"] is not None and state["origin"] in ("local", "user"):
        problems.append("a local reaction's or a user play's behavior_id is null")
    elif state["behavior_id"] is not None and state["behavior_id"] not in sent:
        problems.append(f"behavior_id {state['behavior_id']!r} was not sent in a step")
    if state["phase"] not in (USER_PHASES if state["origin"] == "user" else MOTION_STATE_PHASES):
        problems.append(f"phase is one of {MOTION_STATE_PHASES}, a user play's one of {USER_PHASES}")
    if not isinstance(state["resting"], bool) or not isinstance(state["busy"], bool):
        problems.append("resting and busy are true or false")
    return problems


def check_player_fixture(data):
    """Problems with one player fixture {name, character, steps, expect, poses?}: timed C1 messages and local inputs
    go in, the renderer's motion_state sequence comes out."""
    if not isinstance(data, dict) or not PLAYER_KEYS <= set(data) <= PLAYER_KEYS | {"poses"} \
            or not isinstance(data["name"], str) or not data["name"] or not _str_or_none(data["character"]) \
            or not isinstance(data["steps"], list) or not data["steps"] \
            or not isinstance(data["expect"], list) or not data["expect"]:
        return ["a player fixture is {name, character, steps: [...], expect: [...]}, optionally poses"]
    problems = [] if data.get("poses", []) == [] else ["poses is [] until pose expectations are defined"]
    messages, at = [], 0
    for i, step in enumerate(data["steps"]):
        if not isinstance(step, dict) or set(step) not in ({"t_ms", "c1"}, {"t_ms", "local"}) \
                or not _int(step["t_ms"]) or step["t_ms"] < at:
            problems.append(f"step {i}: {{t_ms, c1}} or {{t_ms, local}}, t_ms an int >= 0 that does not decrease")
            continue
        at = step["t_ms"]
        if "local" in step:
            local = step["local"]
            if not isinstance(local, dict) or set(local) not in ({"input"}, {"input", "end"}) \
                    or local["input"] not in REACTION_TRIGGERS \
                    or "end" in local and (local["end"] is not True or local["input"] not in ENDED_TRIGGERS):
                problems.append(f"step {i}: local is {{input}}, one of {REACTION_TRIGGERS}, or {{input, end: true}} "
                                f"for one of {ENDED_TRIGGERS}")
        elif not isinstance(step["c1"], dict) or step["c1"].get("event") == "receipt":
            problems.append(f"step {i}: c1 is a message agentd sends")
        else:
            messages.append(step["c1"])
    if messages:
        problems += [f"c1 {p}" for p in check_file({"description": data["name"], "messages": messages})]
    sent = set()
    for message in messages:
        resumed = message.get("behaviors") if message.get("event") == "snapshot" else None
        for behavior in [message] if message.get("event") == "behavior" else resumed if isinstance(resumed, list) else ():
            if isinstance(behavior, dict):
                sent.add(behavior.get("behavior_id"))
    at = 0
    for i, expected in enumerate(data["expect"]):
        if not isinstance(expected, dict) or set(expected) != {"t_ms_max", "motion_state"} \
                or not _int(expected["t_ms_max"]) or expected["t_ms_max"] < at:
            problems.append(f"expect {i}: {{t_ms_max, motion_state}}, t_ms_max an int >= 0 that does not decrease")
            continue
        at = expected["t_ms_max"]
        problems += [f"expect {i}: {p}" for p in _expected_state(expected["motion_state"], sent)]
    return problems
