"""C1 message checks: behavior, behavior_cancel, clause_intent, text_line,
motion, session_reaction, expression, gaze, cards and the execution receipt (`check_message`)."""
import math
import re

TYPES = ("idle", "observe", "short_walk", "sit", "hold_window_edge", "climb_window_top", "attend_session",
         "accompany", "listen", "think", "face", "perform", "dispatch_unit")
# companion: a dispatch_unit's floating unit, not her body
CHANNELS = ("voice", "mouth", "eyes", "head", "left_hand", "right_hand", "full_body", "contact", "companion")
EXITS = ("focus_change", "session_state", "speech_start", "speech_end", "user_typing", "target_gone", "user_drag",
         "request_end")
TRIGGERS = ("tick", "session", "user", "speech", "receipt", "agent", "decision")
CANCEL_REASONS = ("replaced", "switch_off", "fullscreen", "covered", "turn_cancelled", "expired", "exit",
                  "character_switch")
# exit condition agentd judges (behavior_cancel / exit) -> the renderer's receipt after it
EXIT_RECEIPTS = {"speech_start": "cancelled", "speech_end": "completed", "session_state": "completed",
                 "focus_change": "completed", "user_typing": "cancelled", "request_end": "completed"}
PHASES = ("prepared", "rejected", "running", "completed", "blocked", "cancelled", "expired")
ENDED = ("rejected", "completed", "blocked", "cancelled", "expired")  # phases after which a behavior no longer runs
PHASE_REASONS = {"rejected": ("stale", "busy", "unsupported", "switch_off", "target_gone"),
                 "blocked": ("target_gone", "no_room", "path_blocked", "no_unit", "other_screen", "occluded")}
SWITCHES = ("stay_in_place", "sit_window_top", "hold_window_edge")  # PUT /behavior/switches
# PUT /behavior/switches may add these; absent is false
OPTIONAL_SWITCHES = ("bust_framing", "hold_free_walks", "reduce_motion", "window_push")
TYPING_MAX = 0.3  # intensity cap while the user types
# type -> target kinds it accepts; None in the tuple means no target
TARGETS = {"idle": (None,), "observe": ("window", "point", None), "short_walk": ("window", "point", "edge", "step"),
           "sit": ("window", "object", None), "hold_window_edge": ("window",), "climb_window_top": ("window",),
           "attend_session": ("session",), "accompany": (None,), "listen": ("user", None), "think": (None,), "face": (None,),
           "perform": (None,), "dispatch_unit": ("point", "rect")}
MOVING = ("short_walk", "climb_window_top")  # never sent while the user types
VARIANTS = ("still", "read", "tea", "ground", "rest")  # sit only; null or absent is the plain sit
TEXT_HOLD_MAX = 3000  # ms: the longest hold_ms of an ended text_line
MOTION_ID = re.compile(r"gm-[0-9a-f]{16}")
MOTION_PACKAGE = re.compile(r"[A-Za-z0-9._-]+@[A-Za-z0-9._-]+")  # a motion's target character: <id>@<version>
MOTION_PACKAGE_MAX = 64  # bytes
MOTION_LENGTH = (0.2, 10)  # s: length_s of a perform's motion or action
ACTION_ID_MAX = 64  # bytes: the id of a perform's game action
REQUEST_ID = re.compile(r"mr-[0-9a-f]{16}")
MOTION_REASONS = ("timeout", "no_service", "busy", "failed", "game_backend")  # a failed motion event
BEHAVIOR_ID_MAX = 64  # bytes: the behavior_id of a motion request
EDGE_SIDES = ("nearest", "left", "right")  # a short_walk's edge target
STEP_SIDES = ("left", "right")  # a short_walk's step target
PAYLOADS = ("motion", "action", "clip")  # a perform carries exactly one
PLAY_FIELDS = ("layer", "start", "blend_s", "loop", "ttl_s", "within")  # how a perform plays; only on perform
UNIT_FIELDS = ("act", "hold_s", "returns")  # a dispatch_unit's, with its ttl_s; only on dispatch_unit
UNIT_ACTS = ("point", "press", "hover")
UNIT_HOLD_S = (0.3, 10)
UNIT_TTL_S = (0.5, 30)
LAYER_CHANNELS = {"base": ["full_body"], "overlay": ["head", "left_hand", "right_hand"]}
# behaviors that drive the whole body themselves; a clip perform (`perform` with `clip`) shares channels with every
# other behavior, which only aims her (v2.7)
EXECUTORS = ("short_walk", "sit", "hold_window_edge", "climb_window_top", "perform")


