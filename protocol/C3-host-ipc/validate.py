#!/usr/bin/env python3
"""Validate C3 host IPC NDJSON (renderer <-> Companion).

No arguments: every examples/*.ndjson and examples/pending/*.ndjson must pass as a session, and every line file in
examples/invalid/ and examples/pending/invalid/ must be rejected. With --direction a2c|c2a FILE...: validate recorded sessions.
"""
import argparse
import json
import re
from pathlib import Path
import sys

MAX_LINE = 65536
TIERS = {"interactive": 60, "paused": 0}
MAX_CAPSULES = 64
GPU_LOADS = (None, "background", "settings")
SPEECH_CANCEL_REASONS = {"client_cancel", "playback_failed"}
ERRORS = json.loads((Path(__file__).resolve().parents[1] / "errors" / "errors.json").read_text(encoding="utf-8"))
# What a renderer reports for a character it did not load (character_change_failed.reason, hello.fallback.code).
CHARACTER_CHANGE_FAILED_REASONS = {e["code"] for e in ERRORS["errors"] if e["component"] in ("renderer", "library")}
MAX_DETAIL = ERRORS["detail_max"]
# A failure's detail is bounded by MAX_DETAIL characters, not MAX_STRING.
DETAIL_PATHS = {"character_change_failed.detail", "hello.fallback.detail"}
APPEARANCE_CHANGE_FAILED_REASONS = {"superseded", "switching", "unknown_appearance", "load_failed"}
# unknown_station answers only a room.
ACK_ERRORS = {"invalid", "busy", "unsupported", "failed", "unknown_station"}
PLACEMENT_REASONS = {"start", "drag", "behavior", "set_placement"}
PLAYBACK_STATES = {"started", "buffering", "resumed", "ended", "interrupted", "failed", "degraded"}
BEHAVIOR_PHASES = {"prepared", "rejected", "running", "completed", "blocked", "cancelled", "expired"}
MOTION_STATE_PHASES = {"started", "cycle_end", "ended", "expired", "rejected"}
MOTION_STATE_ORIGINS = {"agent", "local", "user"}
USER_MOTION_PHASES = MOTION_STATE_PHASES - {"cycle_end"}
BODY_HOLDERS = {None, "agent", "local", "user", "drag", "pose", "give_way", "seat", "window_seat", "edge", "walk", "turn"}
BODY_BLOCKS = {"local_holds", "body_locked:pose", "body_locked:give_way", "user_plays", "framing_fixed", "framing_locked",
               "dragging"}
BODY_ACTION_KINDS = {"seat", "window_seat", "climb", "edge_hold", "walk", "walk_back", "give_way", "give_way_stand", "peek",
                     "turn", "auto_facing"}
BODY_ACTION_PHASES = {"started", "ended", "refused"}
UNIT_PHASES = {"arrived", "acted"}
MAX_TRACE_EVENTS = 50
MAX_ACTIONS = 192
ACTION_SECTIONS = {"talk", "react", "idle", "move", "touch", "battle"}
ACTIONS_ERRORS = {"not_ready", "too_large"}
SWITCHES_ERRORS = {"wrong_character", "switching", "not_ready"}
ADJUSTED_REASONS = {"required", "missing", "last_in_section"}
PLAY_PHASES = {"started", "completed", "interrupted", "rejected"}
PLAY_REJECTED = {"missing", "unknown_action", "not_playable", "wrong_character", "releasing", "switching", "busy"}
PLAY_INTERRUPTED = {"character_switch", "superseded", "behavior", "drag", "connection_lost", "stopped"}
PLAY_SPEEDS = (0.5, 1, 2)
MAX_COORD = 100000
MAX_STRING = 256
MAX_ID = 64
ID_FIELDS = ("id", "speech_id", "nudge_id", "behavior_id", "play_id", "track_id", "token")
MAX_SURFACE_WINDOWS = 32
SURFACE_SIDES = ("top", "left", "right")
SURFACE_GONE = {"closed", "generation", "not_listed", "too_many"}
MAX_ABOVE = 8
MAX_PASS_THROUGH = 8
MAX_KEEP_CLEAR = 8
KEEP_CLEAR_KINDS = {"text_input", "caret", "control", "dialog", "banner", "ime", "near_clicks", "video", "game"}
PIPELINE_FIELDS = ("renderer", "bundle_sha256", "character", "appearance", "appearance_fallback", "render", "fps",
                   "suspended", "gpu", "frames", "clip", "error")
PIPELINE_OUTLINES = {"original", "subtle", "contrast"}
PIPELINE_SUSPENDED = {"system_sleep", "screen_sleep", "session_inactive", "switching"}
MAX_DROP_ITEMS = 16
MAX_DROP_TEXT = 16384
DROP_FIELDS = {"file": "path", "url": "url", "text": "text"}
# A POSIX absolute path, or a Win32 one: a drive (X:\), a share (\\host\share, then \ or the end) or \\?\X:\. No host has
# a ?, which leaves out \\?\UNC\, and \\.\ is a device.
ABSOLUTE_PATH = re.compile(r"/|[A-Za-z]:\\|\\\\(?!\.\\)[^\\/?]+\\[^\\/]+(?:\\|\Z)|\\\\\?\\[A-Za-z]:\\")
ATTENTION_SOURCES = {"panel", "focus"}
SIDES = ("left", "right")
MAX_MOTION_REQUEST_LINE = 4096
MOTION_REQUEST_ID = re.compile(r"mr-[0-9a-f]{16}")
MOTION_GEOMETRY = {"turn": ("yaw",), "walk": ("to", "end_yaw"), "window_loop": ("hips",), "sit_enter": ("seat",),
                   "sit_loop": ("seat",), "sit_exit": ("seat",), "lean": ("hand", "grip")}
FACING_MODES = ("auto", "front", "side", "back")
GROUNDING_MODES = ("off", "contact", "cast")
TOUCH_REGIONS = {"head_top", "head", "face", "cheek_l", "cheek_r", "hair", "accessory", "chest", "waist", "arm",
                 "hand_l", "hand_r", "leg", "skirt", "body"}
TOUCH_REGION = re.compile(r"[a-z_]{1,32}")
TOUCH_SETTINGS_FIELDS = ("regions", "pat", "pinch", "greet")
MEDIA_FIELDS = {"bgm", "face", "camera"}
LAYER_ID_RE = re.compile(r"^[a-z][a-z0-9_]{0,31}$")
MAX_LAYERS = 16
LAYERS_CHANGE_FAILED_REASONS = {"superseded", "switching", "unknown_layer", "load_failed"}
APPEARANCE_KINDS = {"original", "imported"}
MAX_APPEARANCE_DESC = 200
MAX_LAYER_NAME = 64
POSE_SLOTS = {"stand", "akimbo", "sit", "floor", "lie"}
CAMERA_TRACKS = ("off", "stage")
CLOSEUP_STATES = ("off", "active", "deferred")
CAMERA_FREE_FIELDS = ("zoom", "sway", "closeup", "live")
CAMERA_FRAMINGS = ("full", "bust")  # camera_bust
# camera_lens; face is reported only. head, size, rise and edge: the bust in its box and the box on her screen.
# cover true lays the box out on her screen's whole frame (over the Dock or taskbar) instead of its visible frame.
CAMERA_LENS_FIELDS = ("distance", "fov", "face", "head", "size", "rise", "edge", "cover")
BUST_EDGES = ("auto", "fade", "cut")
CAMERA_GESTURE_PHASES = ("began", "changed", "ended")
RIGHT_DRAG_PHASES = ("down", "move", "up")
CAPTURE_BACKGROUNDS = ("transparent",)
MAX_CAPTURE_LOOKS = 32
CAPTURE_LOOK_SIDES = range(240, 1025)
DOF_MODES = ("off", "closeup")
MAX_OVERRIDE_CHAINS = 512
MAX_OVERRIDE_POOLS = 64
MAX_POOL_ITEMS = 64
MAX_OVERRIDE_BLEND_IN = 512
MAX_MOTION_KEY = 128
MAX_BLEND_IN_S = 2
OVERRIDE_LIMITS = {"chains": MAX_OVERRIDE_CHAINS, "pools": MAX_OVERRIDE_POOLS, "blend_in": MAX_OVERRIDE_BLEND_IN}
OVERRIDE_REASONS = {"chain": {"unknown_chain", "required"},
                    "pool": {"unknown_pool", "unknown_clip", "excluded_family", "no_return", "stance_mismatch"},
                    "blend_in": {"unknown_clip"}}
MAX_CAPABILITIES = 64
MOD_ID_RE = re.compile(r"^[a-z][a-z0-9_]{0,31}$")
MAX_MOD_VALUE = 255
MAX_MOD_SETTINGS = 64
MOD_ADJUSTED_REASONS = {"defaulted", "unsupported"}
REACTION_TRIGGERS = ("pat", "pinch", "greet")
# A room's station and camera ids, as a display stage id.
STATION_ID_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,47}$")
# A room package's directory as host-common reads it: POSIX (/...), a drive (X:\ or X:/) or a \\ share.
ROOM_DIR_RE = re.compile(r"/|[A-Za-z]:[\\/]|\\\\[^\\]")
ROOM_STAGES = ("band",)
ROOM_RECT_FIELDS = ("head", "hand")


def is_num(x):
    return isinstance(x, (int, float)) and not isinstance(x, bool)


def is_int(x):
    return isinstance(x, int) and not isinstance(x, bool)


def point(p):
    return isinstance(p, list) and len(p) == 2 and all(is_num(c) for c in p)


def is_str(x):
    return isinstance(x, str) and bool(x)


def is_coord(x):
    return is_num(x) and abs(x) <= MAX_COORD


def is_pos_int(x):
    return is_int(x) and x > 0


def check_limits(m):
    """String lengths and NULs anywhere in the message, id fields at most 64 bytes; check_drop bounds drop items itself."""
    errors = []

    def walk(v, path):
        if path in DETAIL_PATHS:
            return
        if isinstance(v, str) and len(v.encode("utf-8")) > MAX_STRING:
            errors.append(f"{path}: string longer than {MAX_STRING} bytes")
        elif isinstance(v, str) and "\0" in v:
            # The renderer keeps text as C strings.
            errors.append(f"{path}: string holds a NUL")
        elif isinstance(v, dict):
            for k, x in v.items():
                walk(x, f"{path}.{k}")
        elif isinstance(v, list):
            for i, x in enumerate(v):
                walk(x, f"{path}[{i}]")
    for k, x in m.items():
        if not (m.get("type") == "drop" and k == "items"):
            walk(x, f"{m.get('type', 'message')}.{k}")
    for k in ID_FIELDS:
        if isinstance(m.get(k), str) and len(m[k].encode("utf-8")) > MAX_ID:
            errors.append(f"{m.get('type')}.{k} longer than {MAX_ID} bytes")
    return errors


def check_req(m, required=False):
    if "req" not in m:
        return [f"{m.get('type')}.req is required"] if required else []
    return [] if is_pos_int(m["req"]) else [f"{m.get('type')}.req must be a positive integer"]


def check_v9_hello(m):
    errors = []
    caps = m.get("capabilities")
    if not (isinstance(caps, list) and len(caps) <= MAX_CAPABILITIES and all(is_str(c) for c in caps) and len(set(caps)) == len(caps)):
        errors.append(f"hello.capabilities must be a list of at most {MAX_CAPABILITIES} distinct non-empty strings")
    if "build" in m:
        b = m["build"]
        if not (isinstance(b, dict) and is_str(b.get("git"))):
            errors.append("hello.build must be an object with a non-empty git")
        elif any(k in b and not is_str(b[k]) for k in ("version", "plugin")):
            errors.append("hello.build.version and plugin must be non-empty strings")
    return errors


