import base64
import binascii
import datetime
import logging
import sqlite3
from urllib.parse import parse_qs, urlparse

from infra import plugins
from character.behavior import category
from observation.attention import BUCKETS
from observation.blacklist import bare_host
from observation.capture import TEXT_FAILURES, image_size
from observation.privacy import saved_switch
from observation import activity
from observation.timeline import READ, TEXT_MAX, TREE_MAX
from observation.user_now import ABSENT
from daemon.constants import RAW_PAST
from infra.localtime import midnight
from api.views import _window_id

RAW_AHEAD = 5.0  # seconds past now a record's ts may be
LOG = logging.getLogger(__name__)
MAX_IMAGE_EDGE = 16384
IMAGE_FIELDS = ("png_base64", "jpeg_base64")
INPUT_KINDS = ("focus", "text_input", "selection")  # recorded also with share_actions off
TIMELINE_KINDS = ("window", "click", "context_menu", "shortcut", "submit", *INPUT_KINDS)
WHOLE = 2_000_000  # characters of a typed or a read text; the search has all of it
TIMELINE_TEXT = {"app": 128, "bundle_id": 256, "window_title": 500, "doc": 512, "keys": 64, "text": WHOLE}
COUNTS = ("value_len", "shrink", "edits")
TARGET_TEXT = {"role": 200, "subrole": 200, "title": 200, "description": 200, "identifier": 200, "value": TEXT_MAX}
TITLE_MAX = 512
MASKED = ("window_title", "doc", "text", "title", "description", "value")  # of a record and its target


def _url_host(value):
    return value is None or isinstance(value, str) and bool(bare_host(value))


def _host_only(value):
    """value when it is a bare host, else None: never a URL."""
    return value if value is not None and bare_host(value) else None


def _in_window(ts, now):
    return isinstance(ts, (int, float)) and not isinstance(ts, bool) and now - RAW_PAST <= ts <= now + RAW_AHEAD


def _masks(server):
    """mask(app, bundle_id, url_host, title) -> what hides the secrets in that window's text, before any cut and before it is
    stored, compared or logged; None for a window on the exclusion list, whose title a rule must meet whole."""
    lists, egress = server.stored_blacklist(), server.egress
    rules = lists and lists.rules()

    def mask(app, bundle_id, url_host, title):
        hidden = lists is not None and lists.hides(dict(app=app, bundle_id=bundle_id, url_host=url_host, title=title), rules)
        return None if hidden else (lambda text: text) if egress is None else (lambda text: text and egress.kept(text))
    return mask


def _timeline_record(record, now, masks):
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
    if not (all(optional_int(record.get(k)) for k in ("pid", "window_id", *COUNTS))
            and all(optional_str(record.get(k)) for k in (*TIMELINE_TEXT, "url_host"))
            and (target is None or isinstance(target, dict) and all(optional_str(target.get(k)) for k in TARGET_TEXT))
            and (tree is None or isinstance(tree, dict) and tree.get("mode") in ("full", "diff")
                 and isinstance(tree.get("text"), str))):
        return None
    row = {"ts": float(ts), **{k: record.get(k) for k in ("kind", "pid", "window_id", *COUNTS)}}
    row["url_host"] = _host_only(record.get("url_host"))
    mask = masks(record.get("app"), record.get("bundle_id"), row["url_host"], record.get("window_title"))
    if mask is None:
        return None
    read = lambda of, k: mask(of.get(k)) if k in MASKED else of.get(k)  # noqa: E731
    row.update({k: cut(read(record, k), limit) for k, limit in TIMELINE_TEXT.items()})
    row["target"] = None if target is None else {k: cut(read(target, k), limit) for k, limit in TARGET_TEXT.items()}
    row["tree"] = None if tree is None else {"mode": tree["mode"], "text": mask(tree["text"])[:TREE_MAX]}
    return row


def _read_record(kind, mode, ts, text, *, app, bundle_id, pid, window_id, title, url_host):
    """The timeline record of a window's text."""
    return {"ts": ts, "kind": kind, "app": app or None, "bundle_id": bundle_id, "pid": pid, "window_id": window_id,
            "window_title": title and title[:TIMELINE_TEXT["window_title"]], "url_host": url_host, "target": None,
            "keys": None, "text": None, "tree": {"mode": mode, "text": text[:WHOLE]}}