def contends(a, b):
    """Whether two behaviors compete for their channels: a clip perform only with another perform or an EXECUTORS one,
    and never with the behavior it plays within."""
    if "within" in a and a["within"] == b.get("behavior_id") or "within" in b and b["within"] == a.get("behavior_id"):
        return False
    clip = lambda m: m.get("type") == "perform" and "clip" in m
    if clip(a) == clip(b):
        return True
    return (b if clip(a) else a).get("type") in EXECUTORS
STARTS = ("now", "sync", "cycle_end", "after_exit")
BLEND_S = (0, 2)
TTL_S = (0.5, 120)
CLIP_ID_MAX = 64  # bytes: a clip id of the character's motion metadata
CANCEL_MODES = ("abort", "fade_out")
FADE_S = (0.05, 2)
REACTION_TRIGGERS = ("click", "pat", "pinch", "drag_lift", "drop", "attention_left", "attention_right", "point_at",
                     "present", "hover", "click_head", "click_cheek", "click_hand", "click_repeat", "pinch_annoyed")
HOLD_TRIGGERS = ("pat", "present", "drag_lift", "attention_left", "attention_right")  # triggers with an end to hold for
STROKE_TRIGGERS = ("present",)
CHAIN_MAX = 8  # clips a reaction entry's or a chain perform's chain plays after its clip
CHAIN_FIELDS = ("chain", "hold", "hold_s", "release")  # a clip perform's chain; the last three come with chain only
RELEASES = ("cycle_end", "now")  # how a chain perform leaves its hold on request_end
STAGE_LEVELS = ("offstage", "quiet", "normal", "engaged")
CONSUMED_MAX = 64
OCCURRENCE_ID_MAX = 64  # bytes
MOTION_STATE_PHASES = ("started", "cycle_end", "ended", "expired", "rejected")
ORIGINS = ("agent", "local", "user")
USER_PHASES = ("started", "ended", "expired", "rejected")  # a user play or pose scene sends no cycle_end
MOTION_STATE_KEYS = {"behavior_id", "origin", "phase", "resting", "busy"}  # C3 motion_state without its clip
# C3 body_state and body_action (POST /behavior/body_state, /behavior/body_action)
BODY_HOLDERS = ("agent", "local", "user", "drag", "pose", "give_way", "seat", "window_seat", "edge", "walk", "turn")
BODY_BLOCKS = ("local_holds", "body_locked:pose", "body_locked:give_way", "user_plays", "framing_fixed", "framing_locked",
               "dragging")
BODY_ACTION_KINDS = ("seat", "window_seat", "climb", "edge_hold", "walk", "walk_back", "give_way", "give_way_stand", "peek",
                     "turn", "auto_facing")
BODY_ACTION_PHASES = ("started", "ended", "refused")
# a receipt's detail: a BODY_BLOCKS key for rejected busy, one of these for blocked no_room
NO_ROOM_DETAILS = ("out_of_reach", "edge_closed", "not_fullscreen", "hold_phase", "tip_refused", "no_headroom",
                   "title_buttons", "seat_phase", "no_side_room")
# `expression`: a semantic tag her package maps to one of its poses, shown hold_s between two fades of fade_s
EXPRESSION_TAGS = ("happy", "laugh", "sad", "surprised", "think", "puzzled", "confident", "smug", "relaxed")
EXPRESSION_HOLD_S = (0.2, 10)
EXPRESSION_FADE_S = (0.05, 2)  # absent: 0.2
# `gaze`: where she looks for duration_s, at the behavior source's rank; a room_point is [x, y, z] metres from her root
# along her right, up and forward
GAZE_KINDS = ("user", "own_hand", "room_point")
GAZE_DURATION_S = (0.2, 30)
GAZE_POINT_MAX = 10  # metres on each axis
# `cards`: the whole card table after a step; nobody deals, so its deal is always null. A face is its suit initial and
# rank; a back card stands for a card whose face is not shown (the decks' cards, the user's drawn cards: the user's own
# card faces are not on the table), its place telling whose it is; enh, when present, is the card's enhancement, which
# shows on its back too
CARD_ID = re.compile(r"[shdc](?:[1-9]|1[0-3])")
BACK_ID = re.compile(r"u(?:[0-9]|[1-5][0-9]|6[0-3])")
CARD_ENH = (None, "colorful", "gold", "rewind", "kingdom")
CARD_FACES = ("up", "down")
CARD_PLACES = ("deck_her", "deck_user", "hand_her", "hand_user", "gone")
BACK_PLACES = ("deck_user", "hand_user")  # places only back cards take; hand_her takes only faces
CARDS_MAX = 64
CARD_ORDER = (0, 63)