def check_appearances(m, prefix):
    """Optional appearance + appearances: both or neither."""
    if "appearance" not in m and "appearances" not in m:
        return []
    if "appearance" not in m or "appearances" not in m:
        return [f"{prefix}.appearance and {prefix}.appearances must appear together"]
    lst = m["appearances"]
    if not (isinstance(lst, list) and lst):
        return [f"{prefix}.appearances must be a non-empty list"]
    if not all(isinstance(a, dict) and is_str(a.get("id")) and is_str(a.get("name")) for a in lst):
        return [f"{prefix}.appearances items need non-empty string id and name"]
    if any("kind" in a and a["kind"] not in APPEARANCE_KINDS for a in lst):
        return [f"{prefix}.appearances kind must be one of {sorted(APPEARANCE_KINDS)}"]
    if any("desc" in a and not (isinstance(a["desc"], str) and len(a["desc"].encode("utf-8")) <= MAX_APPEARANCE_DESC) for a in lst):
        return [f"{prefix}.appearances desc must be a string of at most {MAX_APPEARANCE_DESC} bytes"]
    if not is_str(m["appearance"]):
        return [f"{prefix}.appearance must be a non-empty string"]
    if m["appearance"] not in [a["id"] for a in lst]:
        return [f"{prefix}.appearance must be one of the appearances ids"]
    return []


def check_hidden_list(value, label):
    if not (isinstance(value, list) and len(value) <= MAX_LAYERS):
        return [f"{label} must be a list of at most {MAX_LAYERS} layer ids"]
    if not all(isinstance(x, str) and LAYER_ID_RE.fullmatch(x) for x in value):
        return [f"{label} items must match {LAYER_ID_RE.pattern}"]
    if len(set(value)) != len(value):
        return [f"{label} must not repeat an id"]
    return []


def check_layer_fields(m):
    """Optional layers + hidden_layers: both or neither; hidden_layers is a subset of the layer ids."""
    t = m.get("type")
    if "layers" not in m and "hidden_layers" not in m:
        return []
    if "layers" not in m or "hidden_layers" not in m:
        return [f"{t}.layers and {t}.hidden_layers must appear together"]
    lst = m["layers"]
    if not (isinstance(lst, list) and len(lst) <= MAX_LAYERS):
        return [f"{t}.layers must be a list of at most {MAX_LAYERS}"]
    for i, layer in enumerate(lst):
        if not (isinstance(layer, dict) and isinstance(layer.get("id"), str) and LAYER_ID_RE.fullmatch(layer["id"])):
            return [f"{t}.layers[{i}].id must match {LAYER_ID_RE.pattern}"]
        if not (is_str(layer.get("name")) and len(layer["name"].encode("utf-8")) <= MAX_LAYER_NAME):
            return [f"{t}.layers[{i}].name must be a string of 1-{MAX_LAYER_NAME} bytes"]
        if "appearances" in layer and not (isinstance(layer["appearances"], list) and layer["appearances"]
                                           and all(is_str(a) for a in layer["appearances"])):
            return [f"{t}.layers[{i}].appearances must be a non-empty list of non-empty strings"]
    ids = [layer["id"] for layer in lst]
    if len(set(ids)) != len(ids):
        return [f"{t}.layers ids must be unique"]
    errors = check_hidden_list(m["hidden_layers"], f"{t}.hidden_layers")
    if not errors and not set(m["hidden_layers"]) <= set(ids):
        errors.append(f"{t}.hidden_layers must be ids from {t}.layers")
    return errors


def check_detail(m, label):
    """A failure's optional detail (protocol/errors/README.md)."""
    if "detail" in m and not (is_str(m["detail"]) and len(m["detail"]) <= MAX_DETAIL):
        return [f"{label}.detail must be a string of 1-{MAX_DETAIL} characters"]
    return []


def check_fallback(f):
    """hello.fallback: the character the renderer was launched with and did not load, and why."""
    if not (isinstance(f, dict) and set(f) <= {"requested", "code", "detail"} and is_str(f.get("requested"))
            and len(f["requested"].encode("utf-8")) <= MAX_ID):
        return [f"hello.fallback must be {{requested, code, detail?}}, requested a non-empty id of at most {MAX_ID} bytes"]
    errors = [] if f.get("code") in CHARACTER_CHANGE_FAILED_REASONS else [
        "hello.fallback.code must be a renderer or library code of protocol/errors/errors.json"]
    return errors + check_detail(f, "hello.fallback")


def check_hello(m, direction):
    role = "avatar" if direction == "a2c" else "companion"
    errors = [] if m.get("role") == role else [f"hello.role must be {role!r}"]
    if not (is_int(m.get("pid")) and m["pid"] > 0):
        errors.append("hello.pid must be a positive integer")
    if m.get("protocol") != 1:
        errors.append("hello.protocol must be 1")
    if direction == "a2c" and "character" in m and not (isinstance(m["character"], str) and m["character"]):
        errors.append("hello.character must be a non-empty string")
    if direction == "a2c":
        errors += check_appearances(m, "hello") + check_layer_fields(m)
    if direction == "a2c" and "fallback" in m:
        errors += check_fallback(m["fallback"])
    if direction == "c2a":
        caps = m.get("capabilities") if isinstance(m.get("capabilities"), list) else []
        if "trace_epoch" in m and not is_pos_int(m["trace_epoch"]):
            errors.append("hello.trace_epoch must be a positive integer")
        elif "trace" in caps and "trace_epoch" not in m:
            errors.append("hello.trace_epoch is required when the companion lists trace")
    return errors + check_v9_hello(m)


def check_window_frame(m, _):
    errors = []
    f = m.get("frame")
    if not (isinstance(f, dict) and all(is_num(f.get(k)) for k in ("x", "y", "w", "h"))):
        return ["window_frame.frame needs numeric x, y, w, h"]
    if f["w"] <= 0 or f["h"] <= 0:
        errors.append("window_frame.frame w and h must be > 0")
    if not (is_num(m.get("scale")) and m["scale"] > 0):
        errors.append("window_frame.scale must be > 0")
    if not (is_int(m.get("window_number")) and m["window_number"] > 0):
        errors.append("window_frame.window_number must be a positive integer")
    if "display_id" in m and not is_pos_int(m["display_id"]):
        errors.append("window_frame.display_id must be a positive integer")
    return errors


def check_hit_capsules(m, _):
    errors = []
    if not (is_int(m.get("frame")) and m["frame"] >= 0):
        errors.append("hit_capsules.frame must be an integer >= 0")
    caps = m.get("capsules")
    if not isinstance(caps, list) or len(caps) > MAX_CAPSULES:
        return errors + [f"hit_capsules.capsules must be a list of at most {MAX_CAPSULES}"]
    for i, c in enumerate(caps):
        if not (isinstance(c, dict) and point(c.get("a")) and point(c.get("b"))):
            errors.append(f"capsule {i}: a and b must be [x, y]")
        elif not (is_num(c.get("r")) and 0 < c["r"] <= 10000):
            errors.append(f"capsule {i}: r must be > 0 and <= 10000")
        elif not all(is_coord(v) for v in c["a"] + c["b"]):
            errors.append(f"capsule {i}: coordinates must be within {MAX_COORD}")
    if "space" in m and m["space"] not in ("window", "global"):
        errors.append("hit_capsules.space must be 'window' or 'global'")
    for k in ("pose_revision", "submitted_frame"):
        if k in m and not (is_int(m[k]) and m[k] >= 0):
            errors.append(f"hit_capsules.{k} must be an integer >= 0")
    if "visual" in m:
        r = m["visual"]
        if m.get("space") != "global":
            errors.append("hit_capsules.visual needs space 'global'")
        elif not (isinstance(r, list) and len(r) == 4 and all(is_coord(v) for v in r) and r[2] > 0 and r[3] > 0):
            errors.append(f"hit_capsules.visual must be [x, y, w, h] within {MAX_COORD}, w and h > 0")
    # Her head capsule's centre and radius, in the capsules' own space.
    if "head" in m:
        h = m["head"]
        if not (isinstance(h, list) and len(h) == 3 and all(is_coord(v) for v in h[:2]) and is_num(h[2]) and 0 < h[2] <= 10000):
            errors.append(f"hit_capsules.head must be [x, y, r] within {MAX_COORD}, 0 < r <= 10000")
    # Her locked standing width at her anchor over the capsules' height, in the capsules' own space.
    if "stand" in m:
        r = m["stand"]
        if not (isinstance(r, list) and len(r) == 4 and all(is_coord(v) for v in r) and r[2] > 0 and r[3] > 0):
            errors.append(f"hit_capsules.stand must be [x, y, w, h] within {MAX_COORD}, w and h > 0")
    return errors


def check_speech_cancelled(m, _):
    errors = [] if isinstance(m.get("speech_id"), str) and m["speech_id"] else ["speech_cancelled.speech_id must be a non-empty string"]
    if m.get("reason") not in SPEECH_CANCEL_REASONS:
        errors.append(f"speech_cancelled.reason must be one of {sorted(SPEECH_CANCEL_REASONS)}")
    return errors


def check_drag(m, _):
    if m.get("phase") not in ("begin", "move", "end"):
        return ["drag.phase must be 'begin', 'move' or 'end'"]
    motion = [k for k in ("x", "y", "grab", "vx", "vy") if k in m]
    if not motion:
        return ["drag.move needs x, y, grab, vx, vy"] if m["phase"] == "move" else []
    errors = []
    if not (is_coord(m.get("x")) and is_coord(m.get("y"))):
        errors.append("drag.x and drag.y must be numbers within the coordinate limit")
    g = m.get("grab")
    if not (isinstance(g, dict) and is_coord(g.get("x")) and is_coord(g.get("y"))):
        errors.append("drag.grab needs numeric x and y")
    if not (is_coord(m.get("vx")) and is_coord(m.get("vy"))):
        errors.append("drag.vx and drag.vy must be numbers within the coordinate limit")
    return errors


def check_heartbeat(m, _):
    errors = [] if is_int(m.get("seq")) and m["seq"] >= 0 else ["heartbeat.seq must be an integer >= 0"]
    if not isinstance(m.get("click_through"), bool):
        errors.append("heartbeat.click_through must be a boolean")
    return errors


def check_ack(m, _):
    errors = check_req(m, required=True)
    if not isinstance(m.get("ok"), bool):
        return errors + ["ack.ok must be a boolean"]
    if not m["ok"] and m.get("error") not in ACK_ERRORS:
        errors.append(f"ack.error must be one of {sorted(ACK_ERRORS)} when ok is false")
    if m["ok"] and "error" in m:
        errors.append("ack.error must be absent when ok is true")
    if any(k in m for k in ROOM_RECT_FIELDS):
        if not m["ok"]:
            errors.append("ack.head and ack.hand come only with ok true")
        errors += check_room_rects(m)
    return errors


def check_room_rects(m):
    """A room's regions for the shell's cards overlay, in the host window's points from its top left: `head` her head and
    `hand` the row her laid cards take, both or neither."""
    t = m.get("type")
    if not all(k in m for k in ROOM_RECT_FIELDS):
        return [f"{t}.head and {t}.hand come together"]
    errors = []
    for k in ROOM_RECT_FIELDS:
        r = m[k]
        if not (isinstance(r, dict) and set(r) == {"x", "y", "width", "height"} and all(is_coord(r[f]) for f in r)
                and r["width"] > 0 and r["height"] > 0):
            errors.append(f"{t}.{k} must be {{x, y, width, height}} within the coordinate limit, width and height > 0")
    return errors


def check_room(m, _):
    """room_switch: the Companion opens the room package at `open` (an absolute directory) at `station` on `stage` ("band",
    a transparent band at the screen's bottom), or closes the open one (`close` true). The ack answers it once the whole-frame
    fade around the switch is done: ok (an open's with `head` and `hand`), busy while another open or close runs, unsupported
    from a host that does not list `room_switch` or cannot open a room now, failed when the package does not open,
    unknown_station for a station the package lacks. An open while a room is open closes that one first."""
    errors = check_req(m, required=True)
    if ("open" in m) == ("close" in m):
        return errors + ["room needs exactly one of open and close"]
    if "close" in m:
        if m["close"] is not True or "station" in m or "stage" in m:
            errors.append("room.close must be true, without station or stage")
        return errors
    if not (isinstance(m["open"], str) and ROOM_DIR_RE.match(m["open"])):
        errors.append("room.open must be an absolute directory")
    if not (isinstance(m.get("station"), str) and STATION_ID_RE.fullmatch(m["station"])):
        errors.append(f"room.station must match {STATION_ID_RE.pattern}")
    if m.get("stage") not in ROOM_STAGES:
        errors.append(f"room.stage must be one of {ROOM_STAGES}")
    return errors


