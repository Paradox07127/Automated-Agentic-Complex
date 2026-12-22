"""C1's domain constants, and its message check (`check_message`): each event's definition under
protocol/C1-agent-events/messages, then RULES."""
import re

from infra import schema
from infra.c1_messages_generated import C1_MESSAGES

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
TYPING_MAX = 0.3  # intensity cap while the user types
# type -> target kinds it accepts; None in the tuple means no target
TARGETS = {"idle": (None,), "observe": ("window", "point", None), "short_walk": ("window", "point", "edge", "step", "stage"),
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
        problems.append(f"within is a behavior_id of 1-{BEHAVIOR_ID_MAX} bytes, and only on a base clip perform")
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
    if m.get("variant") is not None and kind != "sit":
        problems.append(f"variant is one of {VARIANTS} or null, and only on sit")
    if kind == "attend_session" and m.get("display_session") != (m["target"] or {}).get("display_session"):
        problems.append("attend_session names its session in display_session and target")
    if "request_end" in m["exit"] and kind != "perform":
        problems.append("request_end is in the exit of a perform only")
    if m["trigger"].get("event") == "typing" and (m["intensity"] > TYPING_MAX or kind in MOVING):
        problems.append("while the user types: intensity <= 0.3 and no walking or climbing")
    return problems


def _clause_intent(m):
    from brain.markers import EMOTIONS, INTENTS
    problems = [] if m["intent"] in INTENTS else [f"unknown intent {m['intent']!r}"]
    if m["emotion"] is not None and m["emotion"] not in EMOTIONS:
        problems.append(f"emotion is null or one of {sorted(EMOTIONS)}")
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
RULES = {"snapshot": _snapshot, "behavior": _behavior, "clause_intent": _clause_intent, "receipt": _receipt,
         "cards": _cards}


def check_message(message):
    """Problems with one message, its SSE event name in `event`; [] when it is a valid C1 message."""
    definition = C1_MESSAGES.get(message.get("event")) if isinstance(message, dict) else None
    if definition is None:
        return [f"unknown event {message.get('event') if isinstance(message, dict) else message!r}"]
    data = {k: v for k, v in message.items() if k != "event"}
    problems = [f"{path or '$'}: {what}" for path, what in schema.problems(definition, data)]
    rule = RULES.get(message["event"])
    return problems or (rule(data) if rule else [])