def _int(value):
    return isinstance(value, int) and not isinstance(value, bool)


def _str_or_none(value):
    return value is None or isinstance(value, str) and value != ""


def _short_str(value, limit):
    return isinstance(value, str) and value != "" and len(value.encode()) <= limit


def _number_in(value, bounds):
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value) and bounds[0] <= value <= bounds[1]


def _target(message):
    target, kind = message["target"], None
    problems = []
    if target is not None:
        if not isinstance(target, dict):
            return ["target is not an object"]
        kind = target.get("kind")
        if kind == "window":
            if not _int(target.get("window_id")) or target.get("side") not in ("left", "right", None):
                problems.append("window target needs window_id and side left/right/null")
            if message["type"] == "hold_window_edge" and target.get("side") is None:
                problems.append("hold_window_edge needs a side")
        elif kind == "session":
            window_id = target.get("window_id", "missing")
            if not isinstance(target.get("display_session"), str) or not (window_id is None or _int(window_id)):
                problems.append("session target needs display_session and window_id (int or null)")
        elif kind == "point":
            if not all(isinstance(target.get(k), (int, float)) and not isinstance(target.get(k), bool)
                       and math.isfinite(target.get(k)) for k in ("x", "y")) or not _int(target.get("display_id")):
                problems.append("point target needs x, y and display_id")
        elif kind == "rect":
            if not all(isinstance(target.get(k), (int, float)) and not isinstance(target.get(k), bool)
                       and math.isfinite(target.get(k)) for k in ("x", "y", "w", "h")) \
                    or not _int(target.get("display_id")) or target["w"] <= 0 or target["h"] <= 0:
                problems.append("rect target needs x, y, w and h above 0, and display_id")
        elif kind == "object":
            if not _str_or_none(target.get("object_id", 0)):
                problems.append("object target needs object_id (string, or null: the host picks)")
        elif kind == "edge":
            if target.get("side") not in EDGE_SIDES:
                problems.append(f"edge target needs side, one of {EDGE_SIDES}")
        elif kind == "step":
            strides = target.get("strides")
            if target.get("side") not in STEP_SIDES or not _number_in(strides, (0, math.inf)) or strides == 0 \
                    or not isinstance(target.get("returns"), bool):
                problems.append(f"step target needs side, one of {STEP_SIDES}, strides above 0 and returns true or false")
        elif kind != "user":
            problems.append(f"unknown target kind {kind!r}")
    if kind not in TARGETS.get(message["type"], ()):
        problems.append(f"{message['type']} does not take target {kind!r}")
    return problems


def _motion(motion):
    """Problems with a perform's motion object."""
    if not isinstance(motion, dict):
        return ["perform needs a motion object"]
    problems = []
    if not isinstance(motion.get("id"), str) or not MOTION_ID.fullmatch(motion["id"]):
        problems.append("motion.id is gm- and 16 lowercase hex characters")
    if not isinstance(motion.get("package"), str) or not MOTION_PACKAGE.fullmatch(motion["package"]) \
            or len(motion["package"]) > MOTION_PACKAGE_MAX:
        problems.append(f"motion.package is <id>@<version> of [A-Za-z0-9._-], at most {MOTION_PACKAGE_MAX} bytes")
    length = motion.get("length_s")
    if isinstance(length, bool) or not isinstance(length, (int, float)) or not math.isfinite(length) \
            or not MOTION_LENGTH[0] <= length <= MOTION_LENGTH[1]:
        problems.append(f"motion.length_s is a number in {MOTION_LENGTH[0]}-{MOTION_LENGTH[1]}")
    return problems


def _action(action):
    """Problems with a perform's game action object."""
    if not isinstance(action, dict):
        return ["action is an object"]
    problems = []
    if not isinstance(action.get("id"), str) or not action["id"] or len(action["id"].encode()) > ACTION_ID_MAX:
        problems.append(f"action.id is a string of 1-{ACTION_ID_MAX} bytes")
    length = action.get("length_s")
    if isinstance(length, bool) or not isinstance(length, (int, float)) or not math.isfinite(length) \
            or not MOTION_LENGTH[0] <= length <= MOTION_LENGTH[1]:
        problems.append(f"action.length_s is a number in {MOTION_LENGTH[0]}-{MOTION_LENGTH[1]}")
    return problems


