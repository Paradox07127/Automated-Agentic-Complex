import re
from datetime import datetime

VERSION = 1
PRODUCERS = ("agentd", "companion", "avatar", "tts")
STATUSES = ("ok", "blocked", "failed", "cancelled", "expired", "unknown")
TEXT_MAX = 4000
HEAD_MAX = 8
UUID = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
SPAN = re.compile(r"^[0-9a-f]{16}$")
WALL = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}(Z|[+-]\d{2}:\d{2})$")
OBSERVATION_STATES = ("ready", "declined", "unavailable", "expired", "cancelled", "failed")


def valid_wall(value):
    if not isinstance(value, str) or not WALL.fullmatch(value):
        return False
    try:
        return datetime.fromisoformat(value).utcoffset() is not None
    except ValueError:
        return False


def _enum(*values):
    return lambda v: v in values


def _opt(ok):
    return lambda v: v is None or ok(v)


def _matches(pattern):
    return lambda v: isinstance(v, str) and bool(pattern.fullmatch(v))


def _dict(v):
    return isinstance(v, dict)


def _str(v):
    return isinstance(v, str) and bool(v)


def _int(v):
    return isinstance(v, int) and not isinstance(v, bool) and v >= 0


def _text(v):
    if not isinstance(v, dict) or not _int(v.get("len")):
        return False
    if set(v) == {"len"}:
        return True
    return set(v) == {"len", "head"} and isinstance(v["head"], str) and len(v["head"]) <= min(HEAD_MAX, v["len"])


_opt_str, _opt_int = _opt(_str), _opt(_int)

SPEECH = {"speech_id": _str, "clause_id": _opt_str}
CLIP = {"behavior_id": _opt_str, "clip": _str}
# The kinds another process may send, with the attrs each needs.
REMOTE = {
    "playback.started": SPEECH,
    "playback.ended": SPEECH,
    "playback.interrupted": {**SPEECH, "reason": _str, "planned_ms": _opt_int},
    "playback.buffering": SPEECH,
    "playback.resumed": SPEECH,
    "playback.degraded": {**SPEECH, "reason": _str},
    "motion.started": CLIP,
    "motion.ended": CLIP,
    "trace.dropped": {"count": _int, "since": valid_wall},
    "ui.submitted": {},
    "ui.ack": {},
    "ui.first_text": {},
}
KINDS = frozenset({
    *REMOTE,
    "input.received", "context.assembled", "observation.requested", "observation.settled", "egress.checked",
    "model.started", "model.first_token", "model.finished", "model.usage", "thought.dropped", "tool.started",
    "tool.settled", "turn.settled", "line.parsed", "marker.dropped", "speech.requested", "speech.first_audio",
    "speech.finished", "body.state", "motion.core", "cancel.requested", "cancel.acked", "steer.settled",
    "gate.decided", "judge.decided", "behavior.ticked", "behavior.dispatched", "behavior.receipt",
    "behavior.refused", "behavior.refused_repeats", "behavior.cancelled", "behavior.unit_state",
    "signal.changed", "stage.changed", "director.level", "glance", "pause.changed", "meeting.changed",
    "cardtable.room", "motion.chosen", "motion.blend", "motion.state", "motion.panel", "motion.returned",
    "window.decided", "proactive.feedback", "dispatch.proposed", "dispatch.decided", "dispatch.failed",
    "dispatch.finished", "approval.opened", "approval.decided", "approval.retired", "desktop.lease_opened",
    "tool.verdict", "desktop.lease_released", "desktop.task_member", "motion.published", "motion.fallback",
    "motion.matched", "face.expression", "gaze.target", "table.cards", "motion.ambient", "live.step",
})
ENDS = {"observation.settled", "model.finished", "speech.finished", "playback.ended", "playback.interrupted",
        "motion.ended", "cancel.acked", "dispatch.finished", "approval.decided", "approval.retired",
        "tool.settled", "turn.settled"}
FIELDS = {
    "v": lambda v: type(v) is int and v == VERSION,
    "event_id": _matches(UUID),
    "trace_id": _matches(UUID),
    "turn_id": _opt_str,
    "turn_generation": _opt_int,
    "span_id": _matches(SPAN),
    "parent_span_id": _opt(_matches(SPAN)),
    "causation_id": _opt(_matches(UUID)),
    "producer": _enum(*PRODUCERS),
    "producer_epoch": lambda v: _int(v) and v >= 1,
    "seq": lambda v: _int(v) and v >= 1,
    "kind": _enum(*KINDS),
    "t_wall": valid_wall,
    "t_mono_ms": _int,
    "status": _enum(*STATUSES),
    "attrs": _dict,
}
OPTIONAL_FIELDS = {"t_recv_wall", "duration_ms", "text"}


def validate_event(e):
    if not isinstance(e, dict):
        return ["not an object"]
    errors = [f"unknown field {k}" for k in sorted(set(e) - set(FIELDS) - OPTIONAL_FIELDS)]
    for field, ok in FIELDS.items():
        if field not in e:
            errors.append(f"missing {field}")
        elif not ok(e[field]):
            errors.append(f"bad {field}: {e[field]!r}")
    if errors:
        return errors
    if (e["turn_id"] is None) != (e["turn_generation"] is None):
        errors.append("turn_id and turn_generation must both be null or both be set")
    if "t_recv_wall" in e and not valid_wall(e['t_recv_wall']):
        errors.append(f"bad t_recv_wall: {e['t_recv_wall']!r}")
    if e["kind"] in ENDS and not _int(e.get("duration_ms")):
        errors.append(f"{e['kind']} ends a span and needs duration_ms")
    if e["kind"] not in ENDS and "duration_ms" in e:
        errors.append(f"{e['kind']} does not end a span: no duration_ms")
    for key, ok in REMOTE.get(e["kind"], {}).items():
        if key not in e["attrs"]:
            errors.append(f"{e['kind']} needs attrs.{key}")
        elif not ok(e["attrs"][key]):
            errors.append(f"bad attrs.{key}: {e['attrs'][key]!r}")
    if "text" in e:
        if not isinstance(e["text"], dict):
            errors.append("text must be an object")
        else:
            for key, full in e["text"].items():
                value = e["attrs"].get(key)
                if not _text(value) or "head" not in value:
                    errors.append(f"text.{key} has no {{len, head}} in attrs")
                elif not isinstance(full, str) or len(full) > TEXT_MAX or not full.startswith(value["head"]):
                    errors.append(f"bad text.{key}")
    return errors
