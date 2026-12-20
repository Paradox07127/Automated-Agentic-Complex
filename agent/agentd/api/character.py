"""POST /character and the switch, GET /character/state/history, PUT /avatar/visibility, /character/state/switch and /behavior/motion_prefs, POST /behavior/receipts, /behavior/unit_states, /behavior/motion_state, /behavior/body_state, /behavior/body_action, /behavior/user_play, /behavior/window_scene, /interaction/record and /character/greeting."""
import math

import c1
from character.desk_log import COUNTED


def _id64(value):
    return isinstance(value, str) and 0 < len(value.encode()) <= 64


def _motion_state_ok(body):
    """A C3 motion_state without v and type."""
    return isinstance(body, dict) and set(body) == c1.MOTION_STATE_KEYS | {"clip"} and body["origin"] in c1.ORIGINS \
        and (_id64(body["behavior_id"]) and body["origin"] != "user"
             or body["behavior_id"] is None and body["origin"] != "agent") \
        and body["phase"] in (c1.USER_PHASES if body["origin"] == "user" else c1.MOTION_STATE_PHASES) \
        and isinstance(body["resting"], bool) \
        and isinstance(body["busy"], bool) and _id64(body["clip"])


def _int(value):
    return isinstance(value, int) and not isinstance(value, bool)


def _number(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)


def _word_or_none(value):
    return value is None or isinstance(value, str) and value != ""


def _place_ok(place, flags, sided):
    """One of a body_state's window_tops (flags sit and climb) or edges (flag reach, sided)."""
    keys = {"window_id", "generation", "why", *flags} | ({"side"} if sided else set())
    return isinstance(place, dict) and set(place) == keys \
        and _int(place["window_id"]) and _int(place["generation"]) and _word_or_none(place["why"]) \
        and all(isinstance(place[k], bool) for k in flags) and (not sided or place["side"] in ("left", "right"))


def _body_state_ok(body):
    """A C3 body_state without v and type; facing_yaw only from a renderer that reports her facing."""
    if not (isinstance(body, dict) and set(body) - {"facing_yaw"} == {"rev", "at_ms", "holder", "blocks", "places"}
            and ("facing_yaw" not in body or _number(body["facing_yaw"]))
            and _int(body["rev"]) and body["rev"] >= 0 and _int(body["at_ms"]) and body["at_ms"] >= 0
            and (body["holder"] is None or body["holder"] in c1.BODY_HOLDERS)
            and isinstance(body["blocks"], list) and all(b in c1.BODY_BLOCKS for b in body["blocks"])):
        return False
    places = body["places"]
    walk = isinstance(places, dict) and places.get("walk")
    return isinstance(places, dict) and set(places) == {"floor_seat", "window_tops", "edges", "walk"} \
        and isinstance(places["floor_seat"], bool) \
        and isinstance(places["window_tops"], list) and all(_place_ok(p, ("sit", "climb"), False) for p in places["window_tops"]) \
        and isinstance(places["edges"], list) and all(_place_ok(p, ("reach",), True) for p in places["edges"]) \
        and isinstance(walk, dict) and set(walk) == {"left_pt", "right_pt", "free_left", "free_right"} \
        and all(map(_number, walk.values()))


def _body_action_ok(body):
    """A C3 body_action without v and type."""
    return isinstance(body, dict) \
        and set(body) == {"at_ms", "kind", "phase", "behavior_id", "window_id", "reason", "from_x", "to_x"} \
        and _int(body["at_ms"]) and body["at_ms"] >= 0 and body["kind"] in c1.BODY_ACTION_KINDS \
        and body["phase"] in c1.BODY_ACTION_PHASES \
        and (body["behavior_id"] is None or _id64(body["behavior_id"])) \
        and (body["window_id"] is None or _int(body["window_id"])) and _word_or_none(body["reason"]) \
        and all(body[k] is None or _number(body[k]) for k in ("from_x", "to_x"))


UNIT_PHASES = ("arrived", "acted")  # C3 unit_state's phase


