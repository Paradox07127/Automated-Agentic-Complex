"""When agentd asks the shell for a window's text, a local OCR or an image, inside hard budgets; kept in memory only."""
from collections import deque
import hashlib
import logging
import secrets
import sqlite3
import threading
import time

from character.behavior import category
from observation.blacklist import HIDDEN
from character.judge import Judge, RulesBackend
from infra.store import PrunedLog

LOG = logging.getLogger(__name__)
MIN_INTERVAL = 30.0
PER_HOUR = 20
PER_DAY = 200
AX_MIN = 200  # characters; below it the shell is asked for a local OCR
IMAGE_MIN = 200  # characters; an image needs both AX text and OCR below it
# share of the window its text nodes cover; below it a canvas, image or video is what it shows, however long its text
TEXT_AREA_MIN = 0.35
# the helper's screen units: points on macOS, physical pixels on Windows
WINDOW_AREA_MIN = 640 * 480
OCR_TTL = 12.0  # seconds
OCR_GAP = 30.0  # seconds between two low_ax_text OCR requests of one window
OCR_REPEAT = 300.0  # seconds before the same AX text of a window may ask again
IMAGE_TTL = 60.0  # seconds
WINDOW_TEXT_FRESH = 300.0  # seconds
RESULTS_MAX = 32
TEXT_KEYS = ("text", "text_ts", "text_epoch")
FAILURES = {"capture_failed": "failed", "permission_denied": "declined", "window_gone": "unavailable"}
LOOKS = ("look", "look_window")  # reasons of the images the user asked for
TEXT_FAILURES = {**FAILURES, "ax_unavailable": "unavailable", "ax_empty": "unavailable"}  # of a look_window text request
QUESTIONS = [{"id": "need_image", "type": "yes_no", "text": "The window text does not show what this window is doing; is a screenshot needed?"}]
RULES = {"need_image": lambda state, q: (state.get("visual", False) or state.get("first_empty", False)
             or state.get("ax_chars", state["text_chars"]) < IMAGE_MIN
             and state.get("ocr_chars", 0) < IMAGE_MIN
             or state.get("text_area_ratio", 1.0) < TEXT_AREA_MIN
             and state.get("window_area", 0) >= WINDOW_AREA_MIN, 0.6)}


def image_size(data):
    """(media type, width, height) of PNG or baseline/progressive JPEG bytes, or None for anything else."""
    if len(data) >= 24 and data[:8] == b"\x89PNG\r\n\x1a\n" and data[12:16] == b"IHDR":
        return "image/png", int.from_bytes(data[16:20], "big"), int.from_bytes(data[20:24], "big")
    if data[:2] != b"\xff\xd8":
        return None
    at = 2
    # Segments up to the first frame header (SOF0 or SOF2): FF marker, big-endian length, payload.
    while at + 4 <= len(data) and data[at] == 0xFF:
        marker, length = data[at + 1], int.from_bytes(data[at + 2:at + 4], "big")
        if marker in (0xC0, 0xC2) and length >= 7 and at + 9 <= len(data):
            return "image/jpeg", int.from_bytes(data[at + 7:at + 9], "big"), int.from_bytes(data[at + 5:at + 7], "big")
        if marker in (0xC0, 0xC2, 0xD9, 0xDA) or length < 2:
            return None
        at += 2 + length
    return None


