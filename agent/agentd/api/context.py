import base64
import binascii
import datetime
import logging
import sqlite3
import time
from urllib.parse import parse_qs, urlparse

from infra import plugins
from character.behavior import category
from observation.attention import BUCKETS
from observation.blacklist import HIDDEN, bare_host
from observation.capture import TEXT_FAILURES, image_size
from observation.privacy import saved_switch
from observation.user_now import ABSENT, CONTENT_KINDS
from daemon.constants import RAW_KINDS, RAW_PAST, RAW_TEXT
from infra.localtime import midnight
from infra.numbers import finite_number
from api.views import _window_id

RAW_AHEAD = 5.0  # seconds past now a raw event's ts may be
LOG = logging.getLogger(__name__)
MAX_IMAGE_EDGE = 16384
IMAGE_FIELDS = ("png_base64", "jpeg_base64")
RAW_COUNTS = ("value_len", "shrink", "edits")
TIMELINE_KINDS = ("window", "click", "context_menu", "shortcut", "submit", "text_input", "selection")
TIMELINE_TEXT = {"app": None, "bundle_id": None, "window_title": 500, "keys": 64, "text": 2000}
TARGET_TEXT = {"role": 200, "subrole": 200, "title": 200, "description": 200, "identifier": 200, "value": 2000}
TREE_MAX = 32000


def _url_host(value):
    return value is None or isinstance(value, str) and bool(bare_host(value))


def _host_only(value):
    """value when it is a bare host, else None: never a URL."""
    return value if value is not None and bare_host(value) else None


def _in_window(ts, now):
    return isinstance(ts, (int, float)) and not isinstance(ts, bool) and now - RAW_PAST <= ts <= now + RAW_AHEAD


def _raw_event(event, now):
    """One POST /context/events entry as an events_raw row, or None for one that is dropped."""
    if not isinstance(event, dict) or event.get("kind") not in RAW_KINDS or not isinstance(event.get("app"), str) \
            or not _in_window(event.get("ts"), now) or event.get("pid") is not None and not _window_id(event["pid"]) \
            or not isinstance(event.get("url_host"), (str, type(None))):
        return None
    row = {"ts": float(event["ts"]), "kind": event["kind"]}
    for field, limit in RAW_TEXT.items():
        value = event.get(field)
        if not isinstance(value, (str, type(None))) or field == "value" and value is not None and len(value) > limit:
            return None
        row[field] = value and value[:limit]
    for field in RAW_COUNTS:
        value = event.get(field)
        if value is not None and not (_window_id(value) and value >= 0):
            return None
        row[field] = value
    row["url_host"] = _host_only(event.get("url_host"))
    return row


def _timeline_record(record, now):
    """One POST /context/timeline record with long strings cut, or None for one that is dropped."""
    optional_int = lambda v: v is None or (_window_id(v)  # noqa: E731
                                           and -2 ** 63 <= v < 2 ** 63)
    optional_str = lambda v: v is None or isinstance(v, str)  # noqa: E731
    cut = lambda v, limit: v if v is None or limit is None else v[:limit]  # noqa: E731
    if not isinstance(record, dict) or record.get("kind") not in TIMELINE_KINDS:
        return None
    ts = record.get("ts")
    if not _in_window(ts, now):
        return None
    target, tree = record.get("target"), record.get("tree")
    if not (all(optional_int(record.get(k)) for k in ("pid", "window_id"))
            and all(optional_str(record.get(k)) for k in (*TIMELINE_TEXT, "url_host"))
            and (target is None or isinstance(target, dict) and all(optional_str(target.get(k)) for k in TARGET_TEXT))
            and (tree is None or isinstance(tree, dict) and tree.get("mode") in ("full", "diff")
                 and isinstance(tree.get("text"), str))):
        return None
    row = {"ts": float(ts), "kind": record["kind"], "pid": record.get("pid"), "window_id": record.get("window_id")}
    row.update({k: cut(record.get(k), limit) for k, limit in TIMELINE_TEXT.items()})
    row["url_host"] = _host_only(record.get("url_host"))
    row["target"] = None if target is None else {k: cut(target.get(k), limit) for k, limit in TARGET_TEXT.items()}
    row["tree"] = None if tree is None else {"mode": tree["mode"], "text": tree["text"][:TREE_MAX]}
    return row


