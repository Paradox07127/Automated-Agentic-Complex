ENDED = ("rejected", "completed", "blocked", "cancelled", "expired")
PHASE_REASONS = {"rejected": ("stale", "busy", "unsupported", "switch_off", "target_gone"),
                 "blocked": ("target_gone", "no_room", "path_blocked", "no_unit", "other_screen", "occluded")}
TYPING_MAX = 0.3
MOVING = ("short_walk", "climb_window_top")
MOTION_LENGTH = (0.2, 10)  # s: length_s of a perform's action; a motion taken from a video lasts up to 30
PAYLOADS = ("motion", "action", "clip")
PLAY_FIELDS = ("layer", "start", "blend_s", "loop", "ttl_s", "within")
UNIT_FIELDS = ("act", "hold_s", "returns")
LAYER_CHANNELS = {"base": ["full_body"], "overlay": ["head", "left_hand", "right_hand"]}
EXECUTORS = ("short_walk", "sit", "hold_window_edge", "climb_window_top", "perform")
BLEND_S = (0, 2)
FADE_S = (0.05, 2)
HOLD_TRIGGERS = ("pat", "present", "drag_lift", "attention_left", "attention_right")
STROKE_TRIGGERS = ("present",)
CHAIN_MAX = 8
CONSUMED_MAX = 64
MOTION_STATE_PHASES = ("started", "cycle_end", "ended", "expired", "rejected")
USER_PHASES = ("started", "ended", "expired", "rejected")
BODY_BLOCKS = ("local_holds", "body_locked:pose", "body_locked:give_way", "user_plays", "framing_fixed", "framing_locked",
               "dragging")
NO_ROOM_DETAILS = ("out_of_reach", "edge_closed", "not_fullscreen", "hold_phase", "tip_refused", "no_headroom",
                   "title_buttons", "seat_phase", "no_side_room")


def contends(a, b):
    if "within" in a and a["within"] == b.get("behavior_id") or "within" in b and b["within"] == a.get("behavior_id"):
        return False
    clip = lambda m: m.get("type") == "perform" and "clip" in m
    if clip(a) == clip(b):
        return True
    return (b if clip(a) else a).get("type") in EXECUTORS
