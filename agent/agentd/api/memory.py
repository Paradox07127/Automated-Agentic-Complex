from contextlib import ExitStack
from urllib.parse import parse_qs, urlparse

from character_library import ID
from infra.platform import lock_file
from infra.store import checkpoint
from personal.memory import CHARACTER_OWNER_PREFIX, SOURCES, VersionConflict
from api.views import _fact_text

NO_MEMORY = {"error": "no_memory"}


def _character_id(value):
    return len(value) <= 64 and ID.fullmatch(value) is not None


class MemoryMixin:
    def _history(self):
        query = parse_qs(urlparse(self.path).query)
        character = query.get("character", [self.server.character])[0]
        self.json(200, {"turns": self.server.history.find(query.get("q", [""])[0], character)})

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
        uses = memory.uses()
        unused = {"use_count": 0, "recent_uses": []}
        facts = [{**fact, **uses.get(fact["fact_id"], unused)} for fact in facts]
        self.json(200, {"paused": memory.paused(), "facts": facts,
                         "counts": {source: sum(f["source"] == source for f in facts) for source in SOURCES}})

    def _memory_post(self, body):
        memory = self.server.memory
        if memory is None:
            return self.json(503, NO_MEMORY)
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
            fact_id = memory.reinforce(text, kind, source, owner)
            if fact_id is not None:
                return self.json(200, {"fact_id": fact_id, "reinforced": True})
            self.json(201, {"fact_id": memory.add(text, source, kind=kind, manual=True, owner=owner)})

    def _fact_quiet_put(self, fact_id):
        memory, body = self.server.memory, self.body()
        if memory is None:
            return self.json(503, NO_MEMORY)
        try:
            memory.set_quiet(fact_id, body["quiet"])
        except KeyError:
            return self.json(404, {"error": "unknown_fact"})
        self.server.feed.publish("memory", {"action": "quiet", "fact_id": fact_id, **body})
        self.json(200, body)

    def _memory_delete(self, _fact_id=None):
        fact_match = self.route_match
        query = parse_qs(urlparse(self.path).query, keep_blank_values=True)
        memory = self.server.memory
        if memory is None:
            return self.json(503, NO_MEMORY)
        if fact_match:
            try:
                version = int(query.get('expected_version', [''])[0])
            except ValueError:
                return self.json(400, {'error':'expected_version_required'})
            fact_id = fact_match.group(1)
            try:
                memory.check(fact_id, version)
            except VersionConflict as error:
                return self.json(409, {'error':'version_conflict', 'current_version':error.current_version})
            except KeyError:
                return self.json(404, {"error": "unknown_fact"})
            self.server.delete_facts([fact_id], lambda: memory.delete(fact_id, expected_version=version))
            return self.json(200, {"deleted": True})
        scope, owner = query.get("scope", [None])[0], query.get("owner", [None])[0]
        if scope in ("character", "character_facts"):
            characters = query.get("character", [])
            if (set(query) != {"scope", "character"} or query["scope"] != [scope]
                    or len(characters) != 1 or not _character_id(characters[0])):
                return self.json(400, {"error": "invalid_scope"})
            if scope == "character":
                return self.json(*self.server.forget_character(characters[0]))
            scope, owner = "facts", CHARACTER_OWNER_PREFIX + characters[0]
        elif (scope not in ("facts", "history", "all") or "character" in query
              or len(query.get("scope", [])) != 1 or len(query.get("owner", [])) > 1
              or (owner is not None and (scope != "facts" or not owner or owner.startswith(CHARACTER_OWNER_PREFIX)))):
            return self.json(400, {"error": "invalid_scope"})
        facts = 0
        if scope != "history":
            cleared = memory.ids(scope, owner)
            facts = len(cleared)
            self.server.delete_facts(cleared, lambda: memory.clear(scope, owner))
        if scope != "facts":
            self.server.clear_history()
        checkpoint(memory)
        self.json(200, {"facts_deleted": facts})