def _read_record(kind, ts, text, *, app, bundle_id, pid, window_id, title, url_host):
    """The timeline record of a window's or a web page's text."""
    return {"ts": ts, "kind": kind, "app": app or None, "bundle_id": bundle_id, "pid": pid, "window_id": window_id,
            "window_title": title and title[:TIMELINE_TEXT["window_title"]], "url_host": url_host, "target": None,
            "keys": None, "text": None, "tree": {"mode": kind, "text": text[:TREE_MAX]}}


def _typed_record(row):
    """The timeline record of a stored value or selection of POST /context/events."""
    return {"ts": row["ts"], "kind": "selection" if row["kind"] == "selection" else "text_input", "app": row["app"],
            "bundle_id": row["bundle_id"], "pid": None, "window_id": None, "window_title": row["window"],
            "url_host": row["url_host"], "keys": None, "tree": None, "text": row["value"][:TIMELINE_TEXT["text"]],
            "target": {**dict.fromkeys(TARGET_TEXT), "role": row["role"], "subrole": row["subrole"], "title": row["label"]}}


def _without_input(server, body):
    config = server.privacy_config  # None: no saved settings, the startup flags alone decide
    drop = "input" in body and not saved_switch(config, "sense_input_counts")
    return {k: v for k, v in body.items() if not (drop and k == "input")}


