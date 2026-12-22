"""PUT and DELETE /observation, PUT /context/activity, DELETE /context/items and /blacklist."""
from contextlib import ExitStack
from pathlib import Path
import re
from urllib.parse import parse_qs, urlparse

import idna

from observation.blacklist import ALLOW_FIELDS, FIELDS, bare_host, entry_hides, normal_host
from observation.privacy import PAUSE_MAX, delete_stored_since
from observation.timeline import SEGMENT_S
from daemon.constants import CLEARABLE, SEEN
from daemon.lifecycle import derived_stores
from infra import paths
from infra.store import checkpoint, rewrite_jsonl
from infra.localtime import midnight, wall
from infra.platform import start_menu_programs

RANGES = {"15m": 900, "1h": 3600}  # DELETE /observation; "today" is since local midnight
OBSERVED_SOURCES = ("observed_context", "inferred_hypothesis")  # facts DELETE /observation takes with it
# The completed reports with a source d one of the conditions finds gone, invalidated as ObservationBriefs does.
GONE_BRIEFS = ("UPDATE observation_briefs SET state='invalidated',body=NULL,dependencies=NULL WHERE state='completed' AND EXISTS ("
               "SELECT 1 FROM json_each(observation_briefs.dependencies) d WHERE {})")
GONE_EPISODE = ("json_extract(d.value,'$.kind')='episode' AND NOT EXISTS ("
                "SELECT 1 FROM episodes e WHERE CAST(e.id AS TEXT)=CAST(json_extract(d.value,'$.id') AS TEXT))")
GONE_WORK_EVENT = ("json_extract(d.value,'$.kind')='work_event' AND NOT EXISTS ("
                   "SELECT 1 FROM observation_work_events w WHERE w.id=json_extract(d.value,'$.id'))")
# The timeline is another file, which a query here cannot read: a summary of a segment that starts after the argument.
GONE_SUMMARY = "json_extract(d.value,'$.kind')='timeline_summary' AND CAST(json_extract(d.value,'$.id') AS INTEGER) > ?"
BLACKLIST_VALUE_MAX = 200
CORRECTION_MAX = 240  # minutes PUT /context/activity may hold for


def _entry(field, value):
    """value as the list `field` holds it: a domain as the lower-case IDNA A-label browsers report (UTS 46), without its
    root dot, or, when IDNA refuses a host blacklist.HOST takes (a bracketed IPv6 address, an underscore), its
    normal_host(); None when a domain is no host name. A Windows program name is lower case, as the helper reports it."""
    if field == "bundle_ids" and value.lower().endswith(".exe"):
        return value.lower()
    if field != "domains":
        return value
    try:
        return idna.encode(value, uts46=True).decode("ascii").removesuffix(".")
    except UnicodeError:
        return normal_host(value) if bare_host(value) else None


def _stored(values, field, value):
    """The entries of values that are value in the form _entry gives, however they were spelled when saved."""
    return [v for v in values if isinstance(v, str) and _entry(field, v) == value]


