"""C1's constants (protocol/C1-agent-events) and which of its behaviors compete for her body."""

ENDED = ("rejected", "completed", "blocked", "cancelled", "expired")  # phases after which a behavior no longer runs
PHASE_REASONS = {"rejected": ("stale", "busy", "unsupported", "switch_off", "target_gone"),
                 "blocked": ("target_gone", "no_room", "path_blocked", "no_unit", "other_screen", "occluded")}
TYPING_MAX = 0.3  # intensity cap while the user types
MOVING = ("short_walk", "climb_window_top")  # never sent while the user types
MOTION_LENGTH = (0.2, 10)  # s: length_s of a perform's motion or action
PAYLOADS = ("motion", "action", "clip")  # a perform carries exactly one
PLAY_FIELDS = ("layer", "start", "blend_s", "loop", "ttl_s", "within")  # how a perform plays; only on perform
UNIT_FIELDS = ("act", "hold_s", "returns")  # a dispatch_unit's, with its ttl_s; only on dispatch_unit
LAYER_CHANNELS = {"base": ["full_body"], "overlay": ["head", "left_hand", "right_hand"]}
EXECUTORS = ("short_walk", "sit", "hold_window_edge", "climb_window_top", "perform")  # drive the whole body themselves
BLEND_S = (0, 2)
FADE_S = (0.05, 2)
HOLD_TRIGGERS = ("pat", "present", "drag_lift", "attention_left", "attention_right")  # triggers with an end to hold for
STROKE_TRIGGERS = ("present",)
CHAIN_MAX = 8  # clips a reaction entry's or a chain perform's chain plays after its clip
CONSUMED_MAX = 64
MOTION_STATE_PHASES = ("started", "cycle_end", "ended", "expired", "rejected")
USER_PHASES = ("started", "ended", "expired", "rejected")  # a user play or pose scene sends no cycle_end
# A receipt's detail: a BODY_BLOCKS key for rejected busy, a NO_ROOM_DETAILS one for blocked no_room.
BODY_BLOCKS = ("local_holds", "body_locked:pose", "body_locked:give_way", "user_plays", "framing_fixed", "framing_locked",
               "dragging")
NO_ROOM_DETAILS = ("out_of_reach", "edge_closed", "not_fullscreen", "hold_phase", "tip_refused", "no_headroom",
                   "title_buttons", "seat_phase", "no_side_room")


def contends(a, b):
    """Whether two behaviors compete for their channels: a clip perform only with another perform or an EXECUTORS one,
    and never with the behavior it plays within."""
    if "within" in a and a["within"] == b.get("behavior_id") or "within" in b and b["within"] == a.get("behavior_id"):
        return False
    clip = lambda m: m.get("type") == "perform" and "clip" in m
    if clip(a) == clip(b):
        return True
    return (b if clip(a) else a).get("type") in EXECUTORS