def _clip(m):
    """Problems with a perform's clip object: one clip of the character's motion metadata, or that clip and a chain
    after it that the renderer plays as one behavior, with a reaction entry's hold and hold_s."""
    clip = m["clip"]
    if not isinstance(clip, dict) or not _short_str(clip.get("id"), CLIP_ID_MAX):
        return [f"clip is {{id}}, a string of 1-{CLIP_ID_MAX} bytes"]
    if not any(k in clip for k in CHAIN_FIELDS):
        return []
    chain = clip.get("chain")
    if not isinstance(chain, list) or not 1 <= len(chain) <= CHAIN_MAX or not all(_short_str(x, CLIP_ID_MAX)
                                                                                  for x in chain):
        return [f"clip.chain is a list of 1-{CHAIN_MAX} clip ids; hold, hold_s and release come with it only"]
    problems, clips = [], [clip["id"]] + chain
    if "hold" in clip and clip["hold"] not in clips:
        problems.append("clip.hold is its id or one of its chain")
    timed = clip.get("hold_s", {})
    if not isinstance(timed, dict) or not all(k in clips and k != clip.get("hold") and _number_in(v, (0, math.inf))
                                              and math.isfinite(v) and v > 0 for k, v in timed.items()):
        problems.append("clip.hold_s maps its id and chain but the hold to finite seconds > 0")
    if clip.get("release", "cycle_end") not in RELEASES:
        problems.append(f"clip.release is one of {RELEASES}")
    if m.get("layer", "base") != "base" or "within" in m or "loop" in m or m.get("start", "now") != "now":
        problems.append("a clip chain plays on layer base only, without within or loop, and starts now")
    if "hold" in clip and "request_end" not in (m.get("exit") if isinstance(m.get("exit"), list) else ()):
        problems.append("a clip chain with a hold lists request_end in its exit")
    return problems


def _play(m):
    """Problems with how a perform plays: its layer and that layer's channels, start, blend, loop and ttl."""
    layer = m.get("layer", "base")
    if layer not in LAYER_CHANNELS:
        return [f"layer is one of {tuple(LAYER_CHANNELS)}"]
    problems = []
    if m.get("channels") != LAYER_CHANNELS[layer]:
        problems.append(f"a perform on layer {layer} uses channels {LAYER_CHANNELS[layer]}")
    if m.get("start", "now") not in STARTS:
        problems.append(f"start is one of {STARTS}")
    if "blend_s" in m and not _number_in(m["blend_s"], BLEND_S):
        problems.append(f"blend_s is a number in {BLEND_S[0]}-{BLEND_S[1]}")
    if "loop" in m and (not isinstance(m["loop"], bool) or layer != "base"):
        problems.append("loop is true or false, and only on a base perform")
    if "ttl_s" in m and not _number_in(m["ttl_s"], TTL_S):
        problems.append(f"ttl_s is a number in {TTL_S[0]}-{TTL_S[1]}")
    if "within" in m and (not _short_str(m["within"], BEHAVIOR_ID_MAX) or layer != "base" or "clip" not in m):
        problems.append(f"within is a behavior_id of 1-{BEHAVIOR_ID_MAX} bytes, and only on a base clip perform")
    return problems


def _motion_event(m):
    """Problems with an `event: motion`, the answer to a host's motion request."""
    problems = []
    if not isinstance(m.get("request_id"), str) or not REQUEST_ID.fullmatch(m["request_id"]):
        problems.append("request_id is mr- and 16 lowercase hex characters")
    behavior_id = m.get("behavior_id")
    if not isinstance(behavior_id, str) or not behavior_id or len(behavior_id.encode()) > BEHAVIOR_ID_MAX:
        problems.append(f"behavior_id is a string of 1-{BEHAVIOR_ID_MAX} bytes")
    if m.get("ok") is True:
        problems += _motion(m.get("motion"))
        if "reason" in m:
            problems.append("reason comes with ok false only")
    elif m.get("ok") is False:
        if m.get("reason") not in MOTION_REASONS:
            problems.append(f"a failed motion's reason is one of {MOTION_REASONS}")
        if "motion" in m:
            problems.append("a failed motion has no motion object")
    else:
        problems.append("ok is true or false")
    return problems