def check_room_seat(m, _):
    """room_switch: an open room's `head` and `hand` again, as its open's ack has them, after the camera or the window moved them."""
    return check_room_rects(m)


def check_scale(m):
    return [] if is_num(m.get("scale")) and 0.5 <= m["scale"] <= 2.0 else [f"{m.get('type')}.scale must be within 0.5-2.0"]


def check_placement(m, _):
    errors = [] if is_coord(m.get("x")) and is_coord(m.get("y")) else ["placement needs x and y within the coordinate limit"]
    errors += check_scale(m)
    if not is_pos_int(m.get("display_id")):
        errors.append("placement.display_id must be a positive integer")
    if m.get("reason") not in PLACEMENT_REASONS:
        errors.append(f"placement.reason must be one of {sorted(PLACEMENT_REASONS)}")
    return errors


def check_set_placement(m, _):
    has_x, has_y = "x" in m, "y" in m
    errors = []
    if has_x != has_y:
        errors.append("set_placement.x and y must appear together")
    elif has_x and not (is_coord(m["x"]) and is_coord(m["y"])):
        errors.append("set_placement.x and y must be numbers within the coordinate limit")
    if "scale" in m:
        errors += check_scale(m)
    if "ground" in m and not is_coord(m["ground"]):
        errors.append("set_placement.ground must be a number within the coordinate limit")
    if not has_x and not has_y and "scale" not in m and "ground" not in m:
        errors.append("set_placement needs x and y, scale or ground")
    return errors + check_req(m)


def check_click(m, _):
    errors = []
    if m.get("button") not in ("left", "right"):
        errors.append("click.button must be 'left' or 'right'")
    if m.get("count") not in (1, 2) or not is_int(m.get("count")):
        errors.append("click.count must be 1 or 2")
    elif m.get("button") == "right" and m["count"] != 1:
        errors.append("click.count must be 1 for the right button")
    if not (is_num(m.get("x")) and is_num(m.get("y"))):
        errors.append("click needs numeric x and y")
    if "region" in m:
        r = m["region"]
        if not (isinstance(r, str) and TOUCH_REGION.fullmatch(r) and r in TOUCH_REGIONS):
            errors.append(f"click.region must be one of {sorted(TOUCH_REGIONS)}")
        if m.get("button") != "left" or m.get("count") != 1:
            errors.append("click.region is only for button left, count 1")
    return errors


def check_touch_settings(m, _):
    """All four switches present and boolean."""
    return [f"touch_settings.{k} must be a boolean" for k in TOUCH_SETTINGS_FIELDS if not isinstance(m.get(k), bool)]


def check_stats(m, _):
    errors = []
    if not (is_num(m.get("fps")) and m["fps"] >= 0):
        errors.append("stats.fps must be a number >= 0")
    for k in ("frame_ms_p95", "gpu_ms"):
        if k not in m:
            errors.append(f"stats.{k} is required (number or null)")
        elif m[k] is not None and not (is_num(m[k]) and m[k] > 0):
            errors.append(f"stats.{k} must be a number > 0 or null")
    if m.get("fps") == 0 and m.get("frame_ms_p95") is not None:
        errors.append("stats.frame_ms_p95 must be null when fps is 0")
    if "gpu_load" not in m:
        errors.append("stats.gpu_load is required (null, 'background' or 'settings')")
    elif m["gpu_load"] not in GPU_LOADS:
        errors.append("stats.gpu_load must be null, 'background' or 'settings'")
    elif m.get("fps") == 0 and m["gpu_load"] is not None:
        errors.append("stats.gpu_load must be null when fps is 0")
    return errors


def check_cursor(m, _):
    errors = [] if is_num(m.get("x")) and is_num(m.get("y")) else ["cursor.x and cursor.y must be numbers"]
    for k in ("inside", "hit"):
        if not isinstance(m.get(k), bool):
            errors.append(f"cursor.{k} must be a boolean")
    return errors


def check_fps_tier(m, _):
    tier = m.get("tier")
    if tier not in TIERS:
        return [f"fps_tier.tier must be one of {sorted(TIERS)}"]
    errors = [] if m.get("fps") == TIERS[tier] and is_int(m.get("fps")) else [f"fps_tier.fps for {tier!r} must be {TIERS[tier]}"]
    return errors + check_req(m)


def check_quit(m, _):
    return [] if isinstance(m.get("reason"), str) and m["reason"] else ["quit.reason must be a non-empty string"]


def check_stop_speech(m, _):
    errors = [] if m.get("reason") == "barge_in" else ["stop_speech.reason must be 'barge_in'"]
    if "turn_generation" in m and not (is_int(m["turn_generation"]) and m["turn_generation"] >= 0):
        errors.append("stop_speech.turn_generation must be an integer >= 0")
    return errors


def check_trace(m, _):
    """1-50 T1 events from the avatar; the full T1 check is agentd's traces/trace_format.py."""
    events = m.get("events")
    if not (isinstance(events, list) and 1 <= len(events) <= MAX_TRACE_EVENTS):
        return [f"trace.events must be a list of 1-{MAX_TRACE_EVENTS} events"]
    errors = []
    for i, e in enumerate(events):
        if not isinstance(e, dict):
            errors.append(f"trace.events[{i}] must be an object")
        elif not (e.get("v") == 1 and e.get("producer") == "avatar" and is_pos_int(e.get("producer_epoch"))
                  and is_pos_int(e.get("seq")) and is_str(e.get("kind"))):
            errors.append(f"trace.events[{i}] needs v 1, producer 'avatar', positive producer_epoch and seq, and a kind")
    return errors


def check_playback(m, _):
    errors = [] if is_str(m.get("speech_id")) else ["playback.speech_id must be a non-empty string"]
    if not (m.get("clause_id") is None and "clause_id" in m or isinstance(m.get("clause_id"), str)):
        errors.append("playback.clause_id must be a string or null")
    if m.get("state") not in PLAYBACK_STATES:
        errors.append(f"playback.state must be one of {sorted(PLAYBACK_STATES)}")
    if not (is_int(m.get("sample")) and m["sample"] >= 0):
        errors.append("playback.sample must be an integer >= 0")
    if not is_pos_int(m.get("rate")):
        errors.append("playback.rate must be a positive integer")
    if m.get("state") in ("interrupted", "failed", "degraded") and not is_str(m.get("reason")):
        errors.append("playback.reason must be a non-empty string for interrupted, failed and degraded")
    if "utterance_id" in m and not is_str(m["utterance_id"]):
        errors.append("playback.utterance_id must be a non-empty string")
    if "spoken_text_revision" in m and not (is_int(m["spoken_text_revision"]) and m["spoken_text_revision"] >= 0):
        errors.append("playback.spoken_text_revision must be an integer >= 0")
    return errors


def check_behavior_receipt(m, _):
    errors = [] if is_str(m.get("behavior_id")) else ["behavior_receipt.behavior_id must be a non-empty string"]
    if m.get("phase") not in BEHAVIOR_PHASES:
        errors.append(f"behavior_receipt.phase must be one of {sorted(BEHAVIOR_PHASES)}")
    if not ("reason" in m and (m["reason"] is None or isinstance(m["reason"], str))):
        errors.append("behavior_receipt.reason must be a string or null")
    if m.get("phase") in ("rejected", "blocked") and not is_str(m.get("reason")):
        errors.append("behavior_receipt.reason must be a non-empty string for rejected and blocked")
    for key in ("at_ms", "turn_generation"):
        if not (is_int(m.get(key)) and m[key] >= 0):
            errors.append(f"behavior_receipt.{key} must be an integer >= 0")
    if "detail" in m and not is_str(m["detail"]):
        errors.append("behavior_receipt.detail must be a non-empty string when present")
    return errors


def unknown_keys(d, keys, label):
    extra = sorted(set(d) - set(keys))
    return [f"{label} has unknown keys {extra}"] if extra else []


def check_body_place(p, label, flags, extra):
    """One of body_state.places' window_tops or edges."""
    if not isinstance(p, dict):
        return [f"{label} must be an object"]
    errors = unknown_keys(p, ("window_id", "generation", "why", *flags, *extra), label)
    if not (is_int(p.get("window_id")) and is_int(p.get("generation"))):
        errors.append(f"{label}.window_id and generation must be integers")
    if not all(isinstance(p.get(k), bool) for k in flags):
        errors.append(f"{label}.{' and '.join(flags)} must be booleans")
    if not ("why" in p and (p["why"] is None or is_str(p["why"]))):
        errors.append(f"{label}.why must be a non-empty string or null")
    return errors


def check_body_state(m, _):
    """Who holds her body and where she can go now."""
    errors = unknown_keys(m, ("v", "type", "rev", "at_ms", "holder", "blocks", "places", "facing_yaw"), "body_state")
    for key in ("rev", "at_ms"):
        if not (is_int(m.get(key)) and m[key] >= 0):
            errors.append(f"body_state.{key} must be an integer >= 0")
    if "facing_yaw" in m and not is_num(m["facing_yaw"]):
        errors.append("body_state.facing_yaw must be a number (degrees, +90 facing screen right)")
    if not ("holder" in m and (m["holder"] is None or isinstance(m["holder"], str) and m["holder"] in BODY_HOLDERS)):
        errors.append(f"body_state.holder must be null or one of {sorted(BODY_HOLDERS - {None})}")
    if not (isinstance(m.get("blocks"), list) and all(isinstance(b, str) and b in BODY_BLOCKS for b in m["blocks"])):
        errors.append(f"body_state.blocks must be a list of {sorted(BODY_BLOCKS)}")
    places = m.get("places")
    if not isinstance(places, dict):
        return errors + ["body_state.places must be an object with floor_seat, window_tops, edges and walk"]
    errors += unknown_keys(places, ("floor_seat", "window_tops", "edges", "walk"), "body_state.places")
    if not isinstance(places.get("floor_seat"), bool):
        errors.append("body_state.places.floor_seat must be a boolean")
    for key, flags, extra in (("window_tops", ("sit", "climb"), ()), ("edges", ("reach",), ("side",))):
        items = places.get(key)
        if not isinstance(items, list):
            errors.append(f"body_state.places.{key} must be a list")
            continue
        for i, p in enumerate(items):
            errors += check_body_place(p, f"body_state.places.{key}[{i}]", flags, extra)
            if extra and isinstance(p, dict) and p.get("side") not in SIDES:
                errors.append(f"body_state.places.{key}[{i}].side must be one of {list(SIDES)}")
    walk, walk_keys = places.get("walk"), ("left_pt", "right_pt", "free_left", "free_right")
    if not (isinstance(walk, dict) and set(walk) == set(walk_keys) and all(is_num(walk[k]) for k in walk_keys)):
        errors.append(f"body_state.places.walk must have exactly the numbers {', '.join(walk_keys)}")
    return errors


def check_body_action(m, _):
    """An action the renderer core starts, ends or refuses on its own."""
    errors = unknown_keys(m, ("v", "type", "at_ms", "kind", "phase", "behavior_id", "window_id", "reason", "from_x", "to_x"),
                          "body_action")
    if not (is_int(m.get("at_ms")) and m["at_ms"] >= 0):
        errors.append("body_action.at_ms must be an integer >= 0")
    for key, values in (("kind", BODY_ACTION_KINDS), ("phase", BODY_ACTION_PHASES)):
        if not (isinstance(m.get(key), str) and m[key] in values):
            errors.append(f"body_action.{key} must be one of {sorted(values)}")
    for key, ok, what in (("behavior_id", is_str, "a non-empty string"), ("reason", is_str, "a non-empty string"),
                          ("window_id", is_int, "an integer"), ("from_x", is_num, "a number"), ("to_x", is_num, "a number")):
        if key not in m or not (m[key] is None or ok(m[key])):
            errors.append(f"body_action.{key} must be null or {what}")
    return errors


