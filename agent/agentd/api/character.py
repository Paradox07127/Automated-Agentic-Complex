from contextlib import contextmanager
import json
from urllib.parse import parse_qs, urlparse

import c1
from character_library import PackageError, package_failure
from motion.edits import NotStored, changed_links


def _segments_ok(scene):
    return all(a <= b for w in scene["windows"] + scene["pointed"] for e in w["edges"] for a, b in e["segments"])


class CharacterMixin:
    def _character(self, body):
        cid = body["id"]
        try:
            changed = self.server.set_character(cid)
        except (ValueError, FileNotFoundError) as error:
            if not self.server.characters.registered(cid):
                return self.json(400, {"error": "unknown_character"})
            code, detail = package_failure(error)
            if not isinstance(error, PackageError):
                code = "missing_or_escaping_file" if isinstance(error, FileNotFoundError) else "invalid_persona_or_lore"
            return self.json(400, {"error": code, **({"detail": detail} if detail else {})})
        return self.json(200, {"id": cid, "changed": changed})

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
        self.json(200, self.server.set_avatar(body["visible"], body.get("reason")))

    def _state_switch_put(self):
        self.server.state_affects = self.body()["affects_behavior"]
        self.json(200, {"affects_behavior": self.server.state_affects})

    def _behavior_receipt(self, body):
        phase, reason = body["phase"], body.get("reason")
        if phase in c1.PHASE_REASONS and reason not in c1.PHASE_REASONS[phase] \
                or reason in ("connection_lost", "user_play") and phase != "cancelled":
            return self.json(400, {"error": "invalid_receipt"})
        applied, why = self.server.spatial.receipt(body)
        if applied:
            from daemon.tracing import trace_error
            with self.server._write_lock:
                link = self.server.spatial.trace_link(body["behavior_id"], self.server._trace_epoch())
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
        with self.server._write_lock:
            self.server.spatial.body_report(body)
        self._no_content()

    def _body_action(self, body):
        from traces.trace_store import new_trace_id
        spatial = self.server.spatial
        with self.server._write_lock:
            with spatial._lock:
                link = spatial.trace_link(body["behavior_id"], self.server._trace_epoch()) \
                    if body["behavior_id"] is not None else None
                trace_id, cause = link[:2] if link is not None else (new_trace_id(), None)
                self.server.motion_lane.write("motion.core", trace_id, cause, dict(body))
        spatial.body_action(body)
        self._no_content()

    def _unit_state(self, body):
        applied, why = self.server.spatial.unit_state(body)
        self.json(200, {"applied": applied, "why": why})

    def _motion_state(self, body):
        users = body["origin"] == "user"
        if body["origin"] == ("agent" if body["behavior_id"] is None else "user") \
                or body["phase"] not in (c1.USER_PHASES if users else c1.MOTION_STATE_PHASES):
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
        from traces.trace_store import new_trace_id
        with self.server._write_lock:
            link = self.server.spatial.trace_link(behavior_id, self.server._trace_epoch()) \
                if behavior_id is not None else None
            trace_id, cause = link[:2] if link is not None else (new_trace_id(), None)
            self.server._trace(kind, trace_id, causation_id=cause, attrs={"behavior_id": behavior_id, "clip": clip},
                               **({} if duration_ms is None else {"duration_ms": duration_ms}))

    def _behavior_window_scene(self, body):
        if body["scene"] is not None and not _segments_ok(body["scene"]):
            return self.json(400, {"error": "invalid_scene"})
        reply = self.server.spatial.window_scene.post(body["seq"], body["scene"], body["session"])
        if reply is None:
            self._error_recorded = True
            return self.json(409, {"error": "stale_seq"})
        self.json(200, reply)

    def _behavior_user_play(self, body):
        self.server.spatial.user_play(body["playing"])
        self._no_content()

    def _context_panel(self, body):
        self.server.spatial.panel(body["panel"], body["open"], body["side"])
        self._no_content()

    def _annotations_gone(self, body):
        self.json(200, {"removed": self.server.guide.gone(body["id"], body["reason"])})

    def _annotations_pressed(self, body):
        self.json(200, {"waited": self.server.guide.pressed(body["id"])})

    def _motion_edits_get(self):
        """?character_id=<the character the shell shows>"""
        [character] = parse_qs(urlparse(self.path).query).get("character_id") or [""]
        with self._her_motions(character) as spatial:
            if spatial is not None:
                self._motion_edits(character, spatial, [])

    def _motion_edits_put(self):
        body = self.body()
        character, edits = body["character_id"], self.server.motion_edits
        with self._her_motions(character) as spatial:
            if spatial is None:
                return
            pack = spatial.chooser.pack
            known = {r["id"] for r in pack.actions} | pack.rules.keys()
            if any(not on and i not in known for i, on in body.get("switches", {}).items()):
                return self.json(400, {"error": "unknown_action"})
            if "chain" in body:
                package = self.server.characters.package(character)
                if body["chain"]["package_key"] != package.key_text:
                    return self.json(409, {"error": "stale"})
                try:
                    links = body["chain"].get("links", edits.links(character))
                    if body["chain"]["edits"]:
                        links = changed_links(package, links, body["chain"]["edits"])
                except PackageError as error:
                    return self.json(409, {"error": "chain_refused", "detail": json.dumps(error.problems, ensure_ascii=False)})
                edits.put_links(character, links)
                spatial.reload_motion(self.server.motion_chooser(character))
            adjusted = []
            if "switches" in body:
                adjusted += [{"kind": "switch", "key": a["id"], "reason": a["reason"]}
                             for a in edits.put_switches(character, spatial, body["switches"])]
            if "motion_overrides" in body:
                adjusted += edits.put_overrides(character, spatial, body["motion_overrides"])
            self._motion_edits(character, spatial, adjusted)

    def _motion_edits(self, character, spatial, adjusted):
        chooser, edits = spatial.chooser, self.server.motion_edits
        self.json(200, {"character_id": character, "switches": chooser.switches, "adjusted": adjusted,
                        "motion_overrides": edits.overrides(character, chooser.pack), "links": chooser.pack.links,
                        "chain_links": edits.links(character),
                        "clips": {r["id"]: r.get("clips") or [] for r in chooser.pack.actions},
                        "durations": chooser.pack.durations, "titles": self.server.characters.motion_titles(character)})

    @contextmanager
    def _her_motions(self, character):
        """Spatial while character is current and has motions, else None after the 409. A change her file does not take ends in a 500."""
        with self.server._switch_lock:  # a switch swaps her chooser under it
            error = "character_changed" if character != self.server.character else \
                "no_motion" if self.server.spatial.chooser is None else None
            if error is not None:
                self.json(409, {"error": error})
            try:
                yield None if error is not None else self.server.spatial
            except NotStored as failure:
                self.json(500, {"error": "not_stored", "detail": str(failure)})

    def _record(self, body):
        if self.server.desk is None:
            return self.json(503, {"error": "no_desk_log"})
        self.server.desk.count(body["kind"])
        self._no_content()

    def _greeting(self, body):
        self.server.spatial.motion({"kind": "event", "key": "user.greet"})
        self.json(200, {"ok": True})
