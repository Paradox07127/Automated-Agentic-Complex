from urllib.parse import parse_qs, urlparse

import c1
from infra.numbers import finite_number


def _id64(value):
    return 0 < len(value.encode()) <= 64


def _word_or_none(value):
    return value is None or value != ""


def _key(value):
    """A chain key, pool key or clip name."""
    return 0 < len(value.encode()) <= 128


# The _ok functions check only what the request schemas do not say.
def _motion_prefs_ok(body):
    o = body["motion_overrides"]
    return all(len(table) <= most and all(map(_key, table)) for table, most in (
        (body["action_switches"], 192), (o["chains"], 512), (o["pools"], 64), (o["blend_in"], 512))) \
        and all(1 <= len(rows) <= 64 and len({r["clip"] for r in rows}) == len(rows)
                and all(_key(r["clip"]) and 1 <= r["weight"] <= 100000 for r in rows) for rows in o["pools"].values()) \
        and all(finite_number(v) and 0 <= v <= 2 for v in o["blend_in"].values())


MAX_COORDINATE = 100000  # C3's bound on a global point


def _fraction(value):
    return finite_number(value, 1) and value >= 0


def _box_ok(box):
    return all(finite_number(v, MAX_COORDINATE) for v in box.values()) and box["w"] > 0 and box["h"] > 0


def _window_ok(window):
    return all(0 < window[k] < 2**31 for k in ("window_id", "generation")) and 0 <= window["display_id"] < 2**32 \
        and 0 <= window["order"] < 2**31 and _box_ok(window["frame"]) and len(window["edges"]) <= 3 \
        and all(len(e["segments"]) <= 8 and all(
            len(g) == 2 and all(finite_number(v, MAX_COORDINATE) for v in g) and g[0] <= g[1] for g in e["segments"])
            for e in window["edges"])


def _scene_ok(scene):
    front = scene["front"]
    return (scene["display_id"] is None or 0 <= scene["display_id"] < 2**32) \
        and _box_ok(scene["body"]) and _box_ok(scene["visual"]) \
        and (scene["attached_visible"] is None or _fraction(scene["attached_visible"])) \
        and (front is None or 0 < front["window_id"] < 2**31 and 0 < front["generation"] < 2**31
             and _fraction(front["fraction"])) \
        and len(scene["windows"]) <= 16 and len(scene["pointed"]) <= 4 \
        and all(map(_window_ok, scene["windows"] + scene["pointed"]))