def _input_only(row):
    """What is recorded of a record while share_actions is off, or None."""
    if row["kind"] not in INPUT_KINDS or row["kind"] == "selection" and row["text"] is None:
        return None
    return {**row, "tree": None, "kind": "focus" if row["kind"] == "text_input" and row["text"] is None else row["kind"]}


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
        front = beat["front"]
        if isinstance(title := front.get("title"), str):
            mask = _masks(self.server)(front.get("app"), front.get("bundle_id"), front.get("url_host"), title)
            if mask is not None:
                beat = {**beat, "front": {**front, "title": mask(title)}}
        presence = self.server.user_now.snapshot()["presence"]
        if not store.ingest(beat, absent=presence in ABSENT):
            return
        self.server.user_now.look(beat["ts"], activity.front(store))
        self.server.focus.beat(category(beat["front"]), beat["ts"], presence == "present")
        if self.server.proactive is not None:
            self.server.proactive.beat(beat)
        if self.server.capture is not None:
            self.server.capture.secure_input(beat.get("secure_input") is True)

    def _timeline_post(self, body):
        timeline, server = self.server.timeline, self.server
        if timeline is None:
            return self.json(503, {"error": "no_timeline"})
        if server.observation_paused():
            return self.json(200, {"paused": True})
        counts = server.consent.counts()  # before consent, so a revocation in between drops the text
        now, actions = server.clock(), self._actions_recorded()
        masks = _masks(server)
        kept = [row for row in (_timeline_record(record, now, masks) for record in body["records"])
                if row is not None and not server.paused_at(row["ts"])]
        with server.consent.lock:
            consent, level = server.consent.snapshot()[0], server.consent.level
        secure = server.attention is not None and server.attention.secure_input()
        for row in kept:
            if secure or not consent["window_text"] or level != "window":
                row["tree"] = None
                if row["target"] is not None and row["target"]["role"] == "AXStaticText":
                    row["target"]["title"] = None
            if secure or not consent["typed_text"]:
                row["text"] = None
                if row["target"] is not None:
                    row["target"]["value"] = None
        if not actions:
            kept = list(filter(None, map(_input_only, kept)))
        if server.observation_paused() or actions and not self._actions_recorded():
            return self.json(200, {"paused": True})
        server.keep_scope()
        stored = timeline.ingest(kept, lambda: self._gone(counts), live=actions)
        self.json(200, {"stored": stored, "dropped": len(body["records"]) - stored})

    def _context_text(self, body):
        if not _url_host(body.get("url_host")):
            return self.json(400, {"error": "invalid_payload"})
        server, title = self.server, body.get("title")
        mask = _masks(server)(body.get("app"), body.get("bundle_id"), body.get("url_host"), title)
        if mask is not None:
            body = {**body, "text": mask(body["text"]), "title": title and mask(title)[:TITLE_MAX]}
        paused, timeline = server.screen_paused(), server.timeline
        counts = server.consent.counts()  # before consent, so a revocation in between drops the text
        result = server.capture.text(body, one_shot=paused or not plugins.on("screen_awareness"))
        with server.consent.lock:
            consent, level = server.consent.snapshot()[0], server.consent.level
        if timeline is not None and result.get("accepted") and not paused and body["text"].strip() and consent["window_text"]:
            # At the level "window" recorded actions bring the text the window's controls give; other text only comes here.
            told = body["source"] != "ocr" and level == "window" and self._actions_recorded()
            server.keep_scope()
            timeline.ingest([_read_record("preview" if told else READ, "ocr" if body["source"] == "ocr" else "window_text",
                                          server.clock(), body["text"],
                                          **{k: body.get(k) for k in ("app", "bundle_id", "pid", "window_id", "title", "url_host")})],
                            lambda: self._gone(counts), live=False)
        self.json(202,result)

    def _gone(self, counts):
        """The kinds no longer stored: taken back since counts, or withheld by secure input that began meanwhile."""
        attention = self.server.attention
        withheld = {"typed_text", "window_text"} if attention is not None and attention.secure_input() else set()
        return self.server.consent.revoked_since(counts) | withheld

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