def _unit_state_ok(body):
    """A C3 unit_state without v and type."""
    return isinstance(body, dict) and set(body) == {"behavior_id", "phase", "at_ms", "point"} \
        and _id64(body["behavior_id"]) and body["phase"] in UNIT_PHASES and _int(body["at_ms"]) and body["at_ms"] >= 0 \
        and isinstance(body["point"], list) and len(body["point"]) == 2 and all(_finite(v) for v in body["point"])


def _key(value):
    """A chain key, pool key or clip name."""
    return isinstance(value, str) and 0 < len(value.encode()) <= 128


def _table(value, limit, ok):
    return isinstance(value, dict) and len(value) <= limit and all(_key(k) and ok(v) for k, v in value.items())


def _pool_ok(rows):
    return isinstance(rows, list) and 1 <= len(rows) <= 64 and all(
        isinstance(r, dict) and set(r) == {"clip", "weight"} and _key(r["clip"]) and type(r["weight"]) is int
        and 1 <= r["weight"] <= 100000 for r in rows) and len({r["clip"] for r in rows}) == len(rows)


def _motion_prefs_ok(body):
    """{character_id, action_switches, motion_overrides}: the action switch table and the motion overrides, within
    the renderer's size limits."""
    if not isinstance(body, dict) or set(body) != {"character_id", "action_switches", "motion_overrides"}:
        return False
    o = body["motion_overrides"]
    is_bool = lambda v: isinstance(v, bool)  # noqa: E731
    return _id64(body["character_id"]) and _table(body["action_switches"], 192, is_bool) \
        and isinstance(o, dict) and set(o) == {"chains", "pools", "blend_in"} and _table(o["chains"], 512, is_bool) \
        and _table(o["pools"], 64, _pool_ok) and _table(o["blend_in"], 512, lambda v: isinstance(v, (int, float))
                                                        and not isinstance(v, bool) and 0 <= v <= 2)


MAX_COORDINATE = 100000  # C3's bound on a global point
SCENE_WINDOWS, SCENE_POINTED, SCENE_SEGMENTS = 16, 4, 8
SCENE_KEYS = {"display_id", "y_down", "play", "body", "visual", "her", "attached_visible", "window_drag", "front", "windows",
              "pointed"}
WINDOW_KEYS = {"window_id", "generation", "display_id", "order", "frame", "edges"}


def _finite(value, bound=MAX_COORDINATE):
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value) and abs(value) <= bound


def _id31(value):
    return type(value) is int and 0 < value < 2**31


def _fraction(value):
    return _finite(value, 1) and value >= 0


def _box_ok(box):
    return isinstance(box, dict) and set(box) == {"x", "y", "w", "h"} and all(_finite(v) for v in box.values()) \
        and box["w"] > 0 and box["h"] > 0


def _edges_ok(edges):
    return isinstance(edges, list) and len(edges) <= 3 and all(
        isinstance(e, dict) and set(e) == {"side", "segments"} and e["side"] in ("top", "left", "right")
        and isinstance(e["segments"], list) and len(e["segments"]) <= SCENE_SEGMENTS
        and all(isinstance(g, list) and len(g) == 2 and all(_finite(v) for v in g) and g[0] <= g[1]
                for g in e["segments"]) for e in edges)


def _windows_ok(windows, most):
    return isinstance(windows, list) and len(windows) <= most and all(
        isinstance(w, dict) and set(w) == WINDOW_KEYS and _id31(w["window_id"]) and _id31(w["generation"])
        and type(w["display_id"]) is int and 0 <= w["display_id"] < 2**32
        and type(w["order"]) is int and 0 <= w["order"] < 2**31 and _box_ok(w["frame"]) and _edges_ok(w["edges"])
        for w in windows)


def _scene_ok(scene):
    """A POST /behavior/window_scene `scene`: null, or the observation observation/window_scene.py reads; `pointed`,
    the windows her annotations are on outside `windows`, only the guide reads."""
    if scene is None:
        return True
    if not isinstance(scene, dict) or set(scene) != SCENE_KEYS:
        return False
    front = scene["front"]
    return (scene["display_id"] is None or type(scene["display_id"]) is int and 0 <= scene["display_id"] < 2**32) \
        and all(isinstance(scene[k], bool) for k in ("y_down", "play", "window_drag")) \
        and _box_ok(scene["body"]) and _box_ok(scene["visual"]) \
        and scene["her"] in ("free", "dragging", "dropped", "attached") \
        and (scene["attached_visible"] is None or _fraction(scene["attached_visible"])) \
        and (front is None or isinstance(front, dict) and set(front) == {"window_id", "generation", "fraction"}
             and _id31(front["window_id"]) and _id31(front["generation"]) and _fraction(front["fraction"])) \
        and _windows_ok(scene["windows"], SCENE_WINDOWS) and _windows_ok(scene["pointed"], SCENE_POINTED)