def check_motion_state(m, _):
    errors = []
    if m.get("origin") not in MOTION_STATE_ORIGINS:
        errors.append(f"motion_state.origin must be one of {sorted(MOTION_STATE_ORIGINS)}")
    if "behavior_id" not in m or not (is_str(m["behavior_id"]) and m.get("origin") != "user"
                                      or m["behavior_id"] is None and m.get("origin") in ("local", "user")):
        errors.append("motion_state.behavior_id must be a non-empty string, or null with origin local; "
                      "null with origin user")
    if m.get("phase") not in (USER_MOTION_PHASES if m.get("origin") == "user" else MOTION_STATE_PHASES):
        errors.append(f"motion_state.phase must be one of {sorted(MOTION_STATE_PHASES)}, "
                      f"with origin user one of {sorted(USER_MOTION_PHASES)}")
    if not (isinstance(m.get("resting"), bool) and isinstance(m.get("busy"), bool)):
        errors.append("motion_state.resting and busy must be booleans")
    if not (is_str(m.get("clip")) and len(m["clip"].encode("utf-8")) <= MAX_ID):
        errors.append(f"motion_state.clip must be a non-empty string of at most {MAX_ID} bytes")
    return errors


def check_switch_table(m, prefix):
    """`id` -> bool, at most 128 entries, ids at most 64 bytes."""
    t = m.get("switches")
    if not (isinstance(t, dict) and len(t) <= MAX_ACTIONS):
        return [f"{prefix}.switches must be an object of at most {MAX_ACTIONS} entries"]
    if not all(k and len(k.encode("utf-8")) <= MAX_ID and isinstance(v, bool) for k, v in t.items()):
        return [f"{prefix}.switches must map non-empty ids of at most {MAX_ID} bytes to booleans"]
    return []


def check_action_item(a, i):
    """One row of the actions[] table."""
    p = f"actions.actions[{i}]"
    if not isinstance(a, dict):
        return [f"{p} must be an object"]
    errors = []
    if not (is_str(a.get("id")) and len(a["id"].encode("utf-8")) <= MAX_ID):
        errors.append(f"{p}.id must be a non-empty string of at most {MAX_ID} bytes")
    for k in ("name", "trigger"):
        if not is_str(a.get(k)):
            errors.append(f"{p}.{k} must be a non-empty string")
    if a.get("section") not in ACTION_SECTIONS:
        errors.append(f"{p}.section must be one of {sorted(ACTION_SECTIONS)}")
    if not ("duration" in a and (a["duration"] is None or is_num(a["duration"]) and a["duration"] > 0)):
        errors.append(f"{p}.duration must be a number > 0 or null")
    for k in ("required_reason", "missing"):
        if not (k in a and (a[k] is None or is_str(a[k]))):
            errors.append(f"{p}.{k} must be a non-empty string or null")
    if "media" in a:
        md = a["media"]
        if not (isinstance(md, dict) and set(md) == MEDIA_FIELDS and all(isinstance(x, bool) for x in md.values())):
            errors.append(f"{p}.media must be an object of exactly {sorted(MEDIA_FIELDS)}, each a boolean")
    if "pose" in a and a["pose"] not in POSE_SLOTS:
        errors.append(f"{p}.pose must be one of {sorted(POSE_SLOTS)}")
    if "default_enabled" in a and a["default_enabled"] is not False:
        errors.append(f"{p}.default_enabled must be false when present")
    return errors


def check_actions(m, _):
    errors = [] if is_str(m.get("character")) else ["actions.character must be a non-empty string"]
    if "behavior_capabilities" in m:
        table = m["behavior_capabilities"]
        if not (isinstance(table, dict) and len(table) <= 16 and all(
                is_str(k) and len(k.encode()) <= 64 and (v is None or is_str(v) and len(v.encode()) <= 512)
                for k, v in table.items())):
            errors.append("actions.behavior_capabilities must map behavior ids to null or an unavailable reason (at most 512 UTF-8 bytes)")
    items = m.get("actions")
    if not (isinstance(items, list) and len(items) <= MAX_ACTIONS):
        return errors + [f"actions.actions must be a list of at most {MAX_ACTIONS} items"]
    errors += check_switch_table(m, "actions")
    for i, a in enumerate(items):
        errors += check_action_item(a, i)
    if errors:
        return errors
    if "error" in m:
        if m["error"] not in ACTIONS_ERRORS:
            return [f"actions.error must be one of {sorted(ACTIONS_ERRORS)}"]
        return [] if items == [] and m["switches"] == {} else ["actions with error must have empty actions and switches"]
    ids = [a["id"] for a in items]
    if len(set(ids)) != len(ids):
        return ["actions.actions ids must be unique"]
    return [] if set(m["switches"]) == set(ids) else ["actions.switches must have exactly the ids of actions"]


def check_action_switches(m, _):
    errors = [] if is_str(m.get("character")) else ["action_switches.character must be a non-empty string"]
    errors += check_switch_table(m, "action_switches")
    adjusted = m.get("adjusted")
    if not (isinstance(adjusted, list) and all(isinstance(x, dict) and is_str(x.get("id")) and x.get("reason") in ADJUSTED_REASONS
                                                for x in adjusted)):
        return errors + [f"action_switches.adjusted must be a list of {{id, reason}} with reason in {sorted(ADJUSTED_REASONS)}"]
    if isinstance(m.get("switches"), dict) and len(adjusted) > len(m["switches"]):
        errors.append("action_switches.adjusted must not be longer than switches")
    if "error" in m:
        if m["error"] not in SWITCHES_ERRORS:
            errors.append(f"action_switches.error must be one of {sorted(SWITCHES_ERRORS)}")
        elif adjusted:
            errors.append("action_switches with error must have an empty adjusted")
    return errors


def check_action_played(m, _):
    errors = [] if is_str(m.get("play_id")) else ["action_played.play_id must be a non-empty string"]
    if not is_str(m.get("id")):
        errors.append("action_played.id must be a non-empty string")
    phase = m.get("phase")
    if phase not in PLAY_PHASES:
        return errors + [f"action_played.phase must be one of {sorted(PLAY_PHASES)}"]
    if not ("reason" in m and (m["reason"] is None or isinstance(m["reason"], str))):
        return errors + ["action_played.reason must be a string or null"]
    allowed = {"rejected": PLAY_REJECTED, "interrupted": PLAY_INTERRUPTED}.get(phase)
    if allowed is not None and m["reason"] not in allowed:
        errors.append(f"action_played.reason for {phase} must be one of {sorted(allowed)}")
    if "chain" in m and not (is_motion_key(m["chain"]) and m["chain"] == m.get("id")):
        errors.append("action_played.chain must be the play_chain start and equal id")
    return errors


def check_get_actions(m, _):
    return []


def check_set_action_switches(m, _):
    errors = [] if is_str(m.get("character")) else ["set_action_switches.character must be a non-empty string"]
    return errors + check_switch_table(m, "set_action_switches")


def check_play_action(m, _):
    errors = [f"play_action.{k} must be a non-empty string" for k in ("play_id", "character", "id") if not is_str(m.get(k))]
    if not (is_num(m.get("speed")) and m["speed"] in PLAY_SPEEDS):
        errors.append("play_action.speed must be 0.5, 1 or 2")
    if "loop" in m and not isinstance(m["loop"], bool):
        errors.append("play_action.loop must be a boolean")
    return errors


def is_motion_key(x):
    """A chain key, pool key or clip name of the pack's motion-graph.json."""
    return isinstance(x, str) and 1 <= len(x.encode("utf-8")) <= MAX_MOTION_KEY


def check_set_motion_overrides(m, _):
    """The character's whole override set; any violation makes the whole message invalid."""
    errors = check_req(m, required=True)
    if not is_str(m.get("character")):
        errors.append("set_motion_overrides.character must be a non-empty string")
    for k, limit in OVERRIDE_LIMITS.items():
        t = m.get(k)
        if not (isinstance(t, dict) and len(t) <= limit and all(is_motion_key(x) for x in t)):
            errors.append(f"set_motion_overrides.{k} must be an object of at most {limit} keys of 1-{MAX_MOTION_KEY} bytes")
    if errors:
        return errors
    if not all(isinstance(v, bool) for v in m["chains"].values()):
        errors.append("set_motion_overrides.chains values must be booleans")
    for key, pool in m["pools"].items():
        if not (isinstance(pool, list) and 1 <= len(pool) <= MAX_POOL_ITEMS
                and all(isinstance(p, dict) and set(p) == {"clip", "weight"} and is_motion_key(p["clip"])
                        and isinstance(p["weight"], int) and not isinstance(p["weight"], bool) and 1 <= p["weight"] <= 100000 for p in pool)):
            errors.append(f"set_motion_overrides.pools[{key!r}] must be 1-{MAX_POOL_ITEMS} {{clip, weight}} with integer weight 1-100000")
        elif len({p["clip"] for p in pool}) != len(pool):
            errors.append(f"set_motion_overrides.pools[{key!r}] must not repeat a clip")
    if not all(within(0, MAX_BLEND_IN_S)(v) for v in m["blend_in"].values()):
        errors.append(f"set_motion_overrides.blend_in values must be seconds within 0-{MAX_BLEND_IN_S}")
    return errors


def check_motion_overrides(m, _):
    """What Avatar applied, and every request entry it did not take."""
    errors = check_req(m, required=True)
    if not is_str(m.get("character")):
        errors.append("motion_overrides.character must be a non-empty string")
    applied = m.get("applied")
    if not (isinstance(applied, dict) and set(applied) == set(OVERRIDE_LIMITS)
            and all(is_int(applied[k]) and 0 <= applied[k] <= limit for k, limit in OVERRIDE_LIMITS.items())):
        errors.append(f"motion_overrides.applied must have exactly {list(OVERRIDE_LIMITS)}, each an integer within its request limit")
    adjusted = m.get("adjusted")
    if not (isinstance(adjusted, list) and len(adjusted) <= sum(OVERRIDE_LIMITS.values())
            and all(isinstance(x, dict) and x.get("kind") in OVERRIDE_REASONS and is_motion_key(x.get("key"))
                    and x.get("reason") in OVERRIDE_REASONS[x["kind"]] for x in adjusted)):
        errors.append("motion_overrides.adjusted must be a list of {kind, key, reason} with a reason of that kind")
    if "truncated" in m and m["truncated"] is not True:
        errors.append("motion_overrides.truncated is only present, as true, when adjusted was cut to fit one line")
    return errors


def check_play_chain(m, _):
    errors = check_req(m, required=True)
    if not (is_str(m.get("play_id")) and len(m["play_id"].encode("utf-8")) <= MAX_ID):
        errors.append(f"play_chain.play_id must be a non-empty string of at most {MAX_ID} bytes")
    if not is_str(m.get("character")):
        errors.append("play_chain.character must be a non-empty string")
    if not is_motion_key(m.get("start")):
        errors.append(f"play_chain.start must be a chain key of 1-{MAX_MOTION_KEY} bytes")
    if "speed" in m and not (is_num(m["speed"]) and m["speed"] in PLAY_SPEEDS):
        errors.append("play_chain.speed must be 0.5, 1 or 2")
    return errors


def is_mod_appearance(x):
    return isinstance(x, str) and 1 <= len(x.encode("utf-8")) <= MAX_ID


def is_mod_values(v):
    """Switch id -> integer value 0-255, at most 64 switches."""
    return (isinstance(v, dict) and len(v) <= MAX_MOD_SETTINGS
            and all(MOD_ID_RE.fullmatch(k) and is_int(x) and 0 <= x <= MAX_MOD_VALUE for k, x in v.items()))


