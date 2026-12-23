import os
import shutil
from contextlib import ExitStack
from pathlib import Path
from stat import S_ISREG
from urllib.parse import parse_qs, urlparse

from character_library import CURRENT_CATALOG, ID, UNINSTALL_INTENT, Library, read_json, write_json
from daemon.constants import NO_HISTORY
from infra import platform
from infra.platform import lock_file
from personal.memory import CHARACTER_OWNER_PREFIX, SOURCES, CascadeChanged, VersionConflict
from infra.store import checkpoint
from motion.performer import TRIED_DIR
from api.views import _add_guide_actions, _fact_text

NO_MEMORY = {"error": "no_memory", "detail": "记忆没有开启"}


def _character_id(value):
    return len(value) <= 64 and ID.fullmatch(value) is not None


class MemoryMixin:
    def _history(self):
        query = parse_qs(urlparse(self.path).query)
        history = self.server.stored_history()
        if history is None:
            return self.json(503, NO_HISTORY)
        try:
            before = int(query["before"][0]) if "before" in query else None
            turns, after = history.page(before, int(query.get("limit", ["50"])[0]))
        except ValueError:
            return self.json(400, {"error": "invalid_cursor"})
        _add_guide_actions(self.server, turns)
        self.json(200, {"turns": turns, "next": after})

    def _memory_read(self):
        url = urlparse(self.path)
        path, owner = url.path, parse_qs(url.query).get("owner", [None])[0]
        if owner and owner.startswith(CHARACTER_OWNER_PREFIX) and not _character_id(owner.removeprefix(CHARACTER_OWNER_PREFIX)):
            return self.json(400, {"error": "invalid_scope"})
        memory = self.server.memory
        if memory is None:
            return self.json(503, NO_MEMORY)
        facts = memory.active(owner=owner)
        if path == "/memory/export":
            return self.json(200, {"facts": facts})
        facts += memory.candidates(owner=owner)
        uses = memory.uses()
        unused = {"uses_today": 0, "use_count": 0, "last_injected_at": None, "last_mentioned_at": None, "recent_uses": []}
        facts = [{**fact, "state": fact.get("state", "active"), **uses.get(fact["fact_id"], unused)} for fact in facts]
        self.json(200, {"paused": memory.paused(), "facts": facts,
                         "counts": {source: sum(f["source"] == source for f in facts) for source in SOURCES}})

    def _memory_post(self, *_groups, body):
        settled = self.route_match
        memory = self.server.memory
        if memory is None:
            return self.json(503, NO_MEMORY)
        if settled:
            fact_id, version = settled.group(1), body['expected_version']
            try:
                if urlparse(self.path).path.endswith('/reject'):
                    memory.reject(fact_id, expected_version=version)
                    result, action = {'rejected':True}, 'rejected'
                else:
                    result, action = {"version": memory.confirm(fact_id, expected_version=version)}, 'confirmed'
                self.server.feed.publish('memory', {'action':action, 'fact_id':fact_id})
                return self.json(200, result)
            except VersionConflict as error:
                return self.json(409, {'error':'version_conflict', 'current_version':error.current_version})
            except KeyError:
                return self.json(404, {"error": "unknown_fact"})
        text = _fact_text(body)
        if text is None:
            return self.json(400, {"error": "invalid_text"})
        kind = body.get("kind", "fact")
        source = "confirmed_by_user" if kind in ("name", "birthday") else "asserted_by_user"
        owner = body.get("owner")
        with ExitStack() as held:
            if owner is not None:
                owner = owner.removeprefix(CHARACTER_OWNER_PREFIX)
                # Uninstalling publishes the catalog under the library lock: a fact written later is refused.
                catalog = self.server.characters.catalog
                if catalog is not None and (lock := catalog.parent / ".lock").exists():
                    lock_file(held.enter_context(lock.open("a", encoding="utf-8")))
                if not self.server.characters.registered(owner):
                    return self.json(400, {"error": "unknown_character"})
                if kind in ("name", "birthday"):
                    return self.json(400, {"error": "invalid_kind"})
            if body.get('expected_absent') is True:
                if kind not in ('name', 'birthday'): return self.json(400, {'error':'invalid_kind'})
                try:
                    return self.json(201, {'fact_id': memory.add(text, source, kind=kind, manual=True,
                                                                 expected_absent=True)})
                except VersionConflict as error:
                    return self.json(409, {'error':'version_conflict', 'current_version':error.current_version})
            fact_id = memory.reinforce(text, kind, source, manual=True, owner=owner)
            if fact_id is not None:
                return self.json(200, {"fact_id": fact_id, "reinforced": True})
            self.json(201, {"fact_id": memory.add(text, source, kind=kind, manual=True, owner=owner)})

    def _fact_versions_get(self, fact_id):
        memory = self.server.memory
        if memory is None:
            return self.json(503, NO_MEMORY)
        try:
            return self.json(200, {"versions": memory.versions(fact_id)})
        except KeyError:
            return self.json(404, {"error": "unknown_fact"})

    def _fact_cascade_get(self, fact_id):
        memory = self.server.memory
        if memory is None:
            return self.json(503, NO_MEMORY)
        try:
            return self.json(200, {"fact_ids": memory.tombstoned(fact_id)})
        except KeyError:
            return self.json(404, {"error": "unknown_fact"})

    def _fact_mark_put(self, fact_id, mark):
        memory, on = self.server.memory, self.body().get(mark)
        if memory is None:
            return self.json(503, NO_MEMORY)
        if not isinstance(on, bool):  # the route's own mark: the schema takes either
            return self.json(400, {"error": "invalid_payload"})
        try:
            memory.set_mark(fact_id, mark, on)
        except KeyError:
            return self.json(404, {"error": "unknown_fact"})
        self.server.feed.publish("memory", {"action": mark, "fact_id": fact_id, mark: on})
        self.json(200, {mark: on})

    def _memory_delete(self, _fact_id=None):
        fact_match = self.route_match
        query = parse_qs(urlparse(self.path).query, keep_blank_values=True)
        if not fact_match and query.get("scope") == ["uninstalled_character"]:
            return self._uninstalled_character_delete(query)
        memory = self.server.memory
        if memory is None:
            return self.json(503, NO_MEMORY)
        if fact_match:
            try:
                version = int(query.get('expected_version', [''])[0])
            except ValueError:
                return self.json(400, {'error':'expected_version_required'})
            if 'cascade' not in query:
                return self.json(400, {'error':'cascade_required'})
            cascade = [ident for ident in query['cascade'][0].split(',') if ident]
            try:
                memory.delete(fact_match.group(1), expected_version=version, cascade=cascade)
            except VersionConflict as error:
                return self.json(409, {'error':'version_conflict', 'current_version':error.current_version})
            except CascadeChanged as error:
                return self.json(409, {'error':'cascade_changed', 'fact_ids':error.fact_ids})
            except KeyError:
                return self.json(404, {"error": "unknown_fact"})
            self.server._memories_changed([fact_match.group(1)], deleted=True)
            checkpoint(memory)
            return self.json(200, {"deleted": True})
        scope, owner = query.get("scope", [None])[0], query.get("owner", [None])[0]
        if scope == "character_facts":
            characters = query.get("character", [])
            if (set(query) != {"scope", "character"} or query["scope"] != [scope]
                    or len(characters) != 1 or not _character_id(characters[0])):
                return self.json(400, {"error": "invalid_scope"})
            scope, owner = "facts", CHARACTER_OWNER_PREFIX + characters[0]
        elif (scope not in ("facts", "history", "all") or "character" in query or "intent" in query
              or len(query.get("scope", [])) != 1 or len(query.get("owner", [])) > 1
              or (owner is not None and (scope != "facts" or not owner or owner.startswith(CHARACTER_OWNER_PREFIX)))):
            return self.json(400, {"error": "invalid_scope"})
        facts = 0
        if scope != "history":
            cleared = memory.cleared(scope, owner)
            said = [line_id for fact_id in cleared for line_id in memory.lines(fact_id)]
            facts = memory.clear(scope, owner)
            self.server._memories_changed(cleared, deleted=True, said=said)
        history = 0
        if scope != "facts":
            history = self.server.clear_history()
        checkpoint(memory)
        self.json(200, {"facts_deleted": facts, "history_deleted": history})

    def _uninstalled_character_delete(self, query):
        character, intent = query.get("character", []), query.get("intent", [])
        if set(query) == {"scope"}:
            character = intent = None
        elif (set(query) == {"scope", "character", "intent"} and len(character) == len(intent) == 1
              and _character_id(character[0]) and UNINSTALL_INTENT.fullmatch(intent[0])):
            character, intent = character[0], intent[0]
        else:
            return self.json(400, {"error": "invalid_payload"})
        if self.server.state_dir is None:
            return self.json(503, {"error": "no_state"})
        state_dir = os.path.normcase(str(Path(self.server.state_dir).resolve()))
        catalog = self.server.characters.catalog
        if catalog is None:
            return self.json(503, {"error": "no_library"})
        library = Library(catalog.parent, catalog_name=catalog.name)
        if character is not None:
            status, result = self._finish_uninstall(library, state_dir, character, intent)
            return self.json(status, result)
        results = []
        for path in sorted(library.uninstall_dir.glob("character-*.json")):
            cid = path.stem.removeprefix("character-")
            if ID.fullmatch(cid):
                _, result = self._finish_uninstall(library, state_dir, cid)
                if result is not None:
                    results.append(result)
        return self.json(200, {"cleanups": results})

    def _finish_uninstall(self, library, state_dir, character, intent=None):
        path = library.uninstall_path(character)
        # The installer and the remover take the same lock.
        with (library.root / ".lock").open("a", encoding="utf-8") as lock:
            lock_file(lock)
            record = read_json(path) if path.exists() else {}
            superseded = (409, {"id": character, "intent": intent, "stage": "superseded"} if intent else None)
            if record.get("state_dir") != state_dir or (intent is not None and record.get("intent") != intent):
                return superseded
            stage = record["stage"]
            result = {"id": character, "intent": record["intent"], "stage": stage}
            if stage == "complete" and intent is None:
                return 200, None
            if stage not in ("facts", "state", "complete"):
                return 409, {**result, "stage": "superseded"} if intent else None
            pending = (503, {**result, "stage": "unknown" if stage == "complete" else stage, "error": "no_state",
                             "detail": "角色库目录尚未确认，稍后重试清理"})
            # A missing pointer reads as an empty library for startup, but cannot authorize deletion.
            catalog = library.root / library.catalog_name
            writer = catalog.with_name(CURRENT_CATALOG)
            try:
                if catalog.name.casefold() != writer.name:
                    return pending
                candidate = catalog.lstat()
                if not S_ISREG(candidate.st_mode):
                    return pending
                if catalog.name != writer.name:
                    current = writer.lstat()
                    if not S_ISREG(current.st_mode) or not os.path.samestat(candidate, current):
                        return pending
                snapshot = library.snapshot()
            except (OSError, ValueError, KeyError, TypeError):
                return pending
            # A catalog gone since the lstat reads as revision 0 with no characters: that must not clear the data.
            if snapshot["revision"] < 1:
                return pending
            if any(row["id"] == character for row in snapshot["characters"]):
                return superseded
            if stage == "complete":
                return 200, result
            # The replacement may be visible after its directory sync failed. Confirm it before clearing data.
            try:
                platform.sync_directory(library.root)
            except OSError:
                return pending
            if stage == "facts":
                memory = self.server.memory
                if memory is None:
                    return 503, {**result, **NO_MEMORY}

                owner = CHARACTER_OWNER_PREFIX + character
                # Durable before the clear, so a restart still withdraws the replies and deliveries that used them.
                while True:
                    facts, lines = memory.references(owner=owner)
                    recorded = set(record.get("facts", [])), set(record.get("lines", []))
                    if not (facts <= recorded[0] and lines <= recorded[1]):
                        recorded = facts | recorded[0], lines | recorded[1]
                        record["facts"], record["lines"] = sorted(recorded[0]), sorted(recorded[1])
                        write_json(path, record)
                    if memory.clear(owner=owner, recorded=recorded) is not None:
                        break
                if record.get("facts"):
                    self.server._memories_changed(record["facts"], deleted=True, said=record["lines"])
                checkpoint(memory)
                record = {"state_dir": state_dir, "intent": record["intent"], "stage": "state"}
                write_json(path, record)
                result["stage"] = "state"
            status, reply = self.server.forget_character_state(character)
            if status != 200:
                return status, {**result, **reply}
            tried = Path(state_dir) / TRIED_DIR / character
            if tried.exists():
                shutil.rmtree(tried)
            record["stage"] = result["stage"] = "complete"
            write_json(path, record)
            return 200, result