class Budget:
    """Image uploads, capped per rolling hour and day; db keeps them over a restart. Each is sent or released once."""

    def __init__(self, clock=time.time, min_interval=MIN_INTERVAL, per_hour=PER_HOUR, per_day=PER_DAY, db=None, lock=None):
        self.clock, self.min_interval, self.per_hour, self.per_day = clock, min_interval, per_hour, per_day
        self.times = deque()
        self.db = db
        self._lock = (threading.RLock() if db is None else db._idle_lock) if lock is None else lock
        self.held = {}  # request_id -> reserved_at of the reserved and sent requests of the last day
        if db is not None:
            now = clock()
            with self._lock:
                # Request ids live only in the process that made them: one still reserved here can never settle.
                db.execute("UPDATE capture_budget SET state = 'released', settled_at = ? WHERE state = 'reserved'",
                           (now,))
                db.commit()
                self.held = dict(db.execute("SELECT request_id, reserved_at FROM capture_budget"
                                            " WHERE state IN ('reserved', 'sent') AND reserved_at > ?"
                                            " ORDER BY reserved_at", (now - 86400,)))

    def check(self, look=False):
        """None when one more upload fits, else the limit's name. look skips interval and hourly cap."""
        now = self.clock()
        if self.db is None:
            while self.times and self.times[0] <= now - 86400:
                self.times.popleft()
            times = self.times
        else:
            with self._lock:
                self.held = {r: t for r, t in self.held.items() if t > now - 86400}
                times = sorted(self.held.values())
        if len(times) >= self.per_day:
            return "daily_cap"
        if look:
            return None
        if times and now - times[-1] < self.min_interval:
            return "min_interval"
        if sum(1 for t in times if t > now - 3600) >= self.per_hour:
            return "hourly_cap"
        return None

    def reserve(self, request_id, look=False, *, release_id=None):
        """release_id: the evicted request, released in the same transaction."""
        now = self.clock()
        if self.db is None:
            self.times.append(now)
            return
        with self._lock:
            with self.db:
                self.db.execute("INSERT INTO capture_budget (request_id, state, look, reserved_at)"
                                " VALUES (?, 'reserved', ?, ?)", (request_id, int(look), now))
                released = release_id is not None and self._mark_settled(release_id, "released", now)
            if released:
                self.held.pop(release_id, None)
            self.held[request_id] = now

    def sent(self, request_id):
        self._settle(request_id, "sent")

    def sent_in_transaction(self, request_id):
        """Runs inside the observation store's transaction."""
        if self.db is None:
            return
        if not self._mark_settled(request_id, "sent", self.clock()):
            raise sqlite3.IntegrityError("capture reservation is no longer pending")

    def release(self, request_id):
        with self._lock:
            if self._settle(request_id, "released"):
                self.held.pop(request_id, None)

    def today(self):
        """Over the rolling day check() caps."""
        since = self.clock() - 86400
        if self.db is None:
            return {"used": sum(1 for t in self.times if t > since), "reserved": 0, "released": 0,
                    "limit": self.per_day}
        with self._lock:
            counts = dict(self.db.execute("SELECT state, COUNT(*) FROM capture_budget WHERE reserved_at > ?"
                                          " GROUP BY state", (since,)))
        return {"used": counts.get("sent", 0), "reserved": counts.get("reserved", 0),
                "released": counts.get("released", 0), "limit": self.per_day}

    def _settle(self, request_id, state):
        """Whether it moved: a request already sent or released stays as it is."""
        if self.db is None:
            return False
        with self._lock, self.db:
            return self._mark_settled(request_id, state, self.clock())

    def _mark_settled(self, request_id, state, now):
        return bool(self.db.execute("UPDATE capture_budget SET state = ?, settled_at = ?"
                                    " WHERE request_id = ? AND state = 'reserved'",
                                    (state, now, request_id)).rowcount)


def _visual(window):
    return category(window) in ("canvas", "video", "remote_desktop", "game") \
        or (window.get("category") or "").rsplit(".", 1)[-1] in ("video", "graphics-design")


def _drop_text(state):
    for key in TEXT_KEYS:
        state.pop(key, None)


def _image_consent(reason):
    return "screenshots" if reason in LOOKS else "background_screenshots"


def _widened(old, new):
    """Whether the lists `new` hide no window that `old` let through."""
    within = lambda a, b, keys: all(set(a[k]) <= set(b[k]) for k in keys)  # noqa: E731
    return within(new, old, ("bundles", "names", "domains", "titles")) and (
        new["mode"] == "deny"
        or old["mode"] == "allow" and within(old, new, ("allow_bundles", "allow_names", "allow_domains")))