class CharacterMixin:
    def _character(self, body):
        cid = body["id"]
        try:
            changed = self.server.set_character(cid)
        except ValueError:
            return self.json(400, {"error": "unknown_character"})
        if changed is None:
            return self.json(409, {"error": "switching"})
        return self.json(200, {"id": cid, "changed": changed})

    def _switch(self, body):
        path = urlparse(self.path).path
        if path == "/character/prepare":
            return self.json(*self.server.prepare_switch(body["id"]))
        step = self.server.commit_switch if path == "/character/commit" else self.server.abort_switch
        return self.json(*step(body["switch_id"]))

    def _character_state_history(self):
        query = parse_qs(urlparse(self.path).query)
        if self.server.state is None:
            return self.json(503, {"error": "no_state"})
        try:
            since = float(query["since"][0]) if "since" in query else None
        except ValueError:
            return self.json(400, {"error": "invalid_since"})
        try:
            limit = int(query.get("limit", ["1000"])[0])
            if not 1 <= limit <= 5000:
                raise ValueError(limit)
        except ValueError:
            return self.json(400, {"error": "invalid_limit"})
        return self.json(200, {"items": self.server.state.history(since, limit)})

    def _avatar_put(self):
        body = self.body()
        visible, reason = body["visible"], body.get("reason")
        if reason is not None and len(reason.encode()) > 64:
            return self.json(400, {"error": "invalid_payload"})
        self.json(200, self.server.set_avatar(visible, reason))

    def _state_switch_put(self):
        """Off, her state is still recorded but changes nothing she does or says; kept in memory only."""
        self.server.state_affects = self.body()["affects_behavior"]
        self.json(200, {"affects_behavior": self.server.state_affects})

    def _behavior_receipt(self, body):
        phase, reason = body["phase"], body.get("reason")
        if "" in (reason, body.get("detail")) or phase in c1.PHASE_REASONS and reason not in c1.PHASE_REASONS[phase] \
                or reason in ("connection_lost", "user_play") and phase != "cancelled":
            return self.json(400, {"error": "invalid_receipt"})
        applied, why = self.server.spatial.receipt(body)
        if applied:
            from daemon.tracing import trace_error
            with self.server._write_lock:
                link = None if self.server.resetting \
                    else self.server.spatial.trace_link(body["behavior_id"], self.server._trace_epoch())
                if link is not None:
                    trace_id, dispatched, turn_id, behavior_type = link
                    self.server._trace("behavior.receipt", trace_id, turn_id=turn_id, causation_id=dispatched,
                        turn_generation=None if turn_id is None else body["turn_generation"],
                        attrs={"behavior_id": body["behavior_id"], "behavior_type": behavior_type, "phase": body["phase"],
                               "reason": trace_error(body.get("reason")),
                               **({"detail": body["detail"] if body["detail"] in c1.BODY_BLOCKS + c1.NO_ROOM_DETAILS
                                   else trace_error(body["detail"])} if "detail" in body else {})})
        self.json(200, {"applied": applied, "why": why})

    def _body_state(self, body):
        places = body["places"]
        if body["rev"] < 0 or body["at_ms"] < 0 or not finite_number(body.get("facing_yaw", 0)) \
                or not all(_word_or_none(p["why"]) for p in places["window_tops"] + places["edges"]) \
                or not all(map(finite_number, places["walk"].values())):
            return self.json(400, {"error": "invalid_body_state"})
        with self.server._write_lock:
            self.server.spatial.body_report(body, traced=not self.server.resetting)
        self._no_content()

    def _body_action(self, body):
        if body["at_ms"] < 0 or body["behavior_id"] is not None and not _id64(body["behavior_id"]) \
                or not _word_or_none(body["reason"]) \
                or not all(body[k] is None or finite_number(body[k]) for k in ("from_x", "to_x")):
            return self.json(400, {"error": "invalid_body_action"})
        from traces.trace_store import new_trace_id
        spatial = self.server.spatial
        with self.server._write_lock:
            if not self.server.resetting:
                with spatial._lock:
                    link = spatial.trace_link(body["behavior_id"], self.server._trace_epoch()) \
                        if body["behavior_id"] is not None else None
                    trace_id, cause = link[:2] if link is not None else (new_trace_id(), None)
                    self.server.motion_lane.write("motion.core", trace_id, cause, dict(body))
        spatial.window_scene.body_action(body["kind"], body["phase"], body["window_id"], body["reason"])
        self._no_content()

    def _unit_state(self, body):
        if not _id64(body["behavior_id"]) or body["at_ms"] < 0 or len(body["point"]) != 2 \
                or not all(finite_number(v, MAX_COORDINATE) for v in body["point"]):
            return self.json(400, {"error": "invalid_unit_state"})
        applied, why = self.server.spatial.unit_state(body)
        self.json(200, {"applied": applied, "why": why})

    def _motion_state(self, body):
        behavior_id, users = body["behavior_id"], body["origin"] == "user"
        if not (body["origin"] != "agent" if behavior_id is None else _id64(behavior_id) and not users) \
                or body["phase"] not in (c1.USER_PHASES if users else c1.MOTION_STATE_PHASES) \
                or not _id64(body["clip"]):
            return self.json(400, {"error": "invalid_motion_state"})
        spatial = self.server.spatial
        spatial.motion_state(body)
        seconds = spatial.clip_played(body)
        if body["phase"] == "started":
            self._motion_traced("motion.started", body["behavior_id"], body["clip"])
        elif seconds is not None:
            self._motion_traced("motion.ended", body["behavior_id"], body["clip"], round(seconds * 1000))
        tally = self.server.tally
        if tally is not None:
            now = spatial.clock()
            tally.her(now, spatial.stance())
            if seconds is not None:
                tally.clip(now, body["clip"], seconds)
        self._no_content()

    def _motion_traced(self, kind, behavior_id, clip, duration_ms=None):
        """What the daily brief counts; a clip of no known behavior gets a trace of its own."""
        from traces.trace_store import new_trace_id
        with self.server._write_lock:
            if self.server.resetting:
                return
            link = self.server.spatial.trace_link(behavior_id, self.server._trace_epoch()) \
                if behavior_id is not None else None
            trace_id, cause = link[:2] if link is not None else (new_trace_id(), None)
            self.server._trace(kind, trace_id, causation_id=cause, attrs={"behavior_id": behavior_id, "clip": clip},
                               **({} if duration_ms is None else {"duration_ms": duration_ms}))

    def _behavior_window_scene(self, body):
        if not 0 <= body["seq"] < 2**53 or not 0 < len(body["session"]) <= 64 \
                or body["scene"] is not None and not _scene_ok(body["scene"]):
            return self.json(400, {"error": "invalid_scene"})
        reply = self.server.spatial.window_scene.post(body["seq"], body["scene"], body["session"])
        if reply is None:
            self._error_recorded = True  # a late request the client gave up on is an expected race
            return self.json(409, {"error": "stale_seq"})
        self.json(200, reply)

    def _behavior_user_play(self, body):
        self.server.spatial.user_play(body["playing"])
        self._no_content()

    def _context_panel(self, body):
        if not _key(body["panel"]):
            return self.json(400, {"error": "invalid_panel"})
        self.server.spatial.panel(body["panel"], body["open"], body["side"])
        self._no_content()

    def _annotations_gone(self, body):
        if not 0 < len(body["id"]) <= 64:
            return self.json(400, {"error": "invalid_payload"})
        self.json(200, {"removed": self.server.guide.gone(body["id"], body["reason"])})

    def _annotations_pressed(self, body):
        if not 0 < len(body["id"]) <= 64:
            return self.json(400, {"error": "invalid_payload"})
        self.json(200, {"waited": self.server.guide.pressed(body["id"])})

    def _motion_prefs_put(self):
        body = self.body()
        if not _motion_prefs_ok(body):
            return self.json(400, {"error": "invalid_motion_prefs"})
        with self.server._switch_lock:  # a commit swaps her chooser under it
            if body["character_id"] != self.server.character:
                return self.json(409, {"error": "character_changed"})
            reply = self.server.spatial.set_motion_prefs(body["action_switches"], body["motion_overrides"])
        if reply is None:
            return self.json(409, {"error": "no_motion"})
        self.json(200, {"character_id": body["character_id"], **reply})

    def _record(self, body):
        if self.server.desk is None:
            return self.json(503, {"error": "no_desk_log"})
        self.server.desk.count(body["kind"])
        self._no_content()

    def _greeting(self, body):
        status, reply = self.server.greet()
        if status == 202 and self.server.desk is not None:
            self.server.desk.count("greet")
        self.json(status, reply)
