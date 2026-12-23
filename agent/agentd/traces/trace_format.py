"""T1 trace event format v1: validate one event."""
import re
from datetime import datetime

from infra.numbers import finite_number


TRACE_FAILURE_REASONS = frozenset((
    "ws_text_not_allowed", "ws_decision_not_allowed", "cloud_text_not_allowed", "cloud_decision_not_allowed",
    "decision_rate_limited", "usage_limit", "decision_queue_full", "decision_input_budget", "decision_stale",
    "decision_cancelled", "decision_closed", "decision_uncertain", "decision_service_unavailable",
    "cloud_decision_unavailable", "decision_transport_failed", "invalid_decision_response", "invalid_answers",
    "missing_api_key", "credential_permissions", "credentials_rejected", "model_access_denied", "sign_in_required",
    "auth_unavailable", "plan_usage_not_enabled", "select_model", "inference_not_completed",
))

VERSION = 1
PRODUCERS = ("agentd", "companion", "avatar", "tts")
STATUSES = ("ok", "blocked", "failed", "cancelled", "expired", "unknown")
TEXT_MAX = 4000
HEAD_MAX = 8
UUID = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
SPAN = re.compile(r"^[0-9a-f]{16}$")
WALL = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}(Z|[+-]\d{2}:\d{2})$")
OBSERVATION_STATES = ("ready", "declined", "unavailable", "expired", "cancelled", "failed")
SIGNAL_SOURCES = ("coarse", "content", "pointer", "attention", "present", "touch", "override", "pause", "turn")
SIGNAL_WORD = re.compile(r"[a-z][a-z0-9_]{0,31}")
STAGES = ("offstage", "quiet", "normal", "engaged")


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


def _each(ok):
    return lambda v: isinstance(v, list) and all(map(ok, v))


def _table(ok):
    return lambda v: isinstance(v, dict) and all(isinstance(k, str) and ok(x) for k, x in v.items())


def _matches(pattern):
    return lambda v: isinstance(v, str) and bool(pattern.fullmatch(v))


def _dict(v):
    return isinstance(v, dict)


def _list(v):
    return isinstance(v, list)


def _str(v):
    return isinstance(v, str) and bool(v)


def _int(v):
    return isinstance(v, int) and not isinstance(v, bool) and v >= 0


def _bool(v):
    return isinstance(v, bool)


def _positive(v):
    return finite_number(v) and v > 0


def _text(v):
    if not isinstance(v, dict) or not _int(v.get("len")):
        return False
    if set(v) == {"len"}:
        return True
    return set(v) == {"len", "head"} and isinstance(v["head"], str) and len(v["head"]) <= min(HEAD_MAX, v["len"])


def _signal_value(v):
    return _bool(v) or finite_number(v) or _matches(SIGNAL_WORD)(v)


_opt_str, _opt_int, _opt_text, _opt_number = _opt(_str), _opt(_int), _opt(_text), _opt(finite_number)
_strs = _each(_str)