class ContextInputMixin:
    def _actions_recorded(self):
        config = self.server.privacy_config  # None: no saved settings, the startup flags alone decide
        return config is None or saved_switch(config, "share_actions")

    def _user_coarse(self, body):
        beat = _without_input(self.server, body)
        window = beat.pop("window", None)
        user_now = self.server.user_now
        user_now.coarse(beat)
        if window is not None and plugins.on("screen_awareness") and not self.server.screen_paused():
            try:
                self._window_beat({**beat, **window})
            except sqlite3.Error as error:  # a full disk: the shell still hears who is there
                LOG.warning("/user/coarse window not stored: %s", error)
        now = user_now.snapshot()
        logged = (now["presence"], now["stage"], now["doing"])
        if logged != self.server.coarse_logged:
            self.server.coarse_logged = logged
            LOG.info("/user/coarse idle_s=%s presence=%s stage=%s doing=%s", body["idle_s"], now["presence"],
                     now["stage"], now["doing"])
        self.json(200, {"presence": now["presence"], "stage": now["stage"], "doing": now["doing"],
                         "absence": now["absence"] and dict(now["absence"]), "revision": now["revision"],
                         "typing": now["typing"], "paused": self.server.screen_paused()})

    def _window_beat(self, beat):
        """The beat's window part, after user_now took the rest."""
        store = self.server.attention
        if store is None:
            return
        if not all(_url_host(at.get("url_host")) for at in (beat["front"], beat.get("mouse") or {})):
            LOG.warning("/user/coarse window dropped: url_host is not a bare host")
            return
        presence = self.server.user_now.snapshot()["presence"]
        if not store.ingest(beat, absent=presence in ABSENT):
            return
        self.server.focus.beat(category(beat["front"]), beat["ts"], presence == "present")
        if self.server.proactive is not None:
            self.server.proactive.beat(beat)
        if self.server.capture is not None:
            self.server.capture.secure_input(beat.get("secure_input") is True)
        kind = category(store.blacklist.scrub(beat["front"]))
        self.server.user_now.content(beat["ts"], kind if kind in CONTENT_KINDS else None)

    def _attention_events(self, body):
        store = self.server.attention
        if store is None:
            return self.json(503, {"error": "no_attention"})
        # Before consent, so a revocation or a deletion in between drops the values.
        generation, floor = store.typed_generation, store.raw_floor
        now, typed = self.server.clock(), self.server.consent.snapshot()[0]["typed_text"]
        kept = [row for row in (_raw_event(event, now) for event in body["events"])
                if row is not None and not self.server.paused_at(row["ts"])]
        if not typed:
            for row in kept:
                row["value"] = None
        timeline = self.server.timeline
        typed_generation = timeline and timeline.typed_generation
        stored = store.ingest_events(kept, typed_generation=generation)
        if timeline is not None and not self._actions_recorded():  # else the timeline's own records hold it
            timeline.ingest([_typed_record(row) for row in stored if row["value"]], typed_generation, live=False)
        agent = self.server.character_agent
        observations = agent and agent.observations
        if observations:
            observations.ingest_inputs(stored, capture_valid=lambda: (store.typed_generation, store.raw_floor) == (generation, floor))
        self.json(200, {"stored": len(stored), "dropped": len(body["events"]) - len(stored)})

    def _timeline_post(self, body):
        timeline = self.server.timeline
        if timeline is None:
            return self.json(503, {"error": "no_timeline"})

        def off():
            return self.server.observation_paused() or not self._actions_recorded()
        if off():
            return self.json(200, {"paused": True})
        tree_generation = timeline.tree_generation
        generation = timeline.typed_generation  # before consent, so a revocation in between drops the text
        now, typed = self.server.clock(), self.server.consent.snapshot()[0]["typed_text"]
        kept = [row for row in (_timeline_record(record, now) for record in body["records"])
                if row is not None and not self.server.paused_at(row["ts"])]
        with self.server.consent.lock:
            consent, level = self.server.consent.snapshot()[0], self.server.consent.level
        secure = self.server.attention is not None and self.server.attention.secure_input()
        for row in kept:
            if secure or not consent["window_text"] or level != "window":
                row["tree"] = None
                if row["target"] is not None and row["target"]["role"] == "AXStaticText":
                    row["target"]["title"] = None
            if secure or not typed:
                row["text"] = None
                if row["target"] is not None:
                    row["target"]["value"] = None
        if off():
            return self.json(200, {"paused": True})
        stored = timeline.ingest(kept, typed_generation=generation, tree_generation=tree_generation)
        self.json(200, {"stored": stored, "dropped": len(body["records"]) - stored})

    def _context_text(self, body):
        if not _url_host(body.get("url_host")):
            return self.json(400, {"error": "invalid_payload"})
        paused = self.server.screen_paused()
        timeline = self.server.timeline
        generation = timeline and timeline.tree_generation  # before consent, so a revocation in between drops the text
        result = self.server.capture.text(body, one_shot=paused or not plugins.on("screen_awareness"))
        agent = self.server.character_agent
        observations = agent and agent.observations
        if result.get('accepted') and observations and not paused: observations.ingest_text(body)
        with self.server.consent.lock:
            consent, level = self.server.consent.snapshot()[0], self.server.consent.level
        # At the level "window" recorded actions bring the text the window's controls give; other text only comes here.
        if timeline is not None and result.get("accepted") and not paused and body["text"].strip() and consent["window_text"] \
                and (body["source"] == "ocr" or level != "window" or not self._actions_recorded()):
            timeline.ingest([_read_record("screen_text", self.server.clock(), body["text"],
                                          **{k: body.get(k) for k in ("app", "bundle_id", "pid", "window_id", "title", "url_host")})],
                            tree_generation=generation, live=False)
        self.json(202,result)

    def _context_image(self, body):
        if not _url_host(body.get("url_host")):
            return self.json(400, {"error": "invalid_payload"})
        fields = [field for field in IMAGE_FIELDS if field in body]
        if not fields:
            if body.get("error") not in TEXT_FAILURES:
                return self.json(400, {"error": "invalid_payload"})
            if body["error"] == "permission_denied":
                record = self.server.capture.observations.get(body["request_id"]) or {}
                grant, what = ("accessibility", "window text") if record.get("mode") == "text" \
                    else ("screen_recording", "window capture")
                self.server.errors.record("permission_denied", f"{grant} denied: {what}")
            return self.json(*self.server.capture.failure(body["request_id"], body["window_id"], body["error"]))
        if len(fields) > 1:
            return self.json(400, {"error": "invalid_payload"})
        try:
            image = base64.b64decode(body[fields[0]], validate=True)
        except binascii.Error:
            return self.json(400, {"error": "invalid_payload"})
        size = image_size(image)
        if size is None or size[0] != {"png_base64": "image/png", "jpeg_base64": "image/jpeg"}[fields[0]]:
            return self.json(400, {"error": "invalid_payload"})
        if max(size[1], size[2]) > MAX_IMAGE_EDGE or size[1]*size[2]>64_000_000:
            return self.json(413, {"error": "too_large"})
        self.json(*self.server.capture.image(body["request_id"], body["window_id"], image, body.get("url_host"),
                                             keep=not self.server.screen_paused()))

    def _browser(self, body):
        store = self.server.attention
        if store is None:
            return self.json(503, {"error": "no_attention"})
        if body["type"] == "live":
            # The extension can only collect a locally requested navigation for its current document.
            identity = tuple(body.get(k) for k in ("browser_session", "tab_id", "document_id", "revision", "url_host"))
            if not (all(isinstance(identity[i], str) and 0 < len(identity[i]) <= 255 for i in (0, 2, 4))
                    and all(type(identity[i]) is int and identity[i] >= 0 for i in (1, 3))
                    and _url_host(identity[4]) and isinstance(body.get("title"), str)
                    and (body.get("bundle_id") is None or isinstance(body.get("bundle_id"), str))
                    and store.browser_capture_allowed() and not self.server.screen_paused()
                    and not self.server.resetting and not store.blacklist.hides(body)):
                return self.json(200, {})
            links = body.get("links") if self.server.page_text_allowed() else None
            return self.json(200, self.server.live.browser_step(
                identity, body.get("ticket"), body.get("ok"), title=body["title"],
                loaded=body.get("loaded") is True, root=body.get("root") is True, links=links))
        optional_str = lambda v: v is None or isinstance(v, str)
        optional_id = lambda v: v is None or isinstance(v, str) and len(v) <= 64
        optional_int = lambda v, low: v is None or isinstance(v, int) and not isinstance(v, bool) and low <= v < 2**63
        if not (finite_number(body.get("ts"))
                and all(k not in body or type(body[k]) is bool for k in ("window_focused", "visible", "audible"))
                and (body.get("url_host") == HIDDEN["app"] or _url_host(body.get("url_host"))) and optional_str(body.get("title"))
                and optional_id(body.get("browser_session")) and optional_id(body.get("document_id"))
                and optional_int(body.get("tab_id"), -2**63) and optional_int(body.get("revision"), 1)
                and (body["type"] in ("heartbeat", "selection_cleared")
                     or body["type"] == "page" and isinstance(body.get("text"), str)
                     or body["type"] == "selection" and isinstance(body.get("text"), str) and body["text"].strip())):
            return self.json(400, {"error": "invalid_browser"})
        if self.server.paused_at(body["ts"]):
            return self.json(200, {})
        generation = store.context_generation  # before consent, so a revocation in between drops the text
        timeline = self.server.timeline
        tree_generation = timeline and timeline.tree_generation
        # Enforce the switch again: an older extension or a policy response in flight cannot bypass it.
        if body["type"] in ("page", "selection") and not self.server.page_text_allowed():
            return self.json(200, {})
        record = store.ingest_browser(body, generation=generation)
        if timeline is not None and record is not None and record["type"] == "page" and record["text"].strip():
            timeline.ingest([_read_record("page", record["ts"], record["text"], app=None, bundle_id=None, pid=None,
                                          window_id=None, title=record["title"], url_host=record["url_host"])],
                            tree_generation=tree_generation, live=False)
        agent = self.server.character_agent
        observations = agent and agent.observations
        if observations and record is not None:
            # Secure input, a lock or sleep that starts before the commit drops it too.
            capture_valid=lambda:store.browser_capture_allowed() and record['ts']>=store._browser_after
            observations.ingest('browser',record['text'],metadata={k:v for k,v in record.items() if k!='text'},at=record['ts'],
                capture_valid=capture_valid,
                source_key='browser:'+str(record['browser_session'])+':'+str(record['tab_id'])+':'+record['type'])
        self.server._browser_at = time.time()
        self.json(200, {})

    def _attention_summary(self):
        query = parse_qs(urlparse(self.path).query)
        if self.server.attention is None:
            return self.json(503, {"error": "no_attention"})
        by = query.get("by", ["app"])[0]
        if by not in BUCKETS:
            return self.json(400, {"error": "invalid_by"})
        try:
            since = float(query["since"][0]) if "since" in query else midnight()
        except ValueError:
            return self.json(400, {"error": "invalid_since"})
        self.json(200, self.server.attention.summary(since, datetime.datetime.now().timestamp(), by))