class CaptureManager:
    def __init__(self, feed, blacklist, focus, log_path, clock=time.time, rules=None, vision=None,
                 judge_log=None, budget_db=None, budget_lock=None, spawn=lambda run: run(), share_text=False,
                 app_category=None):
        """focus() -> the scrubbed focus window or None; app_category(window) -> its declared category or None.
        vision: None for no image requests at all. budget_db: None keeps the image budget in memory."""
        self.feed, self.blacklist, self.focus, self.log_path, self.clock = feed, blacklist, focus, log_path, clock
        self.spawn, self.app_category = spawn, app_category
        rules = rules or RulesBackend(RULES)
        self.judge = Judge(rules, judge_log, clock=clock)
        self.share_text = bool(share_text)
        self.vision = vision
        self.budget = Budget(clock, db=budget_db, lock=budget_lock)
        self.windows = {}  # window_id -> {"meta", "hash", "ocr_for", "block": None|"secure_input"|"incognito"}
        self.open = {}  # request_id -> reason of an image request that waits for its upload
        self._failed_releases = set()  # uploads whose reservation is still to be released, tried again at each request
        self._secure = False  # the last heartbeat's secure_input: blocks every window
        self._view = None
        self.observations = {}  # request_id -> record (_request), oldest first
        # +1 at each narrowing of what may be seen (_bump); what an older epoch asked for is dropped
        self.policy_epoch = 0
        self._rules = blacklist.rules()  # each reload builds a new rules dict: its identity is the revision examined
        self._lock = threading.RLock()
        self.log = PrunedLog(log_path, clock)
        self._pending_text_decision = None
        self._focus_decision = None
        self._text_deciding = False
        self._pages = {}  # window_id -> (snapshot_id, page 0's request_id, texts of the pages received so far)
        self.consent = None  # () -> (live permissions, epoch), installed by AgentdServer
        self._consent_scope = None
        self.on_image = None  # takes the image in place of vision.describe

    def _allowed(self, kind):
        if self.consent is None:
            return self.share_text if kind == "window_text" else self.vision is not None
        return self._consent_scope[0][kind]  # what the last _sync_policy() read

    def text(self, body, *, one_shot=False):
        """One validated POST /context/text body."""
        window_id = body["window_id"]
        meta = {k: body.get(k) for k in ("window_id", "app", "bundle_id", "title", "url_host")}
        with self._lock:
            self._expire()
            self._sync_policy()
            count, page = body.get("snapshot_pages", 1), body.get("snapshot_page", 0)
            if count > 1:
                # Only page 0 carries the request id; the last page acts on the joined text.
                if page == 0:
                    self._pages[window_id] = (body["snapshot_id"], body.get("request_id"), [])
                snapshot, request_id, parts = self._pages.get(window_id, (None, None, []))
                if snapshot != body["snapshot_id"] or len(parts) != page:
                    self._pages.pop(window_id, None)
                    return {"accepted": False, "reason": "stale_page"}
                parts.append(body["text"])
                if page == count - 1:
                    del self._pages[window_id]
                body = {**body, "text": "".join(parts), "request_id": request_id}
            final = page == count - 1
            period = tuple(meta.get(k) for k in ("bundle_id", "title", "url_host"))
            answered = self.observations.get(body.get("request_id"))
            checking = answered is not None and answered["window_id"] == window_id and answered["mode"] == "text" \
                and answered["status"] == "pending" and answered["policy_epoch"] == self.policy_epoch
            if body.get("request_id") is not None and body["source"] == "ax" and not checking:
                # nobody asks for it any more
                self._pages.pop(window_id, None)
                return {"accepted": False, "reason": "unknown_request"}
            if one_shot and not (checking and answered.get("_look_window")):
                return {"accepted": False, "reason": "unknown_request"}
            if body["source"] == "ocr":
                # A rejected OCR must not create the window's state: _blocked needs its "meta".
                known = self.windows.get(window_id, {})
                if answered is None or answered["window_id"] != window_id or answered["mode"] not in ("ocr", "text") \
                        or answered["status"] != "pending" or answered["policy_epoch"] != self.policy_epoch \
                        or answered["_reason"] == "low_ax_text" and (answered.get("_period") != period \
                            or known.get("period") != period or answered.get("_ax_hash") != known.get("ax_hash")):
                    return {"accepted": False, "reason": "stale_ocr"}
                if answered["mode"] == "ocr" and self.clock() - answered["requested_at"] > OCR_TTL:
                    self._settle(answered["request_id"], "expired")
                    return {"accepted": False, "reason": "stale_ocr"}
            state = self.windows.setdefault(window_id, {"hash": None, "ocr_for": None})
            if state.get("period") != period:
                state.update(period=period, hash=None, ocr_for=None, ax_hash=None, ax_chars=0,
                             ocr_chars=0, image_taken=False, ocr_decision=None)
                _drop_text(state)  # the old document's text
            state["meta"] = meta
            state["block"] = "incognito" if body.get("incognito") else \
                "secure_input" if body.get("secure_input") else None
            blocked = self._blocked(window_id)
            # An OCR body got here only as its own request's answer.
            if (checking or body["source"] == "ocr") and (final or blocked):
                self._settle(answered["request_id"], "declined" if blocked else "ready", blocked,
                             body["text"] if checking and answered.get("_look_window") and not blocked else None)
            if blocked:
                self._pages.pop(window_id, None)
                return {"accepted": False, "reason": blocked}
            if one_shot or not final:
                return {"accepted": True}
            content = body["text"]
            digest = hashlib.sha256(f"{body['source']}\0{content}".encode()).hexdigest()
            preserve_ocr = body["source"] == "ax" and digest == state.get("ax_hash") and state["ocr_chars"] > 0
            if self._allowed("window_text") and not preserve_ocr:
                state["text"], state["text_ts"], state["text_epoch"] = content, self.clock(), self.policy_epoch
            first_empty = state["hash"] is None and not content.strip()
            focus = self.focus()
            # focus() is None before the gaze dwell and may be another window
            window = {**(focus if focus and focus.get("window_id") == window_id else {}), **meta}
            if self.app_category is not None:
                window["category"] = self.app_category(meta)
            visual = _visual(window)
            if body["source"] == "ax":
                if state.get("ax_hash") != digest:
                    state["ocr_chars"] = 0
                    state["ocr_for"] = None
                state["ax_hash"], state["ax_chars"] = digest, len(content.strip())
                now = self.clock()
                # AX text hash -> when it asked for an OCR; the gap is the window's, across documents
                asked = state["ocr_asked"] = {h: t for h, t in state.get("ocr_asked", {}).items() if now - t < OCR_REPEAT}
                if state["ax_chars"] < AX_MIN and state["ocr_for"] != digest and not visual and not first_empty \
                        and digest not in asked:
                    if now - max(asked.values(), default=now - OCR_GAP) >= OCR_GAP:
                        self._ask_ocr(window_id, state, digest, now)
                    else:
                        # The shell does not post unchanged text again: tick() asks once the gap ends.
                        state["ocr_retry"] = (max(asked.values()) + OCR_GAP, digest, period, self.policy_epoch)
            else:
                state["ocr_chars"] = len(content.strip())
                state["ocr_decision"] = None
            if (digest == state["hash"] or preserve_ocr) and not checking:
                return {"accepted": True}
            if preserve_ocr:
                digest = state["hash"]
            else:
                state["hash"] = digest
            judged = {"app": meta["app"], "source": body["source"], "text_chars": len(content.strip()),
                      "ax_chars": state["ax_chars"], "ocr_chars": state["ocr_chars"], "visual": visual,
                      "first_empty": first_empty, "image_taken": state["image_taken"]}
            if "text_area_ratio" in body:
                judged.update(text_area_ratio=body["text_area_ratio"], window_area=body["window_area"])
            epoch = self.policy_epoch
        def valid():
            with self._lock:
                self._sync_policy()
                focus = self.focus()
                return self.policy_epoch == epoch and self.windows.get(window_id, {}).get("hash") == digest \
                    and focus is not None and focus.get("window_id") == window_id and not self._blocked(window_id)
        def decide():
            with self._lock:
                if not valid():
                    if self.policy_epoch == epoch and state["hash"] == digest and not self._blocked(window_id):
                        self._focus_decision = (window_id, decide)
                    return
                self._focus_decision = None
                judged["visual"] = _visual({**(self.focus() or {}), **meta})
            answers = {a["id"]: a["value"] for a in self.judge.ask(judged, QUESTIONS, valid=valid)["answers"]}
            self._apply_text_decision(window_id, answers, valid)
        with self._lock:
            ocr = self.observations.get(state.get("ocr_request"))
            if body["source"] == "ax" and state["ax_chars"] < AX_MIN and not first_empty and not visual \
                    and ocr is not None and ocr["status"] == "pending":
                state["ocr_decision"] = (ocr["expires_at"], decide)
                return {"accepted": True}
        self._enqueue_text_decision(decide)
        return {"accepted": True}

    def _ask_ocr(self, window_id, state, digest, now):
        state["ocr_for"], state["ocr_asked"][digest] = digest, now
        request_id = self._request(window_id, "ocr", "low_ax_text")
        state["ocr_request"] = request_id

    def _enqueue_text_decision(self, decide):
        # one running and the latest pending decision, not one thread per changed text
        with self._lock:
            self._pending_text_decision = decide
            if self._text_deciding:
                return
            self._text_deciding = True
        def drain():
            while True:
                with self._lock:
                    pending, self._pending_text_decision = self._pending_text_decision, None
                    if pending is None:
                        self._text_deciding = False
                        return
                try:
                    pending()
                except Exception:  # retain local capture rules; continue with the newest observation
                    LOG.warning("capture text decision failed", exc_info=True)
        self.spawn(drain)

    def _apply_text_decision(self, window_id, answers, valid):
        with self._lock:
            if not valid():
                return
            repeat_due = self.on_image is not None and self.clock()-self.windows[window_id].get('image_at',0)>=30
            if answers["need_image"] and self.vision is not None and not self._blocked(window_id) \
                    and (not self.windows[window_id]["image_taken"] or repeat_due) \
                    and not any(r["window_id"] == window_id and r["mode"] == "image" and r["status"] == "pending"
                                and r["_period"] == self.windows[window_id]["period"]
                                and r["policy_epoch"] == self.policy_epoch for r in self.observations.values()):
                self._image_request(window_id, "judge")

    def look(self, window_id=None, mode="text", named=None):
        """An image of the focus window without the judge. window_id: that window's text, or its image in mode "image".
        named: what the blacklist judges when no beat or text told of the window."""
        with self._lock:
            self._sync_policy()
            if (window_id is None or mode == "image") and (self.vision is None or not self._allowed("screenshots")):
                return 409, {"error": "vision_off", "status": "unavailable"}
            window = self.focus() if window_id is None else {"window_id": window_id}
            if self._secure:
                return 409, {"error": "blocked", "reason": "secure_input", "status": "declined"}
            if window is None:
                return 409, {"error": "no_focus", "status": "unavailable"}
            if window == HIDDEN or window.get("window_id") is None:
                return 409, {"error": "blocked", "reason": "blacklisted", "status": "declined"}
            blocked = self._blocked(window["window_id"])
            if blocked:
                return 409, {"error": "blocked", "reason": blocked, "status": "declined"}
            if window_id is not None and mode == "text":
                if not self._allowed("window_text"):
                    return 409, {"error": "permission_unavailable", "status": "unavailable"}
                request_id = self._request(window_id, "text", "look_window")
                self.observations[request_id]["_look_window"] = True
                return 202, {"request_id": request_id, "status": "pending"}
            if window_id is not None and window_id not in self.windows and (self.focus() or {}).get("window_id") != window_id:
                if not named or not (named.get("app") or named.get("bundle_id")):
                    # No metadata to check against the blacklist: the image could show a hidden app.
                    return 409, {"error": "blocked", "reason": "unknown_window", "status": "declined"}
                if self.blacklist.hides(named):
                    return 409, {"error": "blocked", "reason": "blacklisted", "status": "declined"}
            reason = "look" if window_id is None else "look_window"
            denied, request_id = self._image_request(window["window_id"], reason, named)
            if denied:
                return 409, {"error": denied, "status": "unavailable"}
            return 202, {"request_id": request_id, "status": "pending"}

    def readable(self, window_id):
        """None, or why privacy keeps the window unread (secure input, blacklist, incognito); share settings aside."""
        with self._lock:
            self._sync_policy()
            return self._blocked(window_id)

    def image(self, request_id, window_id, image, url_host=None):
        with self._lock:
            self._expire()
            reason = self.open.get(request_id)
            if reason is None or self.observations[request_id]["window_id"] != window_id:
                return 404, {"error": "unknown_request"}
            self._sync_policy()
            blocked = "blacklisted" if url_host and self.blacklist.hides_domain(url_host) else \
                self._blocked(window_id)
            if request_id not in self.open:  # cancelled by a policy change found just now
                return 404, {"error": "unknown_request"}
            del self.open[request_id]
            if blocked:
                self.budget.release(request_id)
                self._settle(request_id, "declined", blocked)
                return 409, {"error": "blocked", "reason": blocked, "status": "declined"}
            meta = self.observations[request_id]["_meta"]
            if url_host:  # forget_hidden judges the request by the host its upload named too
                meta["url_host"] = url_host
            epoch = self.policy_epoch
            if self.on_image is None:
                self.budget.sent(request_id)
            self._log("upload", window_id, reason, request_id)
        if self.on_image is not None:
            try:
                ident = self.on_image(window_id, request_id, image, meta,
                                      consent=_image_consent(reason), budget=self.budget,
                                      capture_valid=lambda: epoch == self.policy_epoch and not self._secure
                                      and self.observations.get(request_id, {}).get("status") == "pending")
                with self._lock:
                    state = self.windows.get(window_id)
                    if state is not None:
                        state["image_at"] = self.clock()
                    if ident:
                        self._settle(request_id, "ready", text="Raw image captured; read this revision with observation_image. Ongoing understanding is still processing it.")
                    else:
                        self.budget.release(request_id)
                        self._settle(request_id, "cancelled", "observation_not_permitted")
            except sqlite3.Error:
                with self._lock:
                    self._settle(request_id, "failed", "capture_failed")
                    self._failed_releases.add(request_id)
                    # A failed release propagates; the request stays in _failed_releases for the next admission.
                    self._release_failed_image(request_id)
                raise
        else:
            threading.Thread(target=self._describe, args=(window_id, request_id, image, reason in LOOKS),
                             daemon=True).start()
        return 202, {"accepted": True, "request_id": request_id, "status": "pending"}

    def refresh(self, mode='text', window_id=None):
        with self._lock:
            self._sync_policy()
            focus=self.focus()
            if not focus or focus.get('window_id') is None or window_id is not None and window_id!=focus['window_id']:
                return {'state':'unavailable','reason':'source_not_current'}
            ident=focus['window_id']
            blocked=self._blocked(ident)
            if blocked: return {'state':'unavailable','reason':blocked}
            if mode=='image':
                denied,request=self._image_request(ident,'observation_refresh')
                return {'state':'resource_limited' if denied else 'pending','reason':denied,'request_id':request}
            if not self._allowed('window_text'):
                return {'state':'unavailable','reason':'permission_unavailable'}
            return {'state':'pending','request_id':self._request(ident,mode,'observation_refresh')}

    def failure(self, request_id, window_id, error):
        """error: a FAILURES key, or a TEXT_FAILURES key for a look_window text request."""
        with self._lock:
            self._expire()
            record = self.observations.get(request_id)
            if record is None or record["window_id"] != window_id or record["status"] != "pending" \
                    or not (record["mode"] == "ocr" or record.get("_look_window") or request_id in self.open):
                return 404, {"error": "unknown_request"}
            status = (TEXT_FAILURES if record.get("_look_window") else FAILURES).get(error)
            if status is None:
                return 400, {"error": "invalid_payload"}
            if self.open.pop(request_id, None) is not None:
                self.budget.release(request_id)
            self._settle(request_id, status, error)
            state = self.windows.get(window_id, {})
            held = state.get("ocr_decision")
            if held is not None and state.get("ocr_request") == request_id:
                # The decision that waited for this OCR runs at the next tick.
                state["ocr_decision"] = (self.clock(), held[1])
            self._log("failure", window_id, error, request_id)
            return 200, {"request_id": request_id, "status": status}

    def tick(self):
        with self._lock:
            self._sync_policy()
            self._expire()
            pending = self._focus_decision
            focus = self.focus() if pending is not None else None
            if pending is not None and focus is not None and focus.get("window_id") == pending[0]:
                self._focus_decision = None
                pending[1]()
            now = self.clock()
            for window_id, state in self.windows.items():
                if "text_ts" in state and now - state["text_ts"] > WINDOW_TEXT_FRESH:
                    _drop_text(state)
                pending = state.get("ocr_decision")
                if pending is not None and pending[0] <= now:
                    state["ocr_decision"] = None
                    pending[1]()
                retry = state.get("ocr_retry")
                if retry is not None and retry[0] <= now:
                    _, digest, period, epoch = retry
                    focus = self.focus()
                    if self._blocked(window_id) or epoch != self.policy_epoch or state["period"] != period \
                            or state["ax_hash"] != digest or state["ocr_for"] == digest:
                        state["ocr_retry"] = None
                    elif focus is not None and focus.get("window_id") == window_id:
                        state["ocr_retry"] = None
                        self._ask_ocr(window_id, state, digest, now)

    def secure_input(self, on):
        """on holds until a heartbeat says False."""
        with self._lock:
            if on and not self._secure:
                self._bump()
            self._secure = bool(on)

    def window_text(self):
        """{"app", "title", "text"} of the focus window while fresh and shared, else None."""
        with self._lock:
            self._sync_policy()
            if not self._allowed("window_text"):
                return None
            state = self._focus_text()
            return state and {"app": state["meta"]["app"], "title": state["meta"]["title"], "text": state["text"]}

    def forget_window_text(self):
        """False when there is none."""
        if not self.share_text:
            return False
        with self._lock:
            self._sync_policy()
            state = self._focus_text()
            if state is None:
                return False
            _drop_text(state)
            return True

    def _focus_text(self):
        window = self.focus()
        if window is None or window == HIDDEN or window.get("window_id") is None:
            return None
        state = self.windows.get(window["window_id"])
        if state is None or "text" not in state or self._blocked(window["window_id"]) \
                or state["text_epoch"] != self.policy_epoch \
                or self.clock() - state["text_ts"] > WINDOW_TEXT_FRESH:
            return None
        return state

    def view(self):
        """The latest vision description while its window has the focus and nothing blocks it, else None."""
        with self._lock:
            self._sync_policy()
            view = self._view
            if view is None or self._blocked(view["window_id"]) or view["policy_epoch"] != self.policy_epoch:
                return None
            window = self.focus()
            if window is None or window.get("window_id") != view["window_id"]:
                return None
            return view

    def forget_view(self):
        """False when there is none."""
        with self._lock:
            view = self.view()
            if view is None:
                return False
            self._view = None
            record = self.observations.get(view["request_id"])
            if record is not None:
                record["text"], record["reason"] = None, "deleted"
            return True

    def result(self, request_id):
        """pending, ready, declined, unavailable, expired, cancelled, failed or "unknown"."""
        with self._lock:
            self._expire()
            record = self.observations.get(request_id)
            return "unknown" if record is None else record["status"]

    def observation(self, request_id):
        with self._lock:
            self._sync_policy()
            self._expire()
            record = self.observations.get(request_id)
            return None if record is None else {k: v for k, v in record.items() if not k.startswith("_")}

    def observations_snapshot(self):
        with self._lock:
            self._sync_policy()
            self._expire()
            return [{k: v for k, v in r.items() if not k.startswith("_")} for r in self.observations.values()]

    def diagnostic_observation(self, request_id, *, paused=False, fresh_seconds=300):
        """Detail for the local UI, never pixels; policy and blacklist are checked again."""
        with self._lock:
            self._sync_policy()
            self._expire()
            record = self.observations.get(request_id)
            if record is None:
                return None
            blocked = self._blocked(record["window_id"]) or self.blacklist.hides(record.get("_meta") or {})
            allowed = self._allowed(_image_consent(record["_reason"])) and not blocked and record["policy_epoch"] == self.policy_epoch
            text = (record["text"] if allowed and record["mode"] == "image" else None) or ""
            current = self.view() if allowed and not paused else None
            current = bool(current and current["request_id"] == request_id and self.clock() - current["ts"] <= fresh_seconds)
            return {
                "request_id": request_id, "mode": record["mode"], "status": record["status"],
                "reason": record["reason"], "app": record["app"] if allowed else None,
                "requested_at": record["requested_at"], "observed_at": record["observed_at"],
                "current": current, "description": text[:4000] or None, "description_truncated": len(text) > 4000,
                "content_available": bool(text),
            }

    def cancel(self, request_id, reason):
        """Whether an image or look_window text request was still open."""
        with self._lock:
            if self.open.pop(request_id, None) is not None:
                self.budget.release(request_id)
            else:
                record = self.observations.get(request_id)
                if record is None or not record.get("_look_window") or record["status"] != "pending":
                    return False
            self._settle(request_id, "cancelled", reason)
            return True

    def withdraw(self, reason):
        with self._lock:
            for request_id, record in self.observations.items():
                if record["mode"] == "ocr" and record["status"] == "pending":
                    state = self.windows.get(record["window_id"])
                    if state is not None and state.get("ocr_request") == request_id:
                        state["ocr_decision"] = None
                    self._settle(request_id, "cancelled", reason)
                else:
                    self.cancel(request_id, reason)

    def clear(self):
        with self._lock:
            self._bump()
            for record in self.observations.values():
                record.pop("_meta", None)
            self._pages.clear()

    def forget_since(self, cutoff):
        """Returns the number of requests dropped."""
        with self._lock:
            self.log.forget_since(cutoff)
            self.judge.forget_since(cutoff)
            self._pages.clear()  # pages of a snapshot still arriving hold text of the span
            # An image uploaded and not yet stored or described is of the span, whenever it was asked for.
            for request_id, record in self.observations.items():
                if record["mode"] == "image" and record["status"] == "pending" and request_id not in self.open:
                    self._settle(request_id, "cancelled", "deleted")
            if self._view is not None and self._view["ts"] >= cutoff:
                self._view = None
            for state in self.windows.values():
                if "text_ts" in state and state["text_ts"] >= cutoff:
                    _drop_text(state)
            return self._drop([r for r, record in self.observations.items()
                               if max(record["requested_at"], record["observed_at"] or 0) >= cutoff])

    def forget_hidden(self, hides, field=None, delete_existing=True):
        """Returns the number of requests dropped."""
        with self._lock:
            self._sync_policy()
            hidden = {w for w, state in self.windows.items() if hides(state["meta"])}
            self.judge.forget_hidden(hides, field)
            for window_id in hidden:
                self._pages.pop(window_id, None)
            if not delete_existing:
                return 0
            # A request is of the document it was made for; one whose metadata clear() dropped is of its window's.
            dropped = {r for r, record in self.observations.items()
                       if hides(record.get("_meta") or self.windows.get(record["window_id"], {}).get("meta") or {})}
            kept = set(self.observations) - dropped
            self.log.forget_where(lambda row: row.get("request_id") in kept
                                  or row.get("window_id") not in hidden and row.get("request_id") not in dropped)
            return self._drop(list(dropped))

    def _drop(self, request_ids):
        for request_id in request_ids:
            record = self.observations[request_id]
            state = self.windows.get(record["window_id"])
            if state is not None and state.get("ocr_request") == request_id:
                state["ocr_decision"] = None
            del self.observations[request_id]
            if self.open.pop(request_id, None) is not None:
                self.budget.release(request_id)
        return len(request_ids)

    def _sync_policy(self):
        rules = self.blacklist.rules()
        scope = self.consent() if self.consent is not None else None
        bump = False
        if rules is not self._rules:
            bump = not _widened(self._rules, rules)
            self._rules = rules
        if scope != self._consent_scope:
            prev = self._consent_scope
            self._consent_scope = scope
            if prev is None:
                perms, _ = scope
                had_data = bool(self.observations or self.open or self._view is not None
                                or any("text" in s for s in self.windows.values()))
                if had_data and ((self.share_text and not perms["window_text"])
                                 or (self.vision is not None and not (perms["screenshots"] or perms["background_screenshots"]))):
                    bump = True
            else:
                prev_perms, prev_epoch = prev
                perms, epoch = scope
                revoked = any(prev_perms.get(k) and not perms.get(k) for k in prev_perms)
                if revoked or (perms == prev_perms and epoch != prev_epoch):
                    bump = True
        if bump:
            self._bump()

    def _bump(self):
        """Nothing seen or asked for under the previous policy is used any more."""
        self.policy_epoch += 1
        self._pending_text_decision = self._focus_decision = None
        self._view = None
        self._pages.clear()
        for request_id in self.open:
            self.budget.release(request_id)
        self.open.clear()
        for request_id, record in self.observations.items():
            self._settle(request_id, "cancelled", "policy_changed")
            if record["text"] is not None:
                record["text"], record["reason"] = None, "policy_changed"
            record.pop("_period", None)
            record.pop("_ax_hash", None)
        for state in self.windows.values():
            _drop_text(state)
            state["hash"] = state["ocr_for"] = state["ax_hash"] = None
            state["ocr_decision"] = None

    def _blocked(self, window_id):
        """None, or why nothing of this window may be requested or kept."""
        if self._secure:
            return "secure_input"
        state = self.windows.get(window_id)
        if state is None:
            return None
        return "blacklisted" if self.blacklist.hides(state["meta"]) else state["block"]

    def _image_request(self, window_id, reason, named=None):
        if not self._allowed(_image_consent(reason)):
            return "vision_off", None
        for failed in tuple(self._failed_releases):
            self._release_failed_image(failed)
        denied = self.budget.check(look=reason in LOOKS)
        if denied:
            self._log("deny", window_id, denied)
            return denied, None
        request_id = self._request(window_id, "image", reason, named)
        self._log("request", window_id, reason, request_id)
        return None, request_id

    def _release_failed_image(self, request_id):
        self.budget.release(request_id)
        self._failed_releases.discard(request_id)

    def _request(self, window_id, mode, reason, named=None):
        request_id, now = secrets.token_hex(6), self.clock()
        state, focus = self.windows.get(window_id, {}), self.focus()
        meta = state.get("meta") or (focus if focus and focus.get("window_id") == window_id else named) or {}
        record = {
            "request_id": request_id, "mode": mode, "purpose": "current", "window_id": window_id,
            "app": meta.get("app"), "requested_at": now, "observed_at": None,
            "expires_at": now + (OCR_TTL if mode == "ocr" else IMAGE_TTL),
            "policy_epoch": self.policy_epoch, "status": "pending", "reason": None, "text": None,
            "_meta": {k: meta.get(k) for k in ("app", "bundle_id", "title", "url_host")},
            "_reason": reason, "_period": state.get("period"), "_ax_hash": state.get("ax_hash")}
        oldest = next(iter(self.observations)) if len(self.observations) >= RESULTS_MAX else None
        if mode == "image":
            self.budget.reserve(request_id, reason in LOOKS, release_id=oldest if oldest in self.open else None)
            self.open[request_id] = reason
        elif oldest in self.open:
            self.budget.release(oldest)
        if oldest is not None:
            del self.observations[oldest]
            self.open.pop(oldest, None)
        self.observations[request_id] = record
        self.feed.publish("request", {"request_id": request_id, "window_id": window_id, "mode": mode,
                                      "reason": reason})
        return request_id

    def _describe(self, window_id, request_id, image, user):
        with self._lock:
            self._sync_policy()
            record = self.observations.get(request_id)
            if record is None or record["status"] != "pending" or not self._allowed(_image_consent(record["_reason"])):
                return
            vision = self.vision  # POST /settings/changed may take it away under the lock
        try:
            text = vision.describe(image, user=user)
        except Exception as e:  # a failed look also drops this window's previous view
            self._log("vision_error", window_id, type(e).__name__, request_id)
            with self._lock:
                self._settle(request_id, "failed", "vision_error")
                if self._view is not None and self._view["window_id"] == window_id:
                    self._view = None
            return
        with self._lock:
            self._sync_policy()
            record = self.observations.get(request_id)
            # Cancelled, or asked for under an older policy: the description is dropped.
            if record is None or record["status"] != "pending" or record["policy_epoch"] != self.policy_epoch:
                return
            self._settle(request_id, "ready", text=text)
            # A late description of a window that lost the focus must not replace the focus window's view.
            focus = self.focus()
            newest = next(i for i, r in reversed(self.observations.items())
                          if r["mode"] == "image" and r["window_id"] == window_id)
            if newest == request_id and focus is not None and focus.get("window_id") == window_id:
                self._view = {"window_id": window_id, "request_id": request_id, "text": text, "ts": self.clock(),
                              "policy_epoch": self.policy_epoch}

    def _settle(self, request_id, status, reason=None, text=None):
        """Settling a settled record again is a no-op."""
        record = self.observations.get(request_id)
        if record is None or record["status"] != "pending":
            return
        record.update(status=status, reason=reason, text=text)
        state = self.windows.get(record["window_id"])
        if record["mode"] == "image" and status == "ready" and state is not None \
                and record["policy_epoch"] == self.policy_epoch and record["_period"] == state.get("period"):
            state["image_taken"] = True
        if status not in ("expired", "cancelled"):
            record["observed_at"] = self.clock()

    def _expire(self):
        now = self.clock()
        for request_id, record in self.observations.items():
            if record["expires_at"] < now and (record["mode"] != "image" or request_id in self.open):
                if self.open.pop(request_id, None) is not None:
                    self.budget.release(request_id)
                self._settle(request_id, "expired")

    def truncate_log(self):
        """False without a file."""
        with self._lock:
            return self.log.truncate()

    def _log(self, event, window_id, reason, request_id=None):
        # ids and reasons only: never window text or image bytes
        record = {"ts": self.clock(), "event": event, "window_id": window_id, "reason": reason,
                  "request_id": request_id}
        with self._lock:
            self.log.append(record)