class ObservationMixin:
    def _observation_put(self):
        """PUT /observation/paused {minutes}, /observation/meeting {on}, /observation/quiet {until}."""
        path = urlparse(self.path).path
        body = self.body()
        if path == "/observation/quiet":
            until = body["until"]
            now = self.server.clock()
            if until is not None and not now < until <= now + PAUSE_MAX * 60:
                return self.json(400, {"error": "invalid_payload"})
            self.server.set_quiet_until(until)
            return self.json(200, {"quiet_until": self.server.observation_state()["quiet_until"]})
        if path == "/observation/meeting":
            on = body["on"]
            self.server.set_meeting(on)
            return self.json(200, {"meeting": on})
        minutes = body["minutes"]
        if not 0 <= minutes <= PAUSE_MAX:
            return self.json(400, {"error": "invalid_payload"})
        self.server.set_paused_until(self.server.clock() + minutes * 60 if minutes else None)
        self.json(200, {"paused_until": self.server.observation_state()["paused_until"]})

    def _activity_put(self):
        """PUT /context/activity:the user's correction of the activity, or {"activity": null} to remove it."""
        body = self.body()
        server = self.server
        if body["activity"] is None:
            server.correction = None
            return self.json(200, {"activity": None, "until": None, "focus_id": None,
                                    "cancelled_line": server._context_changed("activity")})
        chosen, minutes = body["activity"], body["minutes"]
        if not 1 <= minutes <= CORRECTION_MAX:
            return self.json(400, {"error": "invalid_payload"})
        scene = server.activity()
        until, focus_id = server.clock() + minutes * 60, scene and scene["focus_id"]
        server.correction = {"activity": chosen, "until": until, "focus_id": focus_id}
        self.json(200, {"activity": chosen, "until": wall(until), "focus_id": focus_id,
                         "cancelled_line": server._context_changed("activity")})

    def _observation_delete(self):
        """DELETE /observation?range=:what was seen since the cutoff, and the facts inferred from it."""
        span = parse_qs(urlparse(self.path).query).get("range", [None])[0]
        if span not in (*RANGES, "today"):
            return self.json(400, {"error": "invalid_range"})
        server = self.server
        now = server.clock()
        cutoff = now - RANGES[span] if span in RANGES else midnight(now)
        with ExitStack() as dormant:
            attention, timeline = self._observed_stores(dormant)
            events, context = attention.delete_since(cutoff) if attention is not None else (0, 0)
            if timeline is not None:
                timeline.clear(since=cutoff)
            controller = server.character_agent
            continuous = getattr(controller, "observations", None)
            if continuous:
                continuous.delete_since(cutoff)
            elif server.memory is not None:  # screen awareness off: no service, the frames it stored go all the same
                with server.memory.lock, server.memory.db:
                    delete_stored_since(server.memory.db, cutoff)
            server.forget_user_state()
            episodes = self._stored_episodes()
            ids = episodes.delete_since(cutoff) if episodes is not None else []
            observations =server.capture.forget_since(cutoff) if server.capture is not None else 0
            self._forget_judged(cutoff)
            facts = server.memory.delete_since(cutoff, OBSERVED_SOURCES) if server.memory is not None else []
            for fact_id in facts:
                server.feed.publish("memory", {"action": "deleted", "fact_id": fact_id})
            server._memories_changed(facts, deleted=True, reason="observations_deleted")
            derived = server._forget_derived(ids, reason="observations_deleted")
            if getattr(controller, "observation_briefs", None) is None and server.memory is not None:
                # The summaries timeline.clear took: those of the segments that end after the cutoff.
                self._forget_stored_briefs((GONE_EPISODE, GONE_WORK_EVENT, GONE_SUMMARY), (cutoff - SEGMENT_S,))
            for kind in SEEN:
                server._context_changed(kind, reason="observations_deleted", since=cutoff)
            if controller is None:
                server.forget_observed_runs(cutoff, "observations_deleted")
            body = {"events": events, "context": context, "observations": observations,
                    "facts": len(set(facts) | set(derived))}
            # The trace is one file with the episodes' in main().
            self._deleted(body if server.episodes is None else {**body, "episodes": len(ids)},
                          attention, timeline, server.trace)

    def _forget_stored_briefs(self, gone=(), args=()):
        """With the daily brief off, the reports it stored go; gone: only the completed ones that read a source one of
        those conditions (with args) finds gone, as its service's forget_changed takes them."""
        memory = self.server.memory
        with memory.lock, memory.db:
            if gone:
                memory.db.execute(GONE_BRIEFS.format(" OR ".join(gone)), args)
            else:
                memory.db.execute("DELETE FROM observation_briefs")
                memory.db.execute("DELETE FROM observation_brief_failures")

    def _forget_judged(self, cutoff=None):
        """What the capture and proactive judges logged, window titles among it, from cutoff on (None: all of it):
        through a judge that runs, else in its file."""
        server = self.server
        for judge, name in ((server.capture and server.capture.judge, paths.CAPTURE_JUDGE_LOG),
                            (server.proactive and server.proactive.judge, paths.PROACTIVE_JUDGE_LOG)):
            if judge is None:
                if server.state_dir is not None:
                    rewrite_jsonl(Path(server.state_dir) / name, lambda row: cutoff is not None and row.get("ts", 0) < cutoff)
            elif cutoff is None:
                judge.truncate_log()
            else:
                judge.forget_since(cutoff)

    def _observed_stores(self, dormant):
        """(attention, timeline) a delete takes from: the open ones; with screen awareness off, the files it left, opened
        into dormant for this delete alone, None without a file."""
        server = self.server
        if server.state_dir is None:
            return server.tally, server.timeline
        return derived_stores(dormant, server.state_dir, server.errors, server.tally, server.timeline)

    def _deleted(self, body, *stores):
        """200 with body; 500 delete_incomplete when a reader kept the WAL of a store, which holds copies of the deleted
        rows, from being emptied."""
        if [store for store in stores if store is not None and not checkpoint(store)]:
            return self.json(500, {"error": "delete_incomplete"})
        self.json(200, body)

    def _context_item_delete(self, kind):
        """DELETE /context/items/<type>:the item she sees now goes; the live line that used it ends."""
        if kind not in CLEARABLE:
            return self.json(400, {"error": "invalid_type"})
        server = self.server
        if kind in ("page", "selection"):
            cleared = server.attention is not None and server.attention.clear_on_page(kind) > 0
        elif server.capture is None:
            cleared = False
        else:
            cleared = server.capture.forget_view() if kind == "view" else server.capture.forget_window_text()
        self.json(200, {"type": kind, "cleared": cleared, "cancelled_line": server._context_changed(kind)})

    def _blacklist_remove(self):
        """DELETE /blacklist {field, value, list}: one entry out; records it hid stay deleted."""
        body = self.body_or_none()
        field, value = (body.get("field"), body.get("value")) if isinstance(body, dict) else (None, None)
        allow = isinstance(body, dict) and body.get("list") == "allow"
        if not (isinstance(body, dict) and body.get("list", "deny") in ("allow", "deny")
                and field in (ALLOW_FIELDS if allow else FIELDS)
                and isinstance(value, str) and 0 < len(value) <= BLACKLIST_VALUE_MAX
                and (value := _entry(field, value)) is not None):
            return self.json(400, {"error": "invalid_payload"})
        if self.server.attention is None:
            return self.json(503, {"error": "no_attention"})
        blacklist = self.server.attention.blacklist
        blacklist._load()
        values = blacklist.data.get("allow", {}).get(field, []) if allow else blacklist.data.get(field, [])
        removed = any([blacklist.remove(field, stored, allow=allow) for stored in _stored(values, field, value)])
        if allow and removed:
            self._forget_hidden(blacklist.hides)
        self.json(200, {"removed": removed})

    def _forget_hidden(self, hides, field=None, delete_existing=False, summaries=()):
        """Stops capture and the judge using what hides matches; with delete_existing its records go too, and what the
        interpreter made from summaries (the "tl-" ids of timeline summaries already dropped). Returns capture
        requests dropped."""
        dropped = 0
        if self.server.capture is not None:
            dropped = self.server.capture.forget_hidden(hides, field, delete_existing)
        if self.server.proactive is not None and self.server.proactive.judge is not None:
            self.server.proactive.judge.forget_hidden(hides, field)
        observations=getattr(getattr(self.server,'character_agent',None),'observations',None)
        if observations: observations.forget_hidden(hides, delete_existing, summaries)
        return dropped

    def _blacklist_add(self, body):
        """POST /blacklist:one entry; with delete_existing, the records it hides go too."""
        attention = self.server.attention
        if attention is None:
            return self.json(503, {"error": "no_attention"})
        field, value = body["field"], body["value"]
        if not (0 < len(value) <= BLACKLIST_VALUE_MAX and (value := _entry(field, value)) is not None):
            return self.json(400, {"error": "invalid_payload"})
        if body.get("list") == "allow":
            return self.json(200, {"added": attention.blacklist.add(field, value, allow=True),
                                    "deleted": {"events": 0, "context": 0, "observations": 0}})
        if field == "title_patterns":
            try:
                re.compile(value)
            except re.error:
                return self.json(400, {"error": "invalid_pattern"})
        entries = [(field, value)]
        if field == "app_names":
            # A window comes with the name its program gives itself, which on Windows need not be the one the user sees.
            entries += [("bundle_ids", program) for program in start_menu_programs(value)]
        added = any([attention.blacklist.add(*entry) for entry in entries])
        deleted = {"events": 0, "context": 0, "observations": 0}
        hides = lambda window: any(entry_hides(*entry, window) for entry in entries)  # noqa: E731
        timeline, summaries = getattr(self.server, "timeline", None), ()
        if body["delete_existing"] and timeline is not None:
            # Before the observation purge: it also takes what cites a summary dropped here, by its "tl-" id.
            kept = timeline.summarized()
            timeline.delete_hidden(hides)
            summaries = [f"tl-{segment}" for segment in kept - timeline.summarized()]
        deleted["observations"] = self._forget_hidden(hides, field, body["delete_existing"], summaries)
        if body["delete_existing"]:
            deleted["events"], deleted["context"] = attention.delete_hidden(hides)
            self.server.forget_user_state()
            if (worklog := self.server.stored_worklog()) is not None:
                worklog.delete_matching(hides)
            if self.server.episodes is not None:
                self.server._forget_derived(self.server.episodes.delete_matching(hides))
            if self.server.episodes is not None or worklog is not None:  # one store: one checkpoint covers both
                checkpoint(self.server.episodes if self.server.episodes is not None else worklog)
        self.json(200, {"added": added, "deleted": deleted})

    def _blacklist_defaults(self, body):
        """POST /blacklist/defaults:the default entries the user removed come back; records stay as they are."""
        if self.server.attention is None:
            return self.json(503, {"error": "no_attention"})
        added = self.server.attention.blacklist.restore_defaults()
        if added:
            self._forget_hidden(lambda window: any(entry_hides(field, value, window) for field, value in added))
        self.json(200, {"added": len(added)})

    def _blacklist_mode(self, body):
        """POST /blacklist/mode {mode}: reads only the allow list or everything but the blacklist; records stay."""
        mode = body["mode"]
        if self.server.attention is None:
            return self.json(503, {"error": "no_attention"})
        blacklist = self.server.attention.blacklist
        blacklist.set_mode(mode)
        self._forget_hidden(blacklist.hides)
        self.json(200, {"mode": mode})