def check_mod_settings_table(v, label):
    """`set_character.mod_settings` and --agentic-complex-mod-settings, appearance id -> values."""
    if not (isinstance(v, dict) and all(is_mod_appearance(a) and is_mod_values(x) for a, x in v.items())):
        return [f"{label} must map appearance ids of 1-{MAX_ID} bytes to values of at most {MAX_MOD_SETTINGS} "
                f"switch ids matching {MOD_ID_RE.pattern} -> integers 0-{MAX_MOD_VALUE}"]
    return []


def check_mod_settings_fields(m, req_nullable):
    t = m.get("type")
    errors = [] if req_nullable and m.get("req", 0) is None else check_req(m, required=True)
    if not is_str(m.get("character")):
        errors.append(f"{t}.character must be a non-empty string")
    if not is_mod_appearance(m.get("appearance")):
        errors.append(f"{t}.appearance must be a string of 1-{MAX_ID} bytes")
    if not is_mod_values(m.get("values")):
        errors.append(f"{t}.values must be an object of at most {MAX_MOD_SETTINGS} switch ids matching {MOD_ID_RE.pattern} -> integers 0-{MAX_MOD_VALUE}")
    return errors


def check_set_mod_settings(m, _):
    return check_mod_settings_fields(m, req_nullable=False)


def check_mod_settings(m, _):
    """The values in effect; req null when Avatar reports on its own."""
    errors = check_mod_settings_fields(m, req_nullable=True)
    if "adjusted" in m and not (isinstance(m["adjusted"], list) and len(m["adjusted"]) <= MAX_MOD_SETTINGS
                                and all(isinstance(x, dict) and set(x) == {"id", "reason"} and isinstance(x["id"], str)
                                        and MOD_ID_RE.fullmatch(x["id"]) and x["reason"] in MOD_ADJUSTED_REASONS
                                        for x in m["adjusted"])):
        errors.append(f"mod_settings.adjusted must be a list of {{id, reason}} with reason one of {sorted(MOD_ADJUSTED_REASONS)}")
    return errors


def check_mod_settings_arg(text):
    """The JSON value of --agentic-complex-mod-settings."""
    if len(text.encode("utf-8")) > MAX_LINE:
        return [f"--agentic-complex-mod-settings longer than {MAX_LINE} bytes"]
    try:
        value = json.loads(text, parse_constant=reject_constant)
    except ValueError as e:
        return [f"--agentic-complex-mod-settings is not JSON ({e.__class__.__name__})"]
    return check_mod_settings_table(value, "--agentic-complex-mod-settings")


def check_stop_action(m, _):
    """Only the play_id of the play to stop."""
    errors = [f"stop_action.{k} is not a field of stop_action" for k in m if k not in ("v", "type", "play_id")]
    if not (is_str(m.get("play_id")) and len(m["play_id"].encode("utf-8")) <= MAX_ID):
        errors.append(f"stop_action.play_id must be a non-empty string of at most {MAX_ID} bytes")
    return errors


def is_pose_id(x, min_bytes):
    return x is None or isinstance(x, str) and min_bytes <= len(x.encode("utf-8")) <= MAX_ID


def check_set_pose(m, _):
    errors = check_req(m, required=True)
    if not is_str(m.get("character")):
        errors.append("set_pose.character must be a non-empty string")
    if not ("id" in m and is_pose_id(m["id"], 1)):
        errors.append(f"set_pose.id must be null or a string of 1-{MAX_ID} bytes")
    if not isinstance(m.get("lock"), bool):
        errors.append("set_pose.lock must be a boolean")
    return errors


def check_pose_state(m, _):
    errors = [] if isinstance(m.get("character"), str) else ["pose_state.character must be a string"]
    if not ("id" in m and is_pose_id(m["id"], 0)):
        errors.append(f"pose_state.id must be null or a string of at most {MAX_ID} bytes")
    if not isinstance(m.get("locked"), bool):
        errors.append("pose_state.locked must be a boolean")
    return errors


def check_camera_gesture(m, _):
    """This event's pointer movement in screen points and zoom factor."""
    errors = [] if m.get("phase") in CAMERA_GESTURE_PHASES else [f"camera_gesture.phase must be one of {list(CAMERA_GESTURE_PHASES)}"]
    errors += [f"camera_gesture.{k} must be a number within the coordinate limit" for k in ("dx", "dy") if not is_coord(m.get(k))]
    if not (is_num(m.get("zoom")) and m["zoom"] > 0):
        errors.append("camera_gesture.zoom must be a number > 0")
    return errors


def check_surface_window(w, path):
    """One window item."""
    if not isinstance(w, dict):
        return [f"{path} must be an object"]
    errors = [f"{path}.{k} must be a positive integer" for k in ("window_id", "generation", "display_id") if not is_pos_int(w.get(k))]
    f = w.get("frame")
    if not (isinstance(f, dict) and all(is_coord(f.get(k)) for k in ("x", "y", "w", "h")) and f["w"] > 0 and f["h"] > 0):
        errors.append(f"{path}.frame must be {{x, y, w, h}} with w, h > 0")
    if not (is_int(w.get("order")) and w["order"] >= 0):
        errors.append(f"{path}.order must be an integer >= 0")
    edges = w.get("edges")
    if not (isinstance(edges, list) and len(edges) <= 3):
        return errors + [f"{path}.edges must be a list of at most 3"]
    for i, e in enumerate(edges):
        if not (isinstance(e, dict) and e.get("side") in SURFACE_SIDES):
            errors.append(f"{path}.edges[{i}].side must be top, left or right")
            continue
        segs = e.get("segments")
        if not (isinstance(segs, list) and 1 <= len(segs) <= 8
                and all(isinstance(g, list) and len(g) == 2 and all(is_coord(c) for c in g) and g[0] < g[1] for g in segs)):
            errors.append(f"{path}.edges[{i}].segments must be 1-8 [a, b] with a < b")
        elif any(a[1] > b[0] for a, b in zip(segs, segs[1:])):
            errors.append(f"{path}.edges[{i}].segments must be ascending and apart")
    return errors


def check_surfaces(m, _):
    errors = [] if is_int(m.get("seq")) and m["seq"] >= 0 else ["surfaces.seq must be an integer >= 0"]
    windows = m.get("windows")
    if not (isinstance(windows, list) and len(windows) <= MAX_SURFACE_WINDOWS):
        return errors + [f"surfaces.windows must be a list of at most {MAX_SURFACE_WINDOWS}"]
    for i, w in enumerate(windows):
        errors += check_surface_window(w, f"surfaces.windows[{i}]")
    if len({w.get("window_id") for w in windows if isinstance(w, dict)}) != len(windows):
        errors.append("surfaces.windows must not repeat a window_id")
    return errors


def is_rect(r):
    return isinstance(r, dict) and all(is_coord(r.get(k)) for k in ("x", "y", "w", "h")) and r["w"] > 0 and r["h"] > 0


def check_surface(m, _):
    errors = [] if is_str(m.get("track_id")) else ["surface.track_id must be a non-empty string"]
    state = m.get("state")
    if state == "tracking":
        errors += check_surface_window(m.get("window"), "surface.window")
        w = m.get("window")
        if isinstance(w, dict) and "above" in w and not (
                isinstance(w["above"], list) and len(w["above"]) <= MAX_ABOVE and all(is_rect(r) for r in w["above"])):
            errors.append(f"surface.window.above must be at most {MAX_ABOVE} {{x, y, w, h}} with w, h > 0")
        return errors
    if state == "gone":
        return errors + ([] if m.get("reason") in SURFACE_GONE else ["surface.reason must be closed, generation, not_listed or too_many"])
    return errors + ["surface.state must be tracking or gone"]


def check_track_surface(m, _):
    errors = [] if is_str(m.get("track_id")) else ["track_surface.track_id must be a non-empty string"]
    if not is_pos_int(m.get("window_id")):
        errors.append("track_surface.window_id must be a positive integer")
    if "generation" in m and not is_pos_int(m["generation"]):
        errors.append("track_surface.generation must be a positive integer")
    return errors


def check_untrack_surface(m, _):
    return [] if is_str(m.get("track_id")) else ["untrack_surface.track_id must be a non-empty string"]


def check_attach(m, _):
    if "track_id" in m and (m["track_id"] is None or is_str(m["track_id"])):
        return []
    return ["attach.track_id must be a non-empty string or null"]


def check_set_opacity(m, _):
    errors = [] if is_num(m.get("opacity")) and 0.2 <= m["opacity"] <= 1 else ["set_opacity.opacity must be within 0.2-1"]
    if not (is_int(m.get("duration_ms")) and 0 <= m["duration_ms"] <= 2000):
        errors.append("set_opacity.duration_ms must be an integer within 0-2000")
    return errors


def check_covered(m, _):
    """`window_id`, generation, frame while covered; only window_id null when it ends."""
    if "window_id" not in m:
        return ["covered.window_id is required (positive integer or null)"]
    if m["window_id"] is None:
        return [] if "generation" not in m and "frame" not in m else ["covered with window_id null must not carry generation or frame"]
    errors = [f"covered.{k} must be a positive integer" for k in ("window_id", "generation") if not is_pos_int(m.get(k))]
    if not is_rect(m.get("frame")):
        errors.append("covered.frame must be {x, y, w, h} with w, h > 0")
    return errors


def check_window_play(m, ctx):
    errors = check_pass_through(m, ctx)
    if any(not is_num(m.get(k)) or not -1 <= m[k] <= 1 for k in ("peek", "push", "climb")):
        errors.append("window_play needs signed pose weights between -1 and 1")
    if "rim" in m and not (isinstance(m["rim"], dict) and all(is_num(m["rim"].get(k)) for k in ("x", "y"))):
        errors.append("window_play.rim needs a horizontal offset and height in body heights")
    return errors


def check_pass_through(m, _):
    """The controls under her in global points; [] clears."""
    r = m.get("rects")
    if isinstance(r, list) and len(r) <= MAX_PASS_THROUGH and all(is_rect(x) for x in r):
        return []
    return [f"pass_through.rects must be at most {MAX_PASS_THROUGH} {{x, y, w, h}} with w, h > 0"]


def check_keep_clear(m, _):
    """`id`, kind and 1-8 rects she walks clear of; only id null to drop the request."""
    if "id" not in m:
        return ["keep_clear.id is required (non-empty string or null)"]
    if m["id"] is None:
        return [] if "kind" not in m and "rects" not in m else ["keep_clear with id null must not carry kind or rects"]
    errors = [] if is_str(m["id"]) else ["keep_clear.id must be a non-empty string or null"]
    if m.get("kind") not in KEEP_CLEAR_KINDS:
        errors.append(f"keep_clear.kind must be one of {sorted(KEEP_CLEAR_KINDS)}")
    r = m.get("rects")
    if not (isinstance(r, list) and 1 <= len(r) <= MAX_KEEP_CLEAR and all(is_rect(x) for x in r)):
        errors.append(f"keep_clear.rects must be 1-{MAX_KEEP_CLEAR} {{x, y, w, h}} with w, h > 0")
    return errors


def check_pointer(m, _):
    errors = [] if is_num(m.get("speed")) and m["speed"] >= 0 else ["pointer.speed must be a number >= 0"]
    if not (is_int(m.get("hover_ms")) and m["hover_ms"] >= 0):
        errors.append("pointer.hover_ms must be an integer >= 0")
    return errors + [f"pointer.{k} must be a boolean" for k in ("near", "shake") if not isinstance(m.get(k), bool)]


def one_of(values):
    return lambda x: isinstance(x, str) and x in values


def within(lo, hi):
    return lambda x: is_num(x) and lo <= x <= hi


def is_bool(x):
    return isinstance(x, bool)