def _unit(m):
    """Problems with a dispatch_unit's act, hold_s, returns and ttl_s, and its channel."""
    problems = []
    if m.get("act") not in UNIT_ACTS:
        problems.append(f"act is one of {UNIT_ACTS}")
    if not _number_in(m.get("hold_s"), UNIT_HOLD_S):
        problems.append(f"hold_s is a number in {UNIT_HOLD_S[0]}-{UNIT_HOLD_S[1]}")
    if not isinstance(m.get("returns"), bool):
        problems.append("returns is true or false")
    if not _number_in(m.get("ttl_s"), UNIT_TTL_S):
        problems.append(f"a dispatch_unit's ttl_s is a number in {UNIT_TTL_S[0]}-{UNIT_TTL_S[1]}")
    if m.get("channels") != ["companion"]:
        problems.append("a dispatch_unit uses channels ['companion']")
    return problems


def _behavior(m):
    problems = []
    if m.get("type") not in TYPES:
        return [f"unknown type {m.get('type')!r}"]
    if m['type'] == 'face':
        yaw = m.get('facing_yaw')
        if isinstance(yaw,bool) or not isinstance(yaw,(int,float)) or not math.isfinite(yaw) or not -180 <= yaw <= 180:
            problems.append('face needs finite facing_yaw in -180...180')
        if m.get('channels') != ['full_body']:
            problems.append('face uses full_body only')
    elif m.get('facing_yaw') is not None:
        problems.append('facing_yaw is only valid on face')
    if m["type"] == "perform":
        payloads = [k for k in PAYLOADS if k in m]
        if len(payloads) > 1:
            problems.append(f"perform carries exactly one of {PAYLOADS}")
        elif payloads == ["action"]:
            problems += _action(m["action"])
        elif payloads == ["clip"]:
            problems += _clip(m)
        else:
            problems += _motion(m.get("motion"))
        problems += _play(m)
    elif any(k in m for k in PAYLOADS + PLAY_FIELDS if not (k == "ttl_s" and m["type"] == "dispatch_unit")):
        problems.append(f"{PAYLOADS + PLAY_FIELDS} are only valid on perform, but a dispatch_unit's ttl_s")
    if m["type"] == "dispatch_unit":
        problems += _unit(m)
    elif any(k in m for k in UNIT_FIELDS):
        problems.append(f"{UNIT_FIELDS} are only valid on dispatch_unit")
    if not isinstance(m.get("behavior_id"), str) or not m["behavior_id"]:
        problems.append("behavior_id")
    problems += _target(m)
    if m.get("variant") is not None and (m["type"] != "sit" or m["variant"] not in VARIANTS):
        problems.append(f"variant is one of {VARIANTS} or null, and only on sit")
    trigger = m.get("trigger")
    if not isinstance(trigger, dict) or trigger.get("source") not in TRIGGERS or not _str_or_none(trigger.get("event")):
        problems.append("trigger needs a known source and an event string or null")
    if not _str_or_none(m.get("display_session")) or not _str_or_none(m.get("turn_id")):
        problems.append("display_session and turn_id are strings or null")
    if m["type"] == "attend_session" and m.get("display_session") != (m.get("target") or {}).get("display_session"):
        problems.append("attend_session names its session in display_session and target")
    if not _int(m.get("priority")) or not 0 <= m["priority"] <= 3:
        problems.append("priority is 0-3")
    if not _int(m.get("expires_at_ms")):
        problems.append("expires_at_ms")
    intensity = m.get("intensity")
    if not isinstance(intensity, (int, float)) or isinstance(intensity, bool) or not 0.0 <= intensity <= 1.0:
        problems.append("intensity is 0.0-1.0")
    channels = m.get("channels")
    if not isinstance(channels, list) or not channels or any(c not in CHANNELS for c in channels) \
            or len(set(channels)) != len(channels):
        problems.append("channels: a non-empty list of known channels, each once")
    elif m["type"] != "dispatch_unit" and "companion" in channels:
        problems.append("the companion channel is a dispatch_unit's only")
    exits = m.get("exit")
    if not isinstance(exits, list) or any(e not in EXITS for e in exits):
        problems.append("exit: a list of known exit conditions")
    elif "request_end" in exits and m["type"] != "perform":
        problems.append("request_end is in the exit of a perform only")
    if not _str_or_none(m.get("replaces")) or not isinstance(m.get("trace_id"), str):
        problems.append("replaces is a behavior_id or null; trace_id is a string")
    if (m.get("trigger") or {}).get("event") == "typing" and isinstance(intensity, (int, float)) \
            and not isinstance(intensity, bool) and math.isfinite(intensity) \
            and (intensity > TYPING_MAX or m["type"] in MOVING):
        problems.append("while the user types: intensity <= 0.3 and no walking or climbing")
    return problems


