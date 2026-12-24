import math

import idna

from observation.blacklist import bare_host, entry_deletes, entry_hides, normal_host
from observation.privacy import QUIET_MAX
from observation.timeline import SEGMENT_S
from daemon.constants import CLEARABLE, SEEN
from infra.store import checkpoint
from infra.localtime import midnight, wall
from infra.platform import start_menu_programs

RANGES = {"15m": 900, "1h": 3600}  # DELETE /observation; "today" is since local midnight
OBSERVED_SOURCES = ("observed_context", "inferred_hypothesis")


def _entry(field, value):
    """value as the list `field` holds it; None when a domain is no host name."""
    if field == "bundle_ids" and value.lower().endswith(".exe"):
        return value.lower()
    if field != "domains":
        return value
    try:
        return idna.encode(value, uts46=True).decode("ascii").removesuffix(".")
    except UnicodeError:
        return normal_host(value) if bare_host(value) else None


def _stored(values, field, value):
    return [v for v in values if isinstance(v, str) and _entry(field, v) == value]


class ObservationMixin:
    def _observation_put(self):
        body, now = self.body(), self.server.clock()
        if "until" in body and not now < body["until"] <= now + QUIET_MAX * 60:
            return self.json(400, {"error": "invalid_payload"})
        self.server.set_quiet_until(body.get("until", math.inf) if body["on"] else None)
        state = self.server.observation_state()
        self.json(200, {"quiet": state["quiet"], "quiet_until": state["quiet_until"]})

    def _activity_put(self):
        body = self.body()
        server = self.server
        if body["activity"] is None:
            server.user_now.correct(None)
            server._context_changed("activity")
            return self.json(200, {"activity": None, "until": None})
        chosen, until = body["activity"], server.clock() + body["minutes"] * 60
        server.user_now.correct(chosen, until)
        server._context_changed("activity")
        self.json(200, {"activity": chosen, "until": wall(until)})

    def _observation_delete(self):
        span = self.arg("range")
        if span not in (*RANGES, "today"):
            return self.json(400, {"error": "invalid_range"})
        server = self.server
        now = server.clock()
        cutoff = now - RANGES[span] if span in RANGES else midnight(now)
        deleted = {name: store.clear(cutoff) for name, store in server.seen_stores.items()}
        server.forget_user_state()
        ids = server.episodes.delete_since(cutoff)
        observations = server.capture.forget_since(cutoff) if server.capture is not None else 0
        facts = server.memory.delete_since(cutoff, OBSERVED_SOURCES) if server.memory is not None else []
        for fact_id in facts:
            server.feed.publish("memory", {"action": "deleted", "fact_id": fact_id})
        server._memories_changed(facts, reason="observations_deleted")
        derived = server._forget_derived(ids, reason="observations_deleted")
        server.worklog.forget_days(lambda source: source.startswith("tl-") and int(source[3:]) > cutoff - SEGMENT_S)
        server.proactive_log.forget_texts("thought", cutoff)
        for kind in SEEN:
            server._context_changed(kind, reason="observations_deleted", since=cutoff)
        if server.character_agent is None:
            server.forget_observed_runs(cutoff, "observations_deleted")
        self._deleted({"events": deleted.get("attention", 0), "observations": observations,
                       "facts": len(set(facts) | set(derived)), "episodes": len(ids)})

    def _deleted(self, body):
        """500 delete_incomplete when a reader kept a WAL, which holds copies of the deleted rows, from emptying."""
        stores = (*self.server.seen_stores.values(), self.server.episodes, self.server.trace)
        if not all([checkpoint(store) for store in {id(store.db): store for store in stores if store is not None}.values()]):
            return self.json(500, {"error": "delete_incomplete"})
        self.json(200, body)

    def _context_item_delete(self, kind):
        if kind not in CLEARABLE:
            return self.json(400, {"error": "invalid_type"})
        server = self.server
        if server.capture is None:
            cleared = False
        else:
            cleared = server.capture.forget_view() if kind == "view" else server.capture.forget_window_text()
        server._context_changed(kind)
        self.json(200, {"type": kind, "cleared": cleared})

    def _blacklist_remove(self):
        body = self.body()
        field, value = body["field"], _entry(body["field"], body["value"])
        if value is None:
            return self.json(400, {"error": "invalid_payload"})
        blacklist = self.server.stored_blacklist()
        removed = blacklist.forget_only_listed() if field == "mode" else \
            any([blacklist.remove(field, stored) for stored in _stored(blacklist.lists()[field], field, value)])
        self.json(200, {"removed": removed})

    def _forget_hidden(self, hides, delete_existing=False, summaries=(), changed=True):
        if changed:
            self.server.mark_forgotten()
            self.server.forget_user_state()
            self.server.forget_said()
        dropped = 0
        if self.server.capture is not None:
            dropped = self.server.capture.forget_hidden(hides, delete_existing)
        if delete_existing:
            self.server.frames.delete_hidden(hides, summaries)
        else:
            self.server.frames.epoch += 1
        return dropped

    def _blacklist_add(self, body):
        field, value = body["field"], _entry(body["field"], body["value"])
        if value is None:
            return self.json(400, {"error": "invalid_payload"})
        entries = [(field, value)]
        if field == "app_names":
            # A window comes with the name its program gives itself, which on Windows need not be the one the user sees.
            entries += [("bundle_ids", program) for program in start_menu_programs(value)]
        added = any([self.server.stored_blacklist().add(*entry) for entry in entries])
        deleted = {"events": 0, "observations": 0}
        hides = lambda window: any(entry_deletes(*entry, window) for entry in entries)  # noqa: E731
        summaries = ()
        if body["delete_existing"]:
            stores = self.server.seen_stores
            # Before the observation purge: it also takes what cites a summary dropped here, by its "tl-" id.
            segments = stores["timeline"].delete_hidden(hides) if "timeline" in stores else ()
            deleted["events"] = stores["attention"].delete_hidden(hides) if "attention" in stores else 0
            summaries = [f"tl-{segment}" for segment in self.server.summaries.delete_hidden(hides, segments)]
        deleted["observations"] = self._forget_hidden(hides, body["delete_existing"], summaries, changed=added)
        if body["delete_existing"]:
            self.server.coding.delete_hidden(hides)
            self.server.forget_user_state()
            self.server.memory.forget_prompts("observations_deleted")
            self.server.runs.redact_items((), screen=True)
            self.server.worklog.delete_matching(hides)
            self.server.worklog.forget_days(set(summaries).__contains__)
            self.server._forget_derived(self.server.episodes.delete_matching(hides, summaries), hides=hides)
            self.server.forget_said()
            self.server.proactive_log.forget_texts("thought")
            checkpoint(self.server.episodes)
        self.json(200, {"added": added, "deleted": deleted})

    def _blacklist_defaults(self, body):
        added = self.server.stored_blacklist().restore_defaults()
        if added:
            self._forget_hidden(lambda window: any(entry_hides(field, value, window) for field, value in added))
        self.json(200, {"added": len(added)})