# A group is a scalar check or an object of optional field checks; ranges follow the launch table.
# Yaw below -90 and the camera_free / camera_track / camera_bust / camera_lens fields are gated in check_capability;
# so are dof and photo (photo).
SET_RENDER_GROUPS = {
    "camera": {"yaw": within(-180, 180), "pitch": within(-30, 30),
               "zoom": within(1, 4), "sway": is_bool, "closeup": is_bool, "live": is_bool, "track": one_of(CAMERA_TRACKS),
               "framing": one_of(CAMERA_FRAMINGS), "distance": within(0.5, 3), "fov": within(20, 60),
               "head": within(0.4, 0.75), "size": within(0.5, 2), "rise": within(0, 0.7), "edge": one_of(BUST_EDGES),
               "cover": is_bool},
    "light": {"yaw": within(-180, 180), "pitch": within(-60, 60), "strength": within(0.25, 2)},
    "outline": one_of(PIPELINE_OUTLINES),
    "facing": one_of(FACING_MODES),
    "grounding": {"mode": one_of(GROUNDING_MODES)},
    "dof": {"mode": one_of(DOF_MODES)},
    "photo": {"active": is_bool, "aperture": within(1.4, 32), "focus": lambda x: x == "auto" or within(0.1, 10)(x)},
}
# pipeline.render reports the values in effect, so only their types are checked.
PIPELINE_RENDER_GROUPS = {
    "camera": {"yaw": is_num, "pitch": is_num, "zoom": is_num, "sway": is_bool,
               "closeup": one_of(CLOSEUP_STATES), "closeup_zoom": within(1, 4), "track": one_of(CAMERA_TRACKS),
               "stage": is_bool, "framing": one_of(CAMERA_FRAMINGS), "distance": is_num, "fov": is_num,
               "head": is_num, "size": is_num, "rise": is_num, "edge": one_of(BUST_EDGES), "cover": is_bool,
               "face": lambda x: isinstance(x, list) and len(x) == 2 and all(is_num(v) for v in x)},
    "light": {"yaw": is_num, "pitch": is_num, "strength": is_num},
    "facing": one_of(FACING_MODES),
    "grounding": {"mode": one_of(GROUNDING_MODES)},
    "dof": {"mode": one_of(DOF_MODES)},
    "photo": {"active": is_bool},
}


def check_render_groups(d, prefix, groups):
    errors = []
    for name, check in groups.items():
        if name not in d:
            continue
        g = d[name]
        if callable(check):
            if not check(g):
                errors.append(f"{prefix}.{name} has a bad value")
        elif not isinstance(g, dict):
            errors.append(f"{prefix}.{name} must be an object")
        else:
            errors += [f"{prefix}.{name}.{k} is not a field of {name}" for k in g if k not in check]
            errors += [f"{prefix}.{name}.{k} has a bad value" for k, ok in check.items() if k in g and not ok(g[k])]
    return errors


def check_set_render(m, _):
    """At least one group, every field inside a group optional."""
    errors = [f"set_render.{k} is not a render group" for k in m if k not in ("v", "type", "req") and k not in SET_RENDER_GROUPS]
    if not any(k in m for k in SET_RENDER_GROUPS):
        errors.append(f"set_render needs at least one of {list(SET_RENDER_GROUPS)}")
    return errors + check_render_groups(m, "set_render", SET_RENDER_GROUPS) + check_req(m)


def check_live_pose(m, _):
    """No req; live pose frame streamed over C3 during real-time imitation."""
    errors = [] if isinstance(m.get("active"), bool) else ["live_pose.active must be a boolean"]
    if "req" in m:
        errors.append("live_pose takes no req")
    if "hips_node" in m and not (is_int(m["hips_node"]) and m["hips_node"] >= 0):
        errors.append("live_pose.hips_node must be a non-negative integer")
    if "hips_pos" in m:
        hp = m["hips_pos"]
        if not (isinstance(hp, list) and len(hp) == 3 and all(is_num(x) and abs(x) <= 20 for x in hp)):
            errors.append("live_pose.hips_pos must be [x, y, z] finite numbers")
    if "bones" in m:
        bones = m["bones"]
        if not isinstance(bones, list) or len(bones) > 128 or not all(
            isinstance(row, list) and len(row) == 5
            and is_int(row[0]) and row[0] >= 0
            and all(is_num(q) and abs(q) <= 1.05 for q in row[1:])
            for row in bones
        ):
            errors.append("live_pose.bones must be rows of [node_index, qx, qy, qz, qw]")
    if "face" in m:
        face = m["face"]
        if not isinstance(face, list) or len(face) > 128 or not all(
            isinstance(row, list) and len(row) == 2 and is_str(row[0]) and within(0, 1)(row[1])
            for row in face
        ):
            errors.append("live_pose.face must be rows of [control_name, weight in 0-1]")
    return errors


def check_capture(m, _):
    """Req is required; only the transparent background is defined."""
    errors = [] if m.get("background") in CAPTURE_BACKGROUNDS else [f"capture.background must be one of {list(CAPTURE_BACKGROUNDS)}"]
    return errors + check_req(m, required=True)


def check_captured(m, _):
    """The file name Avatar wrote into --agentic-complex-capture-dir, without the directory."""
    errors = [] if is_str(m.get("file")) and "/" not in m["file"] else ["captured.file must be a non-empty file name without '/'"]
    errors += [f"captured.{k} must be a positive integer" for k in ("width", "height") if not is_pos_int(m.get(k))]
    return errors + check_req(m, required=True)


def check_capture_looks(m, _):
    """capture_looks: a half-length picture of `character` of the package at `package` (with the overlay directory `overlay`,
    absent or null for none) in each of `looks`' appearances, drawn apart from the desktop, which keeps what it shows, and
    written as a width x height PNG to the look's absolute `file`; with the layers `hidden_layers` hides and each look's
    values in `mod_settings` (set_character's table), both optional. The ack comes once all are drawn: ok, then
    `captured_looks`; busy while another runs, unsupported from a host that cannot draw one now, failed when the character
    does not load or no look was written."""
    errors = check_req(m, required=True)
    if not (is_str(m.get("package")) and ABSOLUTE_PATH.match(m["package"])):
        errors.append("capture_looks.package must be an absolute path")
    if m.get("overlay") is not None and not (is_str(m["overlay"]) and ABSOLUTE_PATH.match(m["overlay"])):
        errors.append("capture_looks.overlay must be an absolute directory or null")
    if not (is_str(m.get("character")) and len(m["character"].encode("utf-8")) <= MAX_ID):
        errors.append(f"capture_looks.character must be a string of 1-{MAX_ID} bytes")
    errors += [f"capture_looks.{k} must be an integer within 240-1024" for k in ("width", "height")
               if not (is_int(m.get(k)) and m[k] in CAPTURE_LOOK_SIDES)]
    looks = m.get("looks")
    if not (isinstance(looks, list) and 1 <= len(looks) <= MAX_CAPTURE_LOOKS):
        return errors + [f"capture_looks.looks must be a list of 1-{MAX_CAPTURE_LOOKS} looks"]
    for i, look in enumerate(looks):
        if not (isinstance(look, dict) and set(look) == {"id", "file"} and is_str(look["id"])
                and len(look["id"].encode("utf-8")) <= MAX_ID and is_str(look["file"])
                and ABSOLUTE_PATH.match(look["file"]) and look["file"].lower().endswith(".png")):
            errors.append(f"capture_looks.looks[{i}] must be {{id: 1-{MAX_ID} bytes, file: an absolute .png path}}")
    ids = [look.get("id") for look in looks if isinstance(look, dict)]
    if len(set(map(str, ids))) != len(ids):
        errors.append("capture_looks.looks ids must be distinct")
    if "hidden_layers" in m:
        errors += check_hidden_list(m["hidden_layers"], "capture_looks.hidden_layers")
    if "mod_settings" in m:
        errors += check_mod_settings_table(m["mod_settings"], "capture_looks.mod_settings")
    return errors


def check_captured_looks(m, _):
    """After capture_looks' ok ack: `written` the ids of its looks whose file was written, in its order."""
    errors = check_req(m, required=True)
    if not is_str(m.get("character")):
        errors.append("captured_looks.character must be a non-empty string")
    errors += [f"captured_looks.{k} must be a positive integer" for k in ("width", "height") if not is_pos_int(m.get(k))]
    written = m.get("written")
    if not (isinstance(written, list) and len(written) <= MAX_CAPTURE_LOOKS and all(is_str(w) for w in written)
            and len(set(written)) == len(written)):
        errors.append(f"captured_looks.written must be a list of at most {MAX_CAPTURE_LOOKS} distinct ids")
    return errors


def check_pipeline(m, _):
    """Metal host pipeline state; every field is present, null where the format allows it."""
    missing = [k for k in PIPELINE_FIELDS if k not in m]
    if missing:
        return [f"pipeline.{k} is required" for k in missing]
    errors = [f"pipeline.{k} must be a non-empty string" for k in ("renderer", "character", "appearance") if not is_str(m[k])]
    sha = m["bundle_sha256"]
    if sha is not None and not (isinstance(sha, str) and len(sha) == 64 and all(c in "0123456789abcdef" for c in sha)):
        errors.append("pipeline.bundle_sha256 must be 64 lowercase hex digits or null")
    f = m["appearance_fallback"]
    if f is not None and not (isinstance(f, dict) and is_str(f.get("requested")) and is_str(f.get("reason"))):
        errors.append("pipeline.appearance_fallback must be {requested, reason} non-empty strings or null")
    r = m["render"]
    if not (isinstance(r, dict) and r.get("ssaa") in (1, 2) and is_int(r.get("ssaa"))
            and is_int(r.get("shadow_resolution")) and r["shadow_resolution"] >= 0
            and r.get("outline") in PIPELINE_OUTLINES
            and isinstance(r.get("unsupported"), list) and all(is_str(x) for x in r["unsupported"])):
        errors.append("pipeline.render needs ssaa 1 or 2, shadow_resolution >= 0, outline and unsupported")
    elif isinstance(r, dict):
        errors += check_render_groups(r, "pipeline.render", PIPELINE_RENDER_GROUPS)
    fps = m["fps"]
    if not (isinstance(fps, dict) and all(is_int(fps.get(k)) and fps[k] >= 0 for k in ("requested", "target"))):
        errors.append("pipeline.fps needs integer requested and target >= 0")
    if m["suspended"] is not None and m["suspended"] not in PIPELINE_SUSPENDED:
        errors.append(f"pipeline.suspended must be null or one of {sorted(PIPELINE_SUSPENDED)}")
    g = m["gpu"]
    if not (isinstance(g, dict) and is_num(g.get("allocated_mb")) and g["allocated_mb"] >= 0):
        errors.append("pipeline.gpu.allocated_mb must be a number >= 0")
    fr = m["frames"]
    if not (isinstance(fr, dict) and all(is_int(fr.get(k)) and fr[k] >= 0 for k in ("submitted", "completed"))):
        errors.append("pipeline.frames needs integer submitted and completed >= 0")
    errors += [f"pipeline.{k} must be a non-empty string or null" for k in ("clip", "error") if not (m[k] is None or is_str(m[k]))]
    return errors


def check_drop(m, _):
    errors = [] if is_coord(m.get("x")) and is_coord(m.get("y")) else ["drop needs x and y within the coordinate limit"]
    if "truncated" in m and not isinstance(m["truncated"], bool):
        errors.append("drop.truncated must be a boolean")
    items = m.get("items")
    if not (isinstance(items, list) and 1 <= len(items) <= MAX_DROP_ITEMS):
        return errors + [f"drop.items must be a list of 1-{MAX_DROP_ITEMS} items"]
    for i, item in enumerate(items):
        field = DROP_FIELDS.get(item.get("kind")) if isinstance(item, dict) else None
        if field is None or set(item) != {"kind", field} or not is_str(item[field]):
            errors.append(f"drop.items[{i}] must be {{kind: file, path}}, {{kind: url, url}} or {{kind: text, text}} with a non-empty string")
        elif field == "path" and not ABSOLUTE_PATH.match(item["path"]):
            errors.append(f"drop.items[{i}].path must be absolute")
        elif field == "text" and len(item["text"].encode("utf-8")) > MAX_DROP_TEXT:
            errors.append(f"drop.items[{i}].text longer than {MAX_DROP_TEXT} bytes")
    return errors