class CharacterMixin:
    def _character(self, body):
        cid = body.get("id") if isinstance(body, dict) else None
        try:
            if not isinstance(cid, str):
                raise ValueError(cid)
            changed = self.server.set_character(cid)
        except ValueError:
            return self._json(400, {"error": "unknown_character"})
        if changed is None:
            return self._json(409, {"error": "switching"})
        return self._json(200, {"id": cid, "changed": changed})

    def _switch(self, path, body):
        """POST /character/prepare {id}, /character/commit and /character/abort {switch_id}."""
        if path == "/character/prepare":
            cid = body.get("id") if isinstance(body, dict) else None
            if not isinstance(cid, str):
                return self._json(400, {"error": "unknown_character"})
            return self._json(*self.server.prepare_switch(cid))
        switch_id = body.get("switch_id") if isinstance(body, dict) else None
        switch_id = switch_id if isinstance(switch_id, str) else None  # anything else is an unknown switch
        step = self.server.commit_switch if path == "/character/commit" else self.server.abort_switch
        return self._json(*step(switch_id))

    def _character_state_history(self, query):
        if self.server.state is None:
            return self._json(503, {"error": "no_state"})
        try:
            since = float(query["since"][0]) if "since" in query else None
        except ValueError:
            return self._json(400, {"error": "invalid_since"})
        try:
            limit = int(query.get("limit", ["1000"])[0])
            if not 1 <= limit <= 5000:
                raise ValueError(limit)
        except ValueError:
            return self._json(400, {"error": "invalid_limit"})
        return self._json(200, {"items": self.server.state.history(since, limit)})

    def _avatar_put(self):
        """PUT /avatar/visibility {visible, reason}:Companion's word on whether the character is shown."""
        body = self.body_or_none()
        visible, reason = (body.get("visible"), body.get("reason")) if isinstance(body, dict) else (None, None)
        if not isinstance(visible, bool) or not (reason is None or isinstance(reason, str)
                                                 and len(reason.encode()) <= 64):
            return self._json(400, {"error": "invalid_payload"})
        self._json(200, self.server.set_avatar(visible, reason))

    def _state_switch_put(self):
        """PUT /character/state/switch {affects_behavior}:off, her state is still recorded but changes nothing
        she does or says; kept in memory only."""
        body = self.body_or_none()
        if not isinstance(body, dict) or set(body) != {"affects_behavior"} \
                or not isinstance(body["affects_behavior"], bool):
            return self._json(400, {"error": "invalid_payload"})
        self.server.state_affects = body["affects_behavior"]
        self._json(200, {"affects_behavior": self.server.state_affects})

    def _behavior_receipt(self, body):
        """POST /behavior/receipts: the avatar host's execution receipt, forwarded by the Companion."""
        if not isinstance(body, dict) or c1.check_message({**body, "event": "receipt"}):
            return self._json(400, {"error": "invalid_receipt"})
        applied, why = self.server.spatial.receipt(body)
        linkage = self.server.spatial.receipt_trace(body["behavior_id"]) if applied else None
        if linkage is not None:
            from daemon.tracing import trace_error
            trace_id, turn_id, behavior_type, epoch = linkage
            with self.server.spatial._lock:
                record = self.server.spatial.records.get(body["behavior_id"])
                dispatched = record.get("dispatched") if record is not None else None
            with self.server._write_lock:
                if not self.server.resetting and epoch == self.server._trace_epoch():
                    self.server._trace("behavior.receipt", trace_id, turn_id=turn_id, causation_id=dispatched,
                        turn_generation=None if turn_id is None else body["turn_generation"],
                        attrs={"behavior_id": body["behavior_id"], "behavior_type": behavior_type, "phase": body["phase"],
                               "reason": trace_error(body.get("reason")),
                               **({"detail": body["detail"] if body["detail"] in c1.BODY_BLOCKS + c1.NO_ROOM_DETAILS
                                   else trace_error(body["detail"])} if "detail" in body else {})})
        self._json(200, {"applied": applied, "why": why})

    def _body_state(self, body):
        """POST /behavior/body_state: who holds her body and where she can go, forwarded by the Companion; one that
        says something new is a motion-lane input."""
        if not _body_state_ok(body):
            return self._json(400, {"error": "invalid_body_state"})
        with self.server._write_lock:
            self.server.spatial.body_report(body, traced=not self.server.resetting)
        self._no_content()

    def _body_action(self, body):
        """POST /behavior/body_action: an action the renderer core started, ended or refused on its own, traced as
        received in its behavior's trace when it names one agentd sent."""
        if not _body_action_ok(body):
            return self._json(400, {"error": "invalid_body_action"})
        from traces.trace_store import new_trace_id
        spatial = self.server.spatial
        linkage = spatial.receipt_trace(body["behavior_id"]) if body["behavior_id"] is not None else None
        with self.server._write_lock:
            if not self.server.resetting:
                with spatial._lock:
                    trace_id, cause = new_trace_id(), None
                    if linkage is not None and linkage[3] == self.server._trace_epoch():
                        record = spatial.records.get(body["behavior_id"])
                        trace_id, cause = linkage[0], record.get("dispatched") if record is not None else None
                    self.server.motion_lane.write("motion.core", trace_id, cause, dict(body))
        spatial.window_scene.body_action(body["kind"], body["phase"], body["window_id"], body["reason"])
        self._no_content()

    def _unit_state(self, body):
        """POST /behavior/unit_states: where the renderer's unit of a dispatch_unit stands, forwarded by the Companion."""
        if not _unit_state_ok(body):
            return self._json(400, {"error": "invalid_unit_state"})
        applied, why = self.server.spatial.unit_state(body)
        self._json(200, {"applied": applied, "why": why})

    def _motion_state(self, body):
        """POST /behavior/motion_state: the renderer's clip boundary, forwarded by the Companion."""
        if not _motion_state_ok(body):
            return self._json(400, {"error": "invalid_motion_state"})
        spatial = self.server.spatial
        spatial.motion_state(body)
        seconds = spatial.clip_played(body)
        if body["phase"] == "started":
            self._motion_traced("motion.started", body["behavior_id"], body["clip"])
        elif seconds is not None:
            self._motion_traced("motion.ended", body["behavior_id"], body["clip"], round(seconds * 1000))
        attention = self.server.attention
        if attention is not None:  # the daily brief's rollup: her stance between clip boundaries, each clip played
            now = spatial.clock()
            attention.her(now, spatial.stance())
            if seconds is not None:
                attention.clip(now, body["clip"], seconds)
        self._no_content()

    def _motion_traced(self, kind, behavior_id, clip, duration_ms=None):
        """motion.started or motion.ended (with the clip's length), which the daily brief counts: in its behavior's
        trace after its dispatch, a clip of no behavior or of one from a forgotten trace in a trace of its own."""
        from traces.trace_store import new_trace_id
        spatial = self.server.spatial
        linkage = spatial.receipt_trace(behavior_id) if behavior_id is not None else None
        with self.server._write_lock:
            if self.server.resetting:
                return
            trace_id, cause = new_trace_id(), None
            if linkage is not None and linkage[3] == self.server._trace_epoch():
                with spatial._lock:
                    record = spatial.records.get(behavior_id)
                    trace_id, cause = linkage[0], record.get("dispatched") if record is not None else None
            self.server._trace(kind, trace_id, causation_id=cause, attrs={"behavior_id": behavior_id, "clip": clip},
                               **({} if duration_ms is None else {"duration_ms": duration_ms}))

    def _behavior_window_scene(self, body):
        """POST /behavior/window_scene {session, seq, scene}: the Companion's observation of the windows around her,
        answered with what she does among them (observation/window_scene.py). seq increases within one session, the
        Companion process that sends it."""
        if not isinstance(body, dict) or set(body) != {"session", "seq", "scene"} or type(body["seq"]) is not int \
                or not 0 <= body["seq"] < 2**53 or not isinstance(body["session"], str) \
                or not 0 < len(body["session"]) <= 64 or not _scene_ok(body["scene"]):
            return self._json(400, {"error": "invalid_scene"})
        reply = self.server.spatial.window_scene.post(body["seq"], body["scene"], body["session"])
        if reply is None:
            self._error_recorded = True  # a late request the client gave up on is an expected race
            return self._json(409, {"error": "stale_seq"})
        self._json(200, reply)

    def _behavior_user_play(self, body):
        """POST /behavior/user_play {playing}: the Companion asks the renderer for the user's own play, or none is asked
        for or plays any more; her body behaviors give way to it until then."""
        if not isinstance(body, dict) or set(body) != {"playing"} or not isinstance(body["playing"], bool):
            return self._json(400, {"error": "invalid_payload"})
        self.server.spatial.user_play(body["playing"])
        self._no_content()

    def _context_panel(self, body):
        """POST /context/panel {panel, open, side}: a panel of the shell's opened, closed or settled on the screen side
        `side` of her; Spatial decides whether she looks toward it."""
        if not (isinstance(body, dict) and set(body) == {"panel", "open", "side"} and _key(body["panel"])
                and isinstance(body["open"], bool) and body["side"] in ("left", "right")):
            return self._json(400, {"error": "invalid_panel"})
        self.server.spatial.panel(body["panel"], body["open"], body["side"])
        self._no_content()

    def _annotations_gone(self, body):
        """POST /annotations/gone {id, reason}: the shell took one of her annotations down; removed is whether it was
        still hers."""
        if not (isinstance(body, dict) and set(body) == {"id", "reason"} and isinstance(body["id"], str)
                and 0 < len(body["id"]) <= 64 and body["reason"] in ("user", "window_gone", "overlay_lost")):
            return self._json(400, {"error": "invalid_payload"})
        self._json(200, {"removed": self.server.guide.gone(body["id"], body["reason"])})

    def _annotations_pressed(self, body):
        """POST /annotations/pressed {id}: the user pressed inside the box annotation id, the click going on to the app
        under it; waited is whether a desktop_wait_user heard it."""
        if not (isinstance(body, dict) and set(body) == {"id"} and isinstance(body["id"], str) and 0 < len(body["id"]) <= 64):
            return self._json(400, {"error": "invalid_payload"})
        self._json(200, {"waited": self.server.guide.pressed(body["id"])})

    def _motion_prefs_put(self):
        """PUT /behavior/motion_prefs: the current character's action switches and motion overrides as the
        Companion's config.json keeps them; her chooser holds them until the next character switch."""
        body = self.body_or_none()
        if not _motion_prefs_ok(body):
            return self._json(400, {"error": "invalid_motion_prefs"})
        with self.server._switch_lock:  # a commit swaps her chooser under it
            if body["character_id"] != self.server.character:
                return self._json(409, {"error": "character_changed"})
            reply = self.server.spatial.set_motion_prefs(body["action_switches"], body["motion_overrides"])
        if reply is None:
            return self._json(409, {"error": "no_motion"})
        self._json(200, {"character_id": body["character_id"], **reply})

    def _record(self, body):
        """POST /interaction/record {kind}: one touch of hers or greeting for the daily brief, forwarded by the Companion."""
        if not isinstance(body, dict) or set(body) != {"kind"} or body["kind"] not in COUNTED:
            return self._json(400, {"error": "invalid_payload"})
        if self.server.desk is None:
            return self._json(503, {"error": "no_desk_log"})
        self.server.desk.count(body["kind"])
        self._no_content()

    def _greeting(self, body):
        """POST /character/greeting {}: her opening line once the first-run guide is done, sent by the Companion after
        her greeting motion; a line she starts counts as a greeting in the daily brief."""
        status, reply = self.server.greet()
        if status == 202 and self.server.desk is not None:
            self.server.desk.count("greet")
        self._json(status, reply)