def _cancel(m):
    if not isinstance(m.get("behavior_id"), str) or m.get("reason") not in CANCEL_REASONS:
        return ["behavior_cancel needs behavior_id and a known reason"]
    if m["reason"] == "exit" and m.get("condition") not in EXIT_RECEIPTS:
        return [f"an exit cancel names a condition agentd judges: one of {tuple(EXIT_RECEIPTS)}"]
    if m["reason"] != "exit" and "condition" in m:
        return ["condition comes with reason exit only"]
    if m.get("mode", "abort") not in CANCEL_MODES:
        return [f"mode is one of {CANCEL_MODES}"]
    if "fade_s" in m and (m.get("mode") != "fade_out" or not _number_in(m["fade_s"], FADE_S)):
        return [f"fade_s is a number in {FADE_S[0]}-{FADE_S[1]} and comes with mode fade_out only"]
    return []


def _clause_intent(m):
    from brain.markers import EMOTIONS, INTENTS
    problems = []
    if not isinstance(m.get("intent"), str) or m["intent"] not in INTENTS:
        problems.append(f"unknown intent {m.get('intent')!r}")
    if "emotion" not in m or m["emotion"] is not None and (not isinstance(m["emotion"], str) or m["emotion"] not in EMOTIONS):
        problems.append(f"emotion is null or one of {sorted(EMOTIONS)}")
    if not isinstance(m.get("line_id"), str) or not isinstance(m.get("trace_id"), str):
        problems.append("line_id and trace_id")
    utterance, clause, revision = m.get("utterance_id"), m.get("clause_id"), m.get("spoken_text_revision", "missing")
    voiced = (utterance is not None, clause is not None, revision is not None)
    if not (_str_or_none(utterance) and _str_or_none(clause)) or len(set(voiced)) != 1 \
            or revision is not None and not (_int(revision) and revision >= 1):
        problems.append("utterance_id, clause_id and spoken_text_revision (int >= 1) are all set (voiced) "
                        "or all null (text only)")
    return problems


def _text_line(m):
    problems = []
    if not isinstance(m.get("line_id"), str) or not m["line_id"] or not isinstance(m.get("trace_id"), str):
        problems.append("line_id and trace_id")
    state, hold = m.get("state"), m.get("hold_ms", "missing")
    if state not in ("started", "ended"):
        problems.append("state is started or ended")
    elif state == "started" and hold != "missing":
        problems.append("hold_ms comes with ended only")
    elif state == "ended" and not (_int(hold) and 0 <= hold <= TEXT_HOLD_MAX):
        problems.append(f"an ended text_line holds 0-{TEXT_HOLD_MAX} ms")
    return problems


def _session_reaction(m):
    if not isinstance(m.get("display_session"), str) or m.get("state") not in ("done", "error"):
        return ["session_reaction needs display_session and state done or error"]
    if "occurrence_id" in m and not _short_str(m["occurrence_id"], OCCURRENCE_ID_MAX):
        return [f"occurrence_id is a string of 1-{OCCURRENCE_ID_MAX} bytes"]
    return []


def _expression(m):
    problems = []
    if m.get("tag") not in EXPRESSION_TAGS:
        problems.append(f"tag is one of {EXPRESSION_TAGS}")
    if not _number_in(m.get("hold_s"), EXPRESSION_HOLD_S):
        problems.append(f"hold_s is a number in {EXPRESSION_HOLD_S[0]}-{EXPRESSION_HOLD_S[1]}")
    if "fade_s" in m and not _number_in(m["fade_s"], EXPRESSION_FADE_S):
        problems.append(f"fade_s is a number in {EXPRESSION_FADE_S[0]}-{EXPRESSION_FADE_S[1]}")
    if not isinstance(m.get("trace_id"), str):
        problems.append("trace_id is a string")
    return problems