def check_reaction(m, _):
    """The Companion's hello lists `reactions`; an a2c session holds only the renderer's hello, so the
    capability is not checked here."""
    if set(m) != {"v", "type", "trigger"}:
        return ["reaction has exactly v, type and trigger"]
    return [] if m["trigger"] in REACTION_TRIGGERS else [f"reaction.trigger must be one of {list(REACTION_TRIGGERS)}"]


def check_right_drag(m, _):
    """The right button held on her, the cursor in global points."""
    if set(m) != {"v", "type", "phase", "x", "y"}:
        return ["right_drag has exactly v, type, phase, x and y"]
    errors = [] if m["phase"] in RIGHT_DRAG_PHASES else [f"right_drag.phase must be one of {list(RIGHT_DRAG_PHASES)}"]
    return errors + [f"right_drag.{k} must be a number within the coordinate limit" for k in ("x", "y") if not is_coord(m[k])]


def check_moving(m, _):
    """She starts or stops walking."""
    if set(m) != {"v", "type", "moving"}:
        return ["moving has exactly v, type and moving"]
    return [] if isinstance(m["moving"], bool) else ["moving.moving must be a boolean"]


TRANSPORT_OPS = ("pause", "resume", "seek")


def check_control_action(m, _):
    """Pause, resume or seek the play of play_id; at_s only with seek."""
    keys = {"v", "type", "req", "play_id", "op"} | ({"at_s"} if m.get("op") == "seek" else set())
    errors = [] if set(m) == keys else [f"control_action has exactly {', '.join(sorted(keys))}"]
    errors += check_req(m, required=True)
    if not (is_str(m.get("play_id")) and len(m["play_id"].encode("utf-8")) <= MAX_ID):
        errors.append(f"control_action.play_id must be a non-empty string of at most {MAX_ID} bytes")
    if m.get("op") not in TRANSPORT_OPS:
        errors.append(f"control_action.op must be one of {list(TRANSPORT_OPS)}")
    if m.get("op") == "seek" and not (is_num(m.get("at_s")) and m["at_s"] >= 0):
        errors.append("control_action.at_s must be a number >= 0")
    return errors


def check_action_progress(m, _):
    """Where the user's play stands in the clip playing now."""
    if set(m) != {"v", "type", "play_id", "t_s", "duration_s", "paused"}:
        return ["action_progress has exactly v, type, play_id, t_s, duration_s and paused"]
    errors = [] if is_str(m["play_id"]) and len(m["play_id"].encode("utf-8")) <= MAX_ID else [
        f"action_progress.play_id must be a non-empty string of at most {MAX_ID} bytes"]
    if not (is_num(m["duration_s"]) and m["duration_s"] > 0):
        errors.append("action_progress.duration_s must be a number > 0")
    elif not (is_num(m["t_s"]) and 0 <= m["t_s"] <= m["duration_s"]):
        errors.append("action_progress.t_s must be a number from 0 to duration_s")
    if not isinstance(m["paused"], bool):
        errors.append("action_progress.paused must be a boolean")
    return errors


def check_unit_state(m, _):
    """Where a C1 dispatch_unit's floating unit stands: arrived at its target, or did its act there."""
    if set(m) != {"v", "type", "behavior_id", "phase", "at_ms", "point"}:
        return ["unit_state has exactly v, type, behavior_id, phase, at_ms and point"]
    errors = [] if is_str(m["behavior_id"]) else ["unit_state.behavior_id must be a non-empty string"]
    if m["phase"] not in UNIT_PHASES:
        errors.append(f"unit_state.phase must be one of {sorted(UNIT_PHASES)}")
    if not (is_int(m["at_ms"]) and m["at_ms"] >= 0):
        errors.append("unit_state.at_ms must be an integer >= 0")
    if not (point(m["point"]) and all(is_coord(c) for c in m["point"])):
        errors.append("unit_state.point must be [x, y] within the coordinate limit")
    return errors


def check_attention_side(m, _):
    errors = [] if m.get("source") in ATTENTION_SOURCES else [f"attention_side.source must be one of {sorted(ATTENTION_SOURCES)}"]
    if not is_str(m.get("kind")):
        errors.append("attention_side.kind must be a non-empty string")
    if m.get("side") not in SIDES:
        errors.append("attention_side.side must be 'left' or 'right'")
    if not (is_int(m.get("generation")) and m["generation"] >= 0):
        errors.append("attention_side.generation must be an integer >= 0")
    return errors


def check_present(m, _):
    errors = [] if is_str(m.get("token")) else ["present.token must be a non-empty string"]
    if m.get("side") not in SIDES:
        errors.append("present.side must be 'left' or 'right'")
    if m.get("phase") not in ("open", "close"):
        errors.append("present.phase must be 'open' or 'close'")
    return errors


def check_motion_stroke(m, _):
    return [f"motion.stroke.{k} must be a non-empty string" for k in ("token", "clip") if not is_str(m.get(k))]


def check_motion_request(m, _):
    errors = [] if isinstance(m.get("request_id"), str) and MOTION_REQUEST_ID.fullmatch(m["request_id"]) else [
        "motion_request.request_id must be 'mr-' and 16 lowercase hex digits"]
    if not is_str(m.get("behavior_id")):
        errors.append("motion_request.behavior_id must be a non-empty string")
    if not (is_num(m.get("seconds")) and 1 <= m["seconds"] <= 10):
        errors.append("motion_request.seconds must be a number within 1-10")
    kind = m.get("kind")
    if kind not in MOTION_GEOMETRY:
        return errors + [f"motion_request.kind must be one of {sorted(MOTION_GEOMETRY)}"]
    g = m.get("geometry")
    if not (isinstance(g, dict) and set(g) == set(MOTION_GEOMETRY[kind])):
        return errors + [f"motion_request.geometry for {kind} must have exactly {list(MOTION_GEOMETRY[kind])}"]
    def vec(v, n):
        return isinstance(v, list) and len(v) == n and all(is_coord(c) for c in v)
    ok = {"turn": lambda: is_num(g["yaw"]) and abs(g["yaw"]) <= 180,
          "walk": lambda: vec(g["to"], 2) and is_num(g["end_yaw"]) and abs(g["end_yaw"]) <= 180,
          "window_loop": lambda: vec(g["hips"], 3),
          "lean": lambda: g["hand"] in SIDES and vec(g["grip"], 3)}.get(kind, lambda: vec(g["seat"], 3))()
    if not ok:
        errors.append(f"motion_request.geometry for {kind} has a bad value (points are [x, z] or [x, y, z] metres, yaw degrees)")
    return errors


CAPABILITY_OF = {("c2a", "window_play"): "window_play", ("a2c", "attach"): "layering", ("a2c", "drop"): "drop", ("c2a", "set_opacity"): "opacity", ("c2a", "covered"): "opacity",
                 ("c2a", "pointer"): "pointer", ("a2c", "pipeline"): "pipeline",
                 ("a2c", "motion_request"): "motion_requests", ("c2a", "pass_through"): "pass_through", ("c2a", "keep_clear"): "keep_clear",
                 ("c2a", "get_presentation"): "presentation", ("c2a", "set_presentation"): "presentation", ("a2c", "presentation_state"): "presentation",
                 ("c2a", "set_render"): "render_live", ("c2a", "touch_settings"): "touch",
                 ("c2a", "stop_action"): "action_loop", ("c2a", "set_layers"): "layers", ("a2c", "layers_changed"): "layers",
                 ("a2c", "layers_change_failed"): "layers", ("c2a", "set_pose"): "poses", ("a2c", "pose_state"): "poses",
                 ("c2a", "capture"): "capture", ("a2c", "captured"): "capture", ("a2c", "camera_gesture"): "camera_gesture",
                 ("c2a", "set_motion_overrides"): "motion_overrides", ("a2c", "motion_overrides"): "motion_overrides",
                 ("c2a", "play_chain"): "play_chain", ("c2a", "set_mod_settings"): "mod_settings",
                 ("a2c", "mod_settings"): "mod_settings", ("a2c", "right_drag"): "right_drag", ("a2c", "moving"): "moving",
                 ("c2a", "control_action"): "action_transport", ("a2c", "action_progress"): "action_transport",
                 ("c2a", "live_pose"): "live_pose", ("a2c", "unit_state"): "dispatch_unit",
                 ("c2a", "room"): "room_switch", ("a2c", "room_seat"): "room_switch",
                 ("c2a", "capture_looks"): "capture_looks", ("a2c", "captured_looks"): "capture_looks"}


def check_capability(m, direction, caps):
    """Gate optional messages and fields on the sender's hello capabilities."""
    if not isinstance(m, dict) or caps is None:
        return []
    t = m.get("type")
    need = CAPABILITY_OF.get((direction, t))
    if t == "surface" and isinstance(m.get("window"), dict) and "above" in m["window"]:
        need = "layering"
    if t == "click" and "region" in m:
        need = "touch"
    if t == "play_action" and "loop" in m:
        need = "action_loop"
    if t == "action_played" and "chain" in m:
        need = "play_chain"
    if t == "set_character" and "mod_settings" in m:
        need = "mod_settings"
    if t == "actions" and isinstance(m.get("actions"), list) and any(isinstance(a, dict) and "media" in a for a in m["actions"]):
        need = "motion_media"
    if t == "actions" and isinstance(m.get("actions"), list) and any(isinstance(a, dict) and "pose" in a for a in m["actions"]):
        need = "poses"
    needs = [need] if need else []
    if t == "set_render" and isinstance(m.get("camera"), dict):
        cam = m["camera"]
        if any(k in cam for k in CAMERA_FREE_FIELDS) or (is_num(cam.get("yaw")) and abs(cam["yaw"]) > 90):
            needs.append("camera_free")
        if "track" in cam:
            needs.append("camera_track")
        if "framing" in cam:
            needs.append("camera_bust")
        if any(k in cam for k in CAMERA_LENS_FIELDS):
            needs.append("camera_lens")
    r = m.get("render")
    if t == "pipeline" and isinstance(r, dict) and isinstance(r.get("camera"), dict) and any(k in r["camera"] for k in CAMERA_LENS_FIELDS):
        needs.append("camera_lens")
    if t == "set_render" and ("dof" in m or "photo" in m):
        needs.append("photo")
    if t == "ack" and (any(k in m for k in ROOM_RECT_FIELDS) or m.get("error") == "unknown_station"):
        needs.append("room_switch")
    return [f"{t} needs {n!r} in this side's hello.capabilities" for n in needs if n not in caps]


def check_set_visible(m, _):
    errors = [] if isinstance(m.get("visible"), bool) else ["set_visible.visible must be a boolean"]
    return errors + check_req(m)


def check_set_character(m, _):
    errors = [] if isinstance(m.get("id"), str) and m["id"] else ["set_character.id must be a non-empty string"]
    if "appearance" in m and not is_str(m["appearance"]):
        errors.append("set_character.appearance must be a non-empty string")
    if "hidden_layers" in m:
        errors += check_hidden_list(m["hidden_layers"], "set_character.hidden_layers")
    if "mod_settings" in m:
        errors += check_mod_settings_table(m["mod_settings"], "set_character.mod_settings")
    return errors


def check_character_changed(m, _):
    errors = [] if isinstance(m.get("id"), str) and m["id"] else ["character_changed.id must be a non-empty string"]
    if not (is_int(m.get("ms")) and m["ms"] >= 0):
        errors.append("character_changed.ms must be an integer >= 0")
    return errors + check_appearances(m, "character_changed") + check_layer_fields(m)


def check_character_change_failed(m, _):
    errors = [] if isinstance(m.get("id"), str) and m["id"] else ["character_change_failed.id must be a non-empty string"]
    if m.get("reason") not in CHARACTER_CHANGE_FAILED_REASONS:
        errors.append("character_change_failed.reason must be a renderer or library code of protocol/errors/errors.json")
    return errors + check_detail(m, "character_change_failed")


