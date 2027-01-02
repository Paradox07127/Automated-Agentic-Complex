from contextlib import contextmanager, suppress
import json
import logging
import os

import c1
from character.binding import given_names
from character.looks import package_appearances
from character.pack_rows import emotions, listed
from character.stickers import file_picture
from character_library import DAMAGE, PackageError, package_failure, read_json
from infra import plugins
from infra.platform import plain_path
from motion.edits import NotStored, changed_links
from personal.rituals import SPRAYED_ENOUGH


def _segments_ok(scene):
    return all(a <= b for w in scene["windows"] + scene["pointed"] for e in w["edges"] for a, b in e["segments"])


DANCED = {"started": "running", "interrupted": "cancelled"}  # the phases programs hear, as those of a behavior
UNREAD = (*DAMAGE, OSError)
LOG = logging.getLogger(__name__)


def _folder_size(folder):
    size = 0
    for at, _, names in os.walk(folder):
        for name in names:
            with suppress(OSError): size += os.stat(os.path.join(at, name)).st_size  # an import may be moving it
    return size


def _overlay(package):
    return plain_path(package.overlay) if package.has_overlay() else None


def _art(package, kind):
    ref = package.components.get("ui", {}).get(kind)
    return None if ref is None else _picture(package, ref)


def _picture(package, ref):
    """Where the bytes of a picture are; mark: the file's size and mtime in ns, which another file under its name does not have."""
    file, offset, size = package.resolve(ref).span()
    stat = file.stat()
    return dict(file=plain_path(file), offset=offset, size=size, mark=f"{stat.st_size}-{stat.st_mtime_ns}")


def _outfits(library, package):
    """Her live outfit records; folder: whether the mod folder is kept."""
    records = [e for e in library.read_imports(package.id, "outfit")["imports"] if e["removed_at"] is None]
    kept = library.imports_dir(package.id) / "outfit"
    return [dict(id=e["appearance"], name=e["name"], created_at=e["created_at"],
                 folder=(kept / e["appearance"].removeprefix("mod_")).is_dir()) for e in records]


def _presentation(package):
    return read_json(package.resolve(package.native_entry["presentation"])) if package.render_enabled else {}


def _expressions(package):
    """The emotion poses her face can show."""
    if not listed(_presentation(package), "animation", "expression-availability.json"): return []
    poses = read_json(package.root / "animation/expression-availability.json").get("poses") or []
    return [dict(id=pose, name=emotion) for pose, emotion in emotions(poses).items()]


def _listed(library, row, package, refusal, stickers_store=None):
    """One character of GET /characters."""
    base = dict({key: row[key] for key in ("id", "version", "package", "worn_by") if key in row}, name=row.get("name") or row["id"], installed_at=None)
    with suppress(OSError): base["installed_at"] = (library.root / row["package"]).stat().st_mtime_ns // 10**6
    if package is None: return dict(base, unreadable={key: value for key, value in refusal.items() if key != "id"},
                                    own_model=library.import_index(row["id"], "model").exists())
    model, *stay = [_folder_size(library.imports_dir(package.id) / kind) for kind in ("model", "outfit", "motion", "voice-refs", "stickers")]
    entry = dict(base | package.row(library.root), en=package.document["display"]["name"].get("en", ""), voice=package.voice_enabled,
                 overlay=_overlay(package), bytes=package.size() + model + sum(stay), kept_bytes=sum(stay), origin=package.document.get("origin"),
                 warnings={}, art={})

    def part(name, read, otherwise):
        """What cannot be read is left out: the character stays listed."""
        try: return read()
        except UNREAD as error:
            LOG.warning("%s: %s not read: %r", package.id, name, error)
            return otherwise
    entry["appearances"] = part("appearances", lambda: package_appearances(_presentation(package)), [])
    entry["expressions"] = part("expressions", lambda: _expressions(package), [])
    entry["imports"] = part("imports", lambda: dict(zip(("outfits", "motions"), library.import_counts(package))), None)
    entry["outfits"] = part("outfits", lambda: _outfits(library, package), [])
    for kind in ("head", "portrait", "card"):
        if art := part(kind, lambda: _art(package, kind), None): entry["art"][kind] = art
    entry["stickers"], entry["fan_stickers"] = {}, []

    def sticker(one):
        if one.get("source") in ("user", "shared"):
            entry["stickers"][one["name"]] = file_picture(one["path"])
        else:
            entry["stickers"][one["name"]] = _picture(package, one)
        if one.get("fan"): entry["fan_stickers"].append(one["name"])
    rows = part("stickers", (lambda: stickers_store.for_character(package, fan=True)) if stickers_store is not None else package.stickers, [])
    for one in rows: part("sticker", lambda: sticker(one), None)
    for path in (package.root / "provenance").glob("outfit-*.json"):
        entry["warnings"][path.name.removeprefix("outfit-").removesuffix(".json")] = part(path.name, lambda: read_json(path).get("warnings", []), [])
    return entry


def _preview(package):
    """What the stage of a page plays of package: the actor archive's clips, each with the first playable action that lists it."""
    if not package.render_enabled: raise PackageError("preview_pack_load_failed: a text-only package")
    pack = read_json(package.resolve(package.native_entry["presentation"]))
    actions = {}
    for section in ("animation", "interaction"):
        if not listed(pack, section, "actions.json"): continue
        for action in read_json(package.root / section / "actions.json")["actions"]:
            if "unavailable_reason" in action or action.get("section") == "move": continue
            for clip in action.get("clips") or (): actions.setdefault(clip, action["id"])
    archive = read_json(package.resolve(package.native_entry["actor_archive"]))
    return dict(package=plain_path(package.path), overlay=_overlay(package), vulkan_frame=package.vulkan_frame,
                clips=[dict(clip=row["name"], action=actions.get(row["name"])) for row in archive["clips"] if "length" in row])