def _gaze(m):
    problems, target = [], m.get("target")
    if not isinstance(target, dict) or target.get("kind") not in GAZE_KINDS:
        problems.append(f"target is {{kind}}, kind one of {GAZE_KINDS}")
    elif target["kind"] == "room_point":
        point = target.get("point")
        if not isinstance(point, list) or len(point) != 3 \
                or not all(_number_in(v, (-GAZE_POINT_MAX, GAZE_POINT_MAX)) for v in point):
            problems.append(f"a room_point target has point [x, y, z], each within {GAZE_POINT_MAX} m")
    elif "point" in target:
        problems.append("point comes with a room_point target only")
    if not _number_in(m.get("duration_s"), GAZE_DURATION_S):
        problems.append(f"duration_s is a number in {GAZE_DURATION_S[0]}-{GAZE_DURATION_S[1]}")
    if not isinstance(m.get("trace_id"), str):
        problems.append("trace_id is a string")
    return problems


def _cards(m):
    cards, deal = m.get("cards"), m.get("deal", "missing")
    if not isinstance(cards, list) or len(cards) > CARDS_MAX or not all(isinstance(c, dict) for c in cards):
        return [f"cards is a list of at most {CARDS_MAX} card objects"]
    problems, listed = [], set()
    for n, card in enumerate(cards):
        ident = card.get("id")
        back = isinstance(ident, str) and BACK_ID.fullmatch(ident) is not None
        if set(card) - {"enh"} != {"id", "face", "place", "order"} \
                or not (back or isinstance(ident, str) and CARD_ID.fullmatch(ident)) \
                or card["face"] not in CARD_FACES or card["place"] not in CARD_PLACES \
                or not (_int(card["order"]) and CARD_ORDER[0] <= card["order"] <= CARD_ORDER[1]) \
                or card.get("enh") not in CARD_ENH:
            problems.append(f"cards[{n}] is {{id, face, place, order, enh?}}: id a face (s, h, d or c and a rank 1-13) or a"
                            f" back card u0-u63, face one of {CARD_FACES}, place one of {CARD_PLACES}, order an int"
                            f" in {CARD_ORDER[0]}-{CARD_ORDER[1]}, enh one of {CARD_ENH}")
            continue
        if card["place"] in BACK_PLACES and not back or card["place"] == "hand_her" and back:
            problems.append(f"cards[{n}]: only faces go to hand_her, only back cards to {' and '.join(BACK_PLACES)}")
        if ident in listed:
            problems.append(f"cards[{n}]: {ident} is listed twice")
        listed.add(ident)
    if deal is not None:
        problems.append("deal is null: nobody deals")
    busted = m.get("busted")
    if not isinstance(busted, dict) or set(busted) != {"her", "user"} or not all(isinstance(v, bool) for v in busted.values()):
        problems.append("busted is {her, user}, each a bool: the seat has busted this round")
    if not isinstance(m.get("trace_id"), str):
        problems.append("trace_id is a string")
    return problems


def _receipt(m):
    problems = []
    phase = m.get("phase")
    if not isinstance(m.get("behavior_id"), str) or phase not in PHASES:
        return ["receipt needs behavior_id and a known phase"]
    if phase in PHASE_REASONS and m.get("reason") not in PHASE_REASONS[phase]:
        problems.append(f"{phase} reason must be one of {PHASE_REASONS[phase]}")
    if phase not in PHASE_REASONS and not _str_or_none(m.get("reason")):
        problems.append("reason is a string or null")
    if "detail" in m and not (isinstance(m["detail"], str) and m["detail"]):
        problems.append("detail is a non-empty string when present")
    for reason in ("connection_lost", "user_play"):
        if m.get("reason") == reason and phase != "cancelled":
            problems.append(f"{reason} is a reason of cancelled only")
    if not _int(m.get("at_ms")) or not _int(m.get("turn_generation")):
        problems.append("at_ms and turn_generation")
    return problems


def _reactions(reactions):
    """Problems with a snapshot's reaction table: trigger -> the clips the renderer picks from by weight."""
    if not isinstance(reactions, dict) or not set(reactions) <= set(REACTION_TRIGGERS):
        return [f"reactions maps triggers among {REACTION_TRIGGERS} to their clips"]
    problems = []
    for trigger, choices in reactions.items():
        if not isinstance(choices, list) or not choices \
                or not all(isinstance(c, dict) and _short_str(c.get("clip"), CLIP_ID_MAX) and c.get("layer") in LAYER_CHANNELS
                           and _number_in(c.get("weight"), (0, math.inf)) and c["weight"] > 0 for c in choices):
            problems.append(f"reactions.{trigger}: a non-empty list of {{clip, weight > 0, layer}}")
        else:
            problems += [p for c in choices for p in _entry(trigger, c)]
    return problems