def check_set_appearance(m, _):
    return [] if is_str(m.get("id")) else ["set_appearance.id must be a non-empty string"]


def check_appearance_changed(m, _):
    return [] if is_str(m.get("id")) else ["appearance_changed.id must be a non-empty string"]


def check_appearance_change_failed(m, _):
    errors = [] if is_str(m.get("id")) else ["appearance_change_failed.id must be a non-empty string"]
    if m.get("reason") not in APPEARANCE_CHANGE_FAILED_REASONS:
        errors.append(f"appearance_change_failed.reason must be one of {sorted(APPEARANCE_CHANGE_FAILED_REASONS)}")
    return errors


def check_set_layers(m, _):
    return check_hidden_list(m.get("hidden"), "set_layers.hidden")


def check_layers_changed(m, _):
    return check_hidden_list(m.get("hidden"), "layers_changed.hidden")


def check_layers_change_failed(m, _):
    errors = check_hidden_list(m.get("hidden"), "layers_change_failed.hidden")
    if m.get("reason") not in LAYERS_CHANGE_FAILED_REASONS:
        errors.append(f"layers_change_failed.reason must be one of {sorted(LAYERS_CHANGE_FAILED_REASONS)}")
    return errors


def check_point_at(m, _):
    errors = []
    if not (isinstance(m.get("nudge_id"), str) and m["nudge_id"]):
        errors.append("point_at.nudge_id must be a non-empty string")
    if m.get("kind") != "alert":
        errors.append("point_at.kind must be 'alert'")
    if "rect" not in m:
        return errors + ["point_at.rect is required (object or null)"]
    r = m["rect"]
    if r is None:
        return errors
    if not (isinstance(r, dict) and all(is_num(r.get(k)) for k in ("x", "y", "w", "h"))):
        return errors + ["point_at.rect needs numeric x, y, w, h or null"]
    if r["w"] <= 0 or r["h"] <= 0:
        errors.append("point_at.rect w and h must be > 0")
    return errors


def check_presentation_request(m, _):
    errors = [] if is_int(m.get("req")) and m["req"] >= 0 and is_str(m.get("character")) else ["presentation needs nonnegative req and character"]
    if m.get("type") == "get_presentation":
        return errors
    if not any(k in m for k in ("weather", "expression", "face_effect", "facial_animation")):
        errors.append("set_presentation needs at least one owned input")
    def unit(x):
        return is_num(x) and 0 <= x <= 1
    if "weather" in m:
        w = m["weather"]
        if not (isinstance(w, dict) and w.get("condition") in ("clear", "rain", "snow") and unit(w.get("intensity"))
                and all(w.get(k) is None or unit(w[k]) for k in ("wetness", "snow"))
                and (w["condition"] != "clear" or w["intensity"] == 0)):
            errors.append("invalid normalized presentation weather")
    if "expression" in m:
        e = m["expression"]
        if not (isinstance(e, dict) and "pose" in e and (e["pose"] is None or is_str(e["pose"])) and unit(e.get("weight", 1))):
            errors.append("invalid exact original expression")
    if "face_effect" in m:
        e = m["face_effect"]
        if not (isinstance(e, dict) and is_int(e.get("index")) and 0 <= e["index"] <= 3 and unit(e.get("blend"))):
            errors.append("invalid original 2x2 emotion atlas effect")
    if "facial_animation" in m:
        a=m["facial_animation"]
        if not (isinstance(a,dict) and "id" in a and (a['id'] is None or is_str(a['id']) and len(a['id'].encode())<=64)
                and is_num(a.get('rate',1)) and .5<=a.get('rate',1)<=2 and unit(a.get('weight',1))):
            errors.append("invalid original facial timeline")
    if "valid_for_seconds" in m and not (is_num(m["valid_for_seconds"]) and 1 <= m["valid_for_seconds"] <= 3600):
        errors.append("presentation validity must be within 1-3600 seconds")
    return errors


def check_presentation_state(m, _):
    errors = [] if is_int(m.get("req")) and m["req"] >= 0 and is_str(m.get("character")) else ["presentation receipt identity required"]
    if m.get("phase") not in ("state", "applied", "rejected"):
        errors.append("presentation receipt phase invalid")
    if m.get("phase") == "applied" and not (is_int(m.get("frame")) and m["frame"] >= 0):
        errors.append("applied presentation requires its submitted frame")
    if m.get("phase") == "rejected" and not is_str(m.get("reason")):
        errors.append("rejected presentation requires reason")
    expressions=m.get("expressions")
    if not (isinstance(expressions,list) and len(expressions)<=512 and all(is_str(v) for v in expressions)
            and len(set(expressions))==len(expressions) and (m.get("expression") is None or m["expression"] in expressions)):
        errors.append("presentation expressions must be the exact adaptable pose list")
    if any(not isinstance(m.get(k),bool) for k in ("weather_supported","face_effect_supported")):
        errors.append("presentation support fields must be booleans")
    coverage=m.get("coverage")
    if not (isinstance(coverage,dict) and all(is_num(coverage.get(k)) and 0<=coverage[k]<=1 for k in ("drops","wetness","snow"))):
        errors.append("presentation coverage must be finite normalized values")
    p=m.get('facial_animation')
    if 'facial_animation' in m and not (isinstance(p,dict) and 'id'in p and (p['id']is None or is_str(p['id']) and len(p['id'].encode())<=64) and is_num(p.get('time')) and p['time']>=0 and isinstance(p.get('completed'),bool)):
        errors.append('invalid facial timeline playback')
    return errors


CHECKS = {
    "a2c": {"hello": check_hello, "window_frame": check_window_frame, "hit_capsules": check_hit_capsules, "drag": check_drag,
            "speech_cancelled": check_speech_cancelled, "click": check_click, "stats": check_stats,
            "character_changed": check_character_changed, "character_change_failed": check_character_change_failed,
            "appearance_changed": check_appearance_changed, "appearance_change_failed": check_appearance_change_failed,
            "heartbeat": check_heartbeat, "ack": check_ack, "placement": check_placement,
            "trace": check_trace, "playback": check_playback, "behavior_receipt": check_behavior_receipt,
            "motion_state": check_motion_state, "body_state": check_body_state, "body_action": check_body_action,
            "actions": check_actions, "action_switches": check_action_switches, "action_played": check_action_played,
            "track_surface": check_track_surface, "untrack_surface": check_untrack_surface, "attach": check_attach,
            "pipeline": check_pipeline, "presentation_state": check_presentation_state, "drop": check_drop,
            "motion.stroke": check_motion_stroke, "motion_request": check_motion_request,
            "layers_changed": check_layers_changed, "layers_change_failed": check_layers_change_failed,
            "pose_state": check_pose_state, "captured": check_captured, "camera_gesture": check_camera_gesture,
            "motion_overrides": check_motion_overrides, "mod_settings": check_mod_settings, "reaction": check_reaction,
            "right_drag": check_right_drag, "moving": check_moving, "action_progress": check_action_progress,
            "unit_state": check_unit_state, "room_seat": check_room_seat, "captured_looks": check_captured_looks},
    "c2a": {"hello": check_hello, "cursor": check_cursor, "fps_tier": check_fps_tier, "quit": check_quit,
            "stop_speech": check_stop_speech, "point_at": check_point_at,
            "set_visible": check_set_visible,
            "set_character": check_set_character, "set_appearance": check_set_appearance,
            "set_placement": check_set_placement, "get_actions": check_get_actions,
            "set_action_switches": check_set_action_switches, "play_action": check_play_action,
            "surfaces": check_surfaces, "surface": check_surface,
            "window_play": check_window_play, "set_opacity": check_set_opacity, "covered": check_covered, "pointer": check_pointer,
            "get_presentation": check_presentation_request, "set_presentation": check_presentation_request,
            "attention_side": check_attention_side, "present": check_present, "pass_through": check_pass_through,
            "keep_clear": check_keep_clear, "set_render": check_set_render, "live_pose": check_live_pose,
            "touch_settings": check_touch_settings, "stop_action": check_stop_action, "set_layers": check_set_layers,
            "set_pose": check_set_pose, "capture": check_capture, "set_motion_overrides": check_set_motion_overrides,
            "play_chain": check_play_chain, "set_mod_settings": check_set_mod_settings, "control_action": check_control_action,
            "room": check_room, "capture_looks": check_capture_looks},
}


def check_message(m, direction):
    if not isinstance(m, dict):
        return ["message must be a JSON object"]
    if m.get("v") != 1 or not is_int(m.get("v")):
        return ["v must be 1"]
    check = CHECKS[direction].get(m.get("type"))
    if check is None:
        return [f"type {m.get('type')!r} is not defined for direction {direction}"]
    return check(m, direction) + check_limits(m)


def check_lines(raw, direction, session):
    """Return error strings; session=True also requires hello first."""
    errors = []
    caps = None
    if raw and not raw.endswith(b"\n"):
        errors.append("last line must end with \\n")
    for n, line in enumerate(raw.split(b"\n")[:-1] if raw.endswith(b"\n") else raw.split(b"\n"), 1):
        if len(line) + 1 > MAX_LINE:
            errors.append(f"line {n}: longer than {MAX_LINE} bytes")
            continue
        try:
            m = json.loads(line.decode("utf-8"), parse_constant=reject_constant)
        except (UnicodeDecodeError, ValueError) as e:
            errors.append(f"line {n}: not one JSON object per line ({e.__class__.__name__})")
            continue
        if isinstance(m, dict) and m.get("type") == "motion_request" and len(line) + 1 > MAX_MOTION_REQUEST_LINE:
            errors.append(f"line {n}: motion_request longer than {MAX_MOTION_REQUEST_LINE} bytes")
        if session and n == 1 and (not isinstance(m, dict) or m.get("type") != "hello"):
            errors.append("line 1: first message must be hello")
        errors += [f"line {n}: {e}" for e in check_message(m, direction) + check_capability(m, direction, caps)]
        if isinstance(m, dict) and m.get("type") == "hello":
            caps = m["capabilities"] if isinstance(m.get("capabilities"), list) else []
    return errors


def reject_constant(name):
    """NaN and Infinity are not JSON numbers."""
    raise ValueError(f"non-finite number {name}")


def direction_of(path):
    name = path.name
    if name.startswith(("a2c-", "avatar-to-companion")):
        return "a2c"
    if name.startswith(("c2a-", "companion-to-avatar")):
        return "c2a"
    raise SystemExit(f"{path}: cannot infer direction from file name")


def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--direction", choices=["a2c", "c2a"])
    p.add_argument("files", nargs="*", type=Path)
    a = p.parse_args()
    if a.files:
        if not a.direction:
            p.error("--direction is required with files")
        bad = 0
        for f in a.files:
            errors = check_lines(f.read_bytes(), a.direction, session=True)
            bad += bool(errors)
            print(f"{'FAIL' if errors else 'ok  '} {f}" + "".join(f"\n     {e}" for e in errors))
        return 1 if bad else 0
    examples = Path(__file__).resolve().parent / "examples"
    failures = passed = 0
    # pending/: examples of rules the renderer and the shell do not handle yet; no host-link run sends them.
    for f in sorted(examples.glob("*.ndjson")) + sorted((examples / "pending").glob("*.ndjson")):
        errors = check_lines(f.read_bytes(), direction_of(f), session=True)
        if errors:
            failures += 1
            print(f"FAIL valid example rejected: {f.name}" + "".join(f"\n     {e}" for e in errors))
        else:
            passed += 1
    for f in sorted((examples / "invalid").glob("*.ndjson")) + sorted((examples / "pending" / "invalid").glob("*.ndjson")):
        errors = check_lines(f.read_bytes(), direction_of(f), session=False)
        if errors:
            passed += 1
            print(f"ok   {f.name}: {errors[0]}")
        else:
            failures += 1
            print(f"FAIL invalid example accepted: {f.name}")
    print(f"C3 examples: {passed} passed, {failures} failed")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