class CharacterMixin:
    def _characters_get(self):
        characters = self.server.characters
        given = given_names(self.server)
        rows = [_listed(characters.library(), *entry, stickers_store=self.server.stickers) for entry in characters.entries()]
        self.json(200, {"character": self.server.character, "characters": [
            {**row, "name": given[row["id"]], **({"en": ""} if "en" in row else {})} if row["id"] in given else row for row in rows]})

    def _character_preview_get(self, cid):
        if not self.server.characters.registered(cid): return self.json(404, {"error": "unknown_character"})
        try: return self.json(200, _preview(self.server.characters.package(cid)))
        except DAMAGE as error: code, detail = package_failure(error)
        return self.json(409, {"error": code, **({"detail": detail} if detail else {})})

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

    def _avatar_put(self):
        body = self.body()
        shown = self.server.set_avatar(body["visible"], body.get("reason"))
        self.server.spatial.set_switches({"hold_free_walks": body.get("dock_open", False), "weapon_hidden": body.get("weapon_hidden", False)})
        self.json(200, shown)

    def _behavior_receipt(self, body):
        phase, reason = body["phase"], body.get("reason")
        if phase in c1.PHASE_REASONS and reason not in c1.PHASE_REASONS[phase] \
                or reason in ("connection_lost", "user_play") and phase != "cancelled":
            return self.json(400, {"error": "invalid_receipt"})
        applied, why = self.server.spatial.receipt(body)
        if applied:
            self.server.presence_feed.poke()
            from daemon.tracing import trace_error
            with self.server._write_lock:
                link = self.server.spatial.trace_link(body["behavior_id"], self.server.trace_generation)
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
        spatial = self.server.spatial
        danced = spatial.dancing()
        with self.server._write_lock:
            spatial.body_report(body)
        self.server.dance_changed(danced)
        self._no_content()

    def _body_action(self, body):
        from traces.trace_store import new_trace_id
        spatial = self.server.spatial
        with self.server._write_lock:
            with spatial._lock:
                link = spatial.trace_link(body["behavior_id"], self.server.trace_generation) \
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
            self.server.sound_of_clip(body["clip"])
        elif seconds is not None:
            self._motion_traced("motion.ended", body["behavior_id"], body["clip"], round(seconds * 1000))
        tally = self.server.tally
        if tally is not None:
            now = spatial.clock()
            tally.her(now, spatial.stance())
            if seconds is not None:
                tally.clip(now, body["clip"], seconds)
        self._no_content()

    def _action_played(self, body):
        action, cid = body["id"], self.server.character
        if (dance_id := body.get("program")) is not None:  # nothing she did with the user
            self.server.outside.dance_told(dance_id, DANCED.get(body["phase"], body["phase"]), body.get("reason"))
        elif action.startswith("mmd_") and cid is not None:
            if body["phase"] == "completed":
                self.server.together.dance_completed(action)
            elif body["phase"] == "started" and (title := self.server.characters.motion_titles(cid).get(action)) is not None:
                self.server.together.dance_began(action, title)
        self._no_content()

    def _motion_traced(self, kind, behavior_id, clip, duration_ms=None):
        from traces.trace_store import new_trace_id
        with self.server._write_lock:
            link = self.server.spatial.trace_link(behavior_id, self.server.trace_generation) \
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
        character = self.arg("character_id", "")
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
            package = self.server.characters.body(character)
            if any(body[part]["package_key"] != package.key_text for part in ("chain", "motion_overrides") if part in body):
                return self.json(409, {"error": "stale"})
            if "chain" in body:
                try:
                    links = body["chain"].get("links", edits.kept(character)["links"])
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
                adjusted += edits.put_overrides(character, spatial, {k: body["motion_overrides"][k] for k in ("pools", "blend_in")})
            self._motion_edits(character, spatial, adjusted)

    def _motion_edits(self, character, spatial, adjusted):
        chooser, edits = spatial.chooser, self.server.motion_edits
        self.json(200, {"character_id": character, "switches": chooser.switches, "adjusted": adjusted,
                        "motion_overrides": edits.overrides(character, chooser.pack), "links": chooser.pack.links,
                        "chain_links": edits.kept(character)["links"],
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
        if body["kind"] in ("splash", "spraying") and (self.server.hidden() or not plugins.on("water_play")):
            return self._no_content()
        seconds = body.get("seconds", 0)  # of being sprayed since the drone came out
        if body["kind"] == "spraying":
            self.server.sprayed(seconds)
            return self._no_content()
        if body["kind"] == "splash" and seconds == 0:
            self.server.spray_begins()
        self.server.desk.count(body["kind"])
        if seconds < SPRAYED_ENOUGH:
            self.server.touched(body["kind"])
        self.server.outside.publish("touched", kind=body["kind"])
        self._no_content()

    def _garments(self, body):
        self.server.garments(body)
        self._no_content()

    def _greeting(self, body):
        self.server.spatial.motion({"kind": "event", "key": "user.greet"})
        self.json(200, {"ok": True})