OBSERVED_BY = ("poll", "step", "receipt", "offer", "facing", "panel", "typing")
SPEECH = {"speech_id": _str, "clause_id": _opt_str}
SPEECH = {"speech_id": _str, "clause_id": _opt_str}
# kind -> required attrs; the value checks each one.
KINDS = {
    "input.received": {"source": _enum("text", "voice", "proactive", "announce", "ritual", "gift", "tap", "background"), "text": _opt_text},
    "context.assembled": {"items": _each(lambda i: _dict(i) and {"type", "observation_id", "at"} <= set(i))},
    "observation.requested": {"request_id": _str, "mode": _enum("text", "ocr", "image"),
                              "purpose": _enum("current", "recall"), "window_id": _int},
    "observation.settled": {"request_id": _str, "state": _enum(*OBSERVATION_STATES)},
    "egress.checked": {"result": _enum("pass", "blocked"), "category": _opt_str, "redactions": _int},
    "model.started": {"model": _str, "call": _enum("judge", "behavior", "vision", "capture_judge", "eval", "character_agent")},
    "model.first_token": {},
    "model.finished": {"model": _str, "input_tokens": _int, "output_tokens": _int, "stop_reason": _str},
    "model.usage": {"purpose": _str, "status": _str},
    "thought.dropped": {"reason": _str},
    "tool.started": {"tool": _str, "call_id": _str},
    "tool.settled": {"tool": _str, "call_id": _str, "outcome": _enum("completed", "failed", "waiting_user"),
                     "error_code": _opt_str},
    "turn.settled": {"state": _enum("completed", "failed", "cancelled", "interrupted", "waiting_user"),
                     "error_code": _opt_str, "outcome": _opt_str},
    "line.parsed": {"line_id": _str, "intents": _list, "target": _opt(lambda v: isinstance(v, (str, dict))),
                    "first_sentence_only": _bool, "text": _text},
    "marker.dropped": {"kind": _enum("intent", "emotion", "motion", "point"),
                       "reason": _enum("unknown", "invalid", "cut_off")},
    "speech.requested": {**SPEECH, "line_id": _str, "text": _text},
    "speech.first_audio": SPEECH,
    "speech.finished": {**SPEECH, "total_samples": _int},
    "playback.started": SPEECH,
    "playback.ended": SPEECH,
    "playback.interrupted": {**SPEECH, "reason": _str, "planned_ms": _opt_int},
    "playback.buffering": SPEECH,
    "playback.resumed": SPEECH,
    "playback.degraded": {**SPEECH, "reason": _str},
    "motion.started": {"behavior_id": _opt_str, "clip": _str},
    "motion.ended": {"behavior_id": _opt_str, "clip": _str},
    "body.state": {"rev": _int, "at_ms": _int, "holder": _opt_str, "blocks": _strs, "places": _dict},
    "motion.core": {"at_ms": _int, "kind": _str, "phase": _str, "behavior_id": _opt_str,
                    "window_id": _opt_int, "reason": _opt_str, "from_x": _opt_number,
                    "to_x": _opt_number},
    "cancel.requested": {"by": _enum("ptt", "text", "stop_command", "supersede", "character_switch", "system"),
                         "target": _enum("turn", "speech", "observation", "dispatch")},
    "cancel.acked": {"target": _enum("turn", "speech", "observation", "dispatch")},
    "steer.settled": {"accepted": _bool, "code": _opt_str},
    "gate.decided": {"kind": _str, "level": _str, "speak": _bool, "reason": _opt_str},
    "judge.decided": {"backend": _enum("rules", "haiku", "character_agent"),
                      "answers": _each(lambda a: _dict(a) and {"id", "value", "prob"} <= set(a))},
    "behavior.ticked": {"chosen": _opt_str, "reason": _opt_str},
    "behavior.dispatched": {"behavior_id": _str, "behavior_type": _str},
    "behavior.receipt": {"behavior_id": _str, "behavior_type": _str, "phase": _str, "reason": _opt_str},
    "behavior.refused": {"behavior_type": _str, "trigger_source": _str, "trigger_event": _opt_str,
                         "priority": _int, "channels": _strs, "reason": _str},
    "behavior.refused_repeats": {"behavior_type": _str, "trigger_event": _opt_str, "reason": _str,
                                 "count": lambda v: _int(v) and v >= 1},
    "behavior.cancelled": {"behavior_id": _str, "behavior_type": _str, "reason": _str, "source": _str},
    # why: unknown_behavior, after_terminal
    "behavior.unit_state": {"behavior_id": _str, "phase": _str, "applied": _bool, "why": _opt_str},
    "signal.changed": {"source": _enum(*SIGNAL_SOURCES), "key": _str, "value": _signal_value,
                       "revision": _opt_int},
    "stage.changed": {"from": _enum(*STAGES), "to": _enum(*STAGES), "revision": _int},
    "director.level": {"from": _opt_str, "to": _str, "reason": _str},
    # yaw: her body's
    "glance": {"phase": _enum("start", "over", "skipped"), "window_id": _opt_int,
               "yaw": _opt_number, "reason": _str},
    "pause.changed": {"until": _opt(valid_wall)},
    "meeting.changed": {"on": _bool},
    "cardtable.room": {"room": _opt_str, "station": _opt_str,
                       "reason": _enum("start", "leave", "game_end", "hidden", "timeout"), "request_id": _str},
    "motion.chosen": {"clip": _str, "why": _str, "layer": _enum(None, "base", "overlay"),
                      "behavior_id": _opt_str, "t_s": lambda v: finite_number(v) and v >= 0},
    "motion.blend": {"from": _opt_str, "to": _opt_str, "from_clip": _str, "to_clip": _str, "gap_cm": _opt_number,
                     "blend_s": _opt_number, "skipped": _bool},
    # attrs.repeats, when present: the identical cycle ends left out before it (traces/motion_lane.py)
    "motion.state": {"origin": _enum("agent", "local", "user"),
                     "phase": _enum("started", "cycle_end", "ended", "expired", "rejected"), "clip": _str,
                     "behavior_id": _opt_str},
    "spatial.began": {"epoch": _int, "preset": _str, "stage": _enum(*STAGES)},
    "situation.observed": {"by": _enum(*OBSERVED_BY), "fullscreen": _bool, "user_speaking": _bool, "speaking": _bool,
                           "voicing": _bool, "typing": _bool, "line_id": _opt_str, "absence_since": _opt_number,
                           "session": _opt_str, "state": _str, "needs_user": _bool, "related": _strs,
                           "window_id": _opt_int, "activity": _opt_str,
                           "idle": _enum(None, "active", "quiet"), "turn_traced": _bool},
    "motion.chooser": {"pack": _opt_str, "seeds": _opt(_table(_int)),
                       "kept": _opt(lambda v: _dict(v) and _str(v.get("clip")) and _int(v.get("until_ms")))},
    "motion.intent": {"intent": _str, "state": _opt_str, "display_session": _opt_str},
    "motion.input": {"item": lambda v: _dict(v) and _str(v.get("kind"))},
    "motion.prefs": {"action_switches": _table(_bool), "motion_overrides": _table(_dict)},
    "motion.return": {"row": _opt_str, "away_s": finite_number, "ended": _int, "why": _opt_str},
    # why: why no look of her own side was asked for
    "motion.panel": {"panel": _str, "open": _bool, "side": _enum("left", "right"), "facing_yaw": _opt_number,
                     "look": _opt_str, "why": _opt_str},
    "user.typing": {},
    "motion.returned": {"row": _opt_str, "played": _strs, "why": _opt_str},
    "window.decided": {"why": _str, "peek": lambda v: finite_number(v) and -1 <= v <= 1, "push": _enum(-1, 0, 1),
                       "covered": _opt_int, "mask": _each(_int)},
    "behavior.switches": {"switches": _table(_bool)},
    "behavior.capabilities": {"character": _opt_str, "capabilities": _table(_opt_str)},
    "behavior.cancel_all": {"reason": _str},
    "interaction.preset": {"preset": _str},
    "proactive.feedback": {"line_id": _str, "value": _enum("useful", "dont_disturb", "dismissed", "less")},
    "dispatch.proposed": {"request_id": _str},
    "dispatch.decided": {"request_id": _str, "decision": _str},
    "dispatch.failed": {"request_id": _str, "error": _str},
    "dispatch.finished": {"request_id": _str},
    "approval.opened": {"request_id": _str, "tool": _opt_str},
    "approval.decided": {"request_id": _str, "tool": _opt_str, "decision": _str, "by": _enum("card", "native", "drop_scope")},
    "approval.retired": {"request_id": _str, "tool": _opt_str, "reason": _str},
    "trace.dropped": {"count": _int, "since": valid_wall},
    "desktop.lease_opened": {"run_id": _str, "session_id": _str},
    "tool.verdict": {"tool": _str, "method": _str, "dangerous": _bool, "rule": _opt_str, "reason": _opt_str},
    "desktop.lease_released": {"run_id": _str, "session_id": _str, "reason": _str},
    "desktop.task_member": {"member": _str, "count": _int, "code": _str},
    "motion.published": {"motion_id": _str, "behavior_id": _str, "total_ms": _int},
    "motion.fallback": {"reason": _str},
    "motion.matched": {"action_id": _str, "group": _str, "length_s": _positive, "seconds": _positive, "prompt": _opt_text},
    # event: the card table game event the look answers
    "face.expression": {"tag": _str, "hold_s": _positive, "fade_s": _positive, "event": _str},
    "gaze.target": {"kind": _enum("user", "own_hand", "room_point"), "duration_s": _positive, "event": _str,
                    "point": _opt(lambda v: _list(v) and len(v) == 3 and all(map(finite_number, v)))},
    "table.cards": {"event": _str,
                    "deal": _enum(None),
                    "her": _strs, "user": _int, "deck": _int, "gone": _int},
    "motion.ambient": {},
    "live.step": {"stage": _str, "elapsed_ms": _int},
    "ui.submitted": {},
    "ui.ack": {},
    "ui.first_text": {},
}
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
# kind -> attrs checked only when present
OPTIONAL = {
    "judge.decided": {"failure_reason": _enum(*TRACE_FAILURE_REASONS, "decision_failed")},
    "speech.first_audio": {"relay_wait_ms": _int, "relay_prepare_ms": _int, "provider_first_audio_ms": _int},
    "model.finished": {"cached_tokens": _int, "reasoning_tokens": _int,
                       "cost_usd": lambda v: finite_number(v) and v >= 0},
}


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
    for key, ok in KINDS[e["kind"]].items():
        if key not in e["attrs"]:
            errors.append(f"{e['kind']} needs attrs.{key}")
        elif not ok(e["attrs"][key]):
            errors.append(f"bad attrs.{key}: {e['attrs'][key]!r}")
    for key, ok in OPTIONAL.get(e["kind"], {}).items():
        if key in e["attrs"] and not ok(e["attrs"][key]):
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