def _entry(trigger, c):
    """Problems with a reaction entry's chain, held loop, timed loops and stroke times (v2.8). Whether a clip loops is
    in the character's pack, which the checker does not read."""
    problems, chain = [], c.get("chain", [])
    if not isinstance(chain, list) or "chain" in c and not 1 <= len(chain) <= CHAIN_MAX \
            or not all(_short_str(x, CLIP_ID_MAX) for x in chain):
        problems.append(f"reactions.{trigger}: chain is a list of 1-{CHAIN_MAX} clip ids")
        chain = []
    clips = [c["clip"]] + chain
    if "hold" in c and (trigger not in HOLD_TRIGGERS or c["hold"] not in clips):
        problems.append(f"reactions.{trigger}: hold is its clip or one of its chain, and only on {HOLD_TRIGGERS}")
    timed = c.get("hold_s", {})
    if "hold_s" in c and (not isinstance(timed, dict) or not all(
            k in clips and k != c.get("hold") and _number_in(v, (0, math.inf)) and math.isfinite(v) and v > 0
            for k, v in timed.items())):
        problems.append(f"reactions.{trigger}: hold_s maps its clip and chain but the hold to finite seconds > 0")
    stroke = c.get("stroke_s", {})
    if "stroke_s" in c and (trigger not in STROKE_TRIGGERS or not isinstance(stroke, dict)
                            or not all(k in clips and _number_in(v, (0, math.inf)) for k, v in stroke.items())):
        problems.append(f"reactions.{trigger}: stroke_s maps its clip and chain to seconds >= 0, only on "
                        f"{STROKE_TRIGGERS}")
    return problems


def _snapshot(m):
    behaviors = m.get("behaviors")
    if "behavior" in m or not isinstance(behaviors, list) or not all(isinstance(b, dict) for b in behaviors):
        return ["snapshot needs behaviors: every running behavior, [] when none"]
    problems = [f"behaviors[{n}]: {p}" for n, b in enumerate(behaviors)
                for p in check_message({**b, "event": "behavior"})]
    if "reactions" in m:
        problems += _reactions(m["reactions"])
    stage = m.get("stage", {"level": "normal", "revision": 0})
    if not isinstance(stage, dict) or stage.get("level") not in STAGE_LEVELS or not _int(stage.get("revision")) \
            or stage["revision"] < 0:
        problems.append(f"stage is {{level, revision}}: level one of {STAGE_LEVELS}, revision an int >= 0")
    consumed = m.get("consumed", [])
    if not isinstance(consumed, list) or len(consumed) > CONSUMED_MAX \
            or not all(_short_str(o, OCCURRENCE_ID_MAX) for o in consumed):
        problems.append(f"consumed is a list of at most {CONSUMED_MAX} occurrence ids, "
                        f"each a string of 1-{OCCURRENCE_ID_MAX} bytes")
    return problems


def check_switches(body):
    """Problems with a PUT /behavior/switches body: every switch and any optional one, each a boolean, nothing else."""
    if not isinstance(body, dict) or not set(SWITCHES) <= set(body) <= set(SWITCHES + OPTIONAL_SWITCHES) \
            or any(not isinstance(v, bool) for v in body.values()):
        return [f"switches are exactly {SWITCHES}, optionally {OPTIONAL_SWITCHES}, each true or false"]
    return []


CHECKS = {"snapshot": _snapshot, "behavior": _behavior, "behavior_cancel": _cancel, "clause_intent": _clause_intent,
          "text_line": _text_line, "motion": _motion_event, "session_reaction": _session_reaction, "receipt": _receipt,
          "expression": _expression, "gaze": _gaze, "cards": _cards}


def check_message(message):
    """Problems with one message, [] when it is a valid C1 message."""
    check = CHECKS.get(message.get("event")) if isinstance(message, dict) else None
    if check is None:
        return [f"unknown event {message.get('event') if isinstance(message, dict) else message!r}"]
    problems = check(message)
    if message["event"] != "receipt":
        if not _int(message.get("seq")):
            problems.append("seq")
        if message["event"] != "motion" and not _int(message.get("turn_generation")):
            problems.append("turn_generation")
    return problems
