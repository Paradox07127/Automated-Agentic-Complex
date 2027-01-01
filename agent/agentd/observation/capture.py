import hashlib
import logging
import math
import re
import secrets
import sqlite3
import threading
import time

from character.behavior import category
from infra.fault import slip
from observation.blacklist import HIDDEN, TITLE_MAX

MIN_INTERVAL = 5.0  # seconds between two background pictures
PER_DAY = 1500  # looks and background pictures together, in 24 hours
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
TEXT_KEYS = ("text", "source", "text_ts", "text_epoch", "record")
META = ("window_id", "app", "bundle_id", "title", "url_host")
# permission_denied: the system's; blocked: the shell's own no, by the switches, the lists, a private window or a pause
FAILURES = {"capture_failed": "failed", "permission_denied": "declined", "blocked": "declined", "window_gone": "unavailable"}
LOOKS = ("look", "look_window")
TEXT_FAILURES = {**FAILURES, "ax_unavailable": "unavailable", "ax_empty": "unavailable"}
PICTURE_REPEAT = 300.0  # seconds before a window that needs a picture is taken again; a summary of ten minutes reads the last few


def need_image(judged):
    """Whether a window's text does not show what the window is doing."""
    return (judged["visual"] or judged["first_empty"]
            or judged["ax_chars"] < IMAGE_MIN and judged["ocr_chars"] < IMAGE_MIN
            or judged["text_area_ratio"] < TEXT_AREA_MIN and judged["window_area"] >= WINDOW_AREA_MIN)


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
    def __init__(self, db, clock=time.time):
        self.db, self.clock = db, clock
        self._lock = db.lock
        now = clock()
        with self._lock:
            # Request ids live only in the process that made them: one still reserved here can never settle.
            db.execute("UPDATE capture_budget SET state = 'released', settled_at = ? WHERE state = 'reserved'", (now,))
            db.commit()
            self.held = dict(db.execute("SELECT request_id, reserved_at FROM capture_budget"
                                        " WHERE state IN ('reserved', 'sent') AND reserved_at > ?"
                                        " ORDER BY reserved_at", (now - 86400,)))

    def check(self, look=False):
        """None when one more upload fits, else the limit's name. look skips the interval."""
        now = self.clock()
        with self._lock:
            self.held = {r: t for r, t in self.held.items() if t > now - 86400}
            held, last = len(self.held), max(self.held.values(), default=-math.inf)
        if held >= PER_DAY:
            return "daily_cap"
        return "min_interval" if not look and now - last < MIN_INTERVAL else None

    def reserve(self, request_id, look=False, *, release_id=None):
        now = self.clock()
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

    def release(self, request_id):
        with self._lock:
            if self._settle(request_id, "released"):
                self.held.pop(request_id, None)

    def today(self):
        since = self.clock() - 86400
        with self._lock:
            counts = dict(self.db.execute("SELECT state, COUNT(*) FROM capture_budget WHERE reserved_at > ?"
                                          " GROUP BY state", (since,)))
        return {"used": counts.get("sent", 0), "reserved": counts.get("reserved", 0),
                "released": counts.get("released", 0), "limit": PER_DAY}

    def _settle(self, request_id, state):
        with self._lock, self.db:
            return self._mark_settled(request_id, state, self.clock())

    def _mark_settled(self, request_id, state, now):
        return bool(self.db.execute("UPDATE capture_budget SET state = ?, settled_at = ?"
                                    " WHERE request_id = ? AND state = 'reserved'",
                                    (state, now, request_id)).rowcount)

TICKING = re.compile(r"[(\[]\d+\+?[)\]]|\d+(?:[.,]\d+)?\s?%|\d+(?::\d\d)+")


def _visual(window):
    return category(window) in ("canvas", "video", "remote_desktop", "game") \
        or (window.get("category") or "").rsplit(".", 1)[-1] in ("video", "graphics-design")


def _drop_text(state):
    for key in TEXT_KEYS:
        state.pop(key, None)


def _drop_document(state):
    _drop_text(state)
    state.update(hash=None, ocr_for=None, ax_hash=None, ax=None, ocr_chars=0, judged=None, need_image=False)


def _period(meta):
    """What tells one document from another in a window: its title without what changes by itself, a spinner, a clock, a count or a share."""
    title = TICKING.sub("", (meta.get("title") or "")[:TITLE_MAX])  # a focus window's title ends there
    return meta.get("bundle_id"), "".join(filter(str.isalnum, title)), meta.get("url_host")


def _image_consent(reason):
    return "screenshots" if reason in LOOKS else "background_screenshots"


def _widened(old, new):
    return "all" not in new and all(set(new[k]) <= set(old[k]) for k in ("bundles", "names", "domains", "titles"))


class CaptureManager:
    def __init__(self, feed, blacklist, focus, budget_db, clock=time.time, vision=None, share_text=False,
                 app_category=None):
        """focus() -> the scrubbed focus window or None; app_category(window) -> its declared category or None.
        vision: None for no image requests at all."""
        self.feed, self.blacklist, self.focus, self.clock = feed, blacklist, focus, clock
        self.app_category = app_category
        self.share_text = bool(share_text)
        self.vision = vision
        self.budget = Budget(budget_db, clock)
        self.windows = {}
        self.open = {}
        self._failed_releases = set()
        self._secure = False
        self._view = None
        self.observations = {}
        self.policy_epoch = 0
        self._rules = blacklist.rules()
        self._lock = threading.RLock()
        self.consent = None
        self._consent_scope = None
        self.on_image = None

    def _allowed(self, kind):
        if self.consent is None:
            return self.share_text if kind == "window_text" else self.vision is not None
        return self._consent_scope[0][kind]

    def text(self, body, *, one_shot=False):
        window_id = body["window_id"]
        with self._lock:
            self._expire()
            self._sync_policy()
            period = _period(body)
            answered = self.observations.get(body.get("request_id"))
            checking = answered is not None and answered["window_id"] == window_id and answered["mode"] == "text" \
                and answered["status"] == "pending" and answered["policy_epoch"] == self.policy_epoch
            named = checking and answered["_reason"] == "look_window"
            if body.get("request_id") is not None and body["source"] == "ax" and not checking:
                return {"accepted": False, "reason": "unknown_request"}
            if one_shot and not named:
                return {"accepted": False, "reason": "unknown_request"}
            if body["source"] == "ocr":
                # A rejected OCR must not create the window's state: _blocked needs its "meta".
                known = self.windows.get(window_id, {})
                if answered is None or answered["window_id"] != window_id or answered["mode"] != "ocr" \
                        or answered["status"] != "pending" or answered["policy_epoch"] != self.policy_epoch \
                        or answered.get("_period") != period or known.get("period") != period \
                        or answered.get("_ax_hash") != known.get("ax_hash"):
                    return {"accepted": False, "reason": "stale_ocr"}
                if self.clock() - answered["requested_at"] > OCR_TTL:
                    self._settle(answered["request_id"], "expired")
                    return {"accepted": False, "reason": "stale_ocr"}
            state = self._window(body)
            meta = state["meta"]
            state["block"] = "incognito" if body.get("incognito") else \
                "secure_input" if body.get("secure_input") else None
            blocked = self._blocked(window_id)
            if named:
                answered["_one_shot"] = one_shot or answered["_one_shot"]
                answered["_period"] = period
            if checking or body["source"] == "ocr":
                self._settle(answered["request_id"], "declined" if blocked else "ready", blocked,
                             body["text"] if named and not blocked and not answered.get("_left") else None)
            if blocked:
                return {"accepted": False, "reason": blocked}
            if named and answered["_one_shot"]:
                return {"accepted": True, "one_shot": True}
            content = body["text"]
            chars = len(content.strip())
            digest = hashlib.sha256(f"{body['source']}\0{content}".encode()).hexdigest()
            preserve_ocr = body["source"] == "ax" and digest == state.get("ax_hash") and state["ocr_chars"] > 0
            preserve_ax = body["source"] == "ocr" and not chars
            if self._allowed("window_text") and not preserve_ocr and not preserve_ax:
                state.update(text=content, source=body["source"], text_ts=self.clock(), text_epoch=self.policy_epoch, record=None)
            first_empty = state["hash"] is None and not chars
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
                state["ax_hash"] = digest
                state["ax"] = {"ax_chars": chars, "first_empty": first_empty,
                               "text_area_ratio": body.get("text_area_ratio", 1.0), "window_area": body.get("window_area", 0)}
                now = self.clock()
                asked = state["ocr_asked"] = {h: t for h, t in state.get("ocr_asked", {}).items() if now - t < OCR_REPEAT}
                if chars < AX_MIN and state["ocr_for"] != digest and not visual and not first_empty \
                        and digest not in asked:
                    if now - max(asked.values(), default=now - OCR_GAP) >= OCR_GAP:
                        self._ask_ocr(window_id, state, digest, now)
                    else:
                        state["ocr_retry"] = (max(asked.values()) + OCR_GAP, digest, period, self.policy_epoch)
            else:
                state["ocr_chars"] = chars
            if (digest == state["hash"] or preserve_ocr) and not checking:
                return {"accepted": True}
            if not preserve_ocr:
                state["hash"] = digest
            state["judged"] = {**state["ax"], "ocr_chars": state["ocr_chars"]}
            ocr = self.observations.get(state.get("ocr_request"))
            awaits_ocr = body["source"] == "ax" and chars < AX_MIN and not first_empty and not visual \
                and ocr is not None and ocr["status"] == "pending"
            state["judge_at"] = ocr["expires_at"] if awaits_ocr else self.clock()
            self._judge()
            return {"accepted": True}

    def _window(self, meta, *, create=True):
        """Under the lock: the state of meta's window, a new one when it shows something else now."""
        window_id, period = meta["window_id"], _period(meta)
        if self._view is not None and self._view["window_id"] == window_id and self._view["_period"] != period:
            self._view = None
        state = self.windows.get(window_id)
        if not create and (state is None or state["period"] == period):
            return state
        if state is None:
            state = self.windows[window_id] = {"block": None}
        if state.get("period") != period:
            _drop_document(state)
            state.update(period=period, image_at=-math.inf)
        state["meta"] = {k: meta.get(k) for k in META}
        return state

    def _ask_ocr(self, window_id, state, digest, now):
        state["ocr_for"], state["ocr_asked"][digest] = digest, now
        request_id = self._request(window_id, "ocr", "low_ax_text")
        state["ocr_request"] = request_id

    def _judge(self, away=False):
        """Under the lock: whether the focused window's new text needs a picture, and asks for one that is due."""
        focus = self.focus() or {}
        window_id = focus.get("window_id")
        if window_id is not None and not self._allowed("window_text") and self._allowed("background_screenshots"):
            self._window(focus)["need_image"] = True  # no text comes to judge it by
        state = self.windows.get(window_id)
        if state is None or state["period"] != _period(focus):
            return
        if state["judged"] is not None and self.clock() >= state["judge_at"]:
            judged, state["judged"] = state["judged"], None
            if self._blocked(window_id):
                return
            state["need_image"] = need_image({**judged, "visual": _visual({**focus, **state["meta"]})})
        if state["need_image"] and not away and self.clock() - state["image_at"] >= PICTURE_REPEAT \
                and not self._blocked(window_id) and not self._image_pending(window_id):
            self._image_request(focus, "judge")

    def _image_pending(self, window_id):
        return any(r["window_id"] == window_id and r["mode"] == "image" and r["status"] == "pending"
                   and r["_period"] == self.windows[window_id]["period"] and r["policy_epoch"] == self.policy_epoch
                   for r in self.observations.values())

    def look(self, window_id=None, mode="text", named=None, *, one_shot=False):
        with self._lock:
            self._sync_policy()
            if (window_id is None or mode == "image") and (self.vision is None or not self._allowed("screenshots")):
                return 409, {"error": "vision_off", "status": "unavailable"}
            focus = self.focus()
            window = focus if window_id is None else {"window_id": window_id}
            if self._secure:
                return 409, {"error": "blocked", "reason": "secure_input", "status": "declined"}
            if window is None:
                return 409, {"error": "no_focus", "status": "unavailable"}
            if window == HIDDEN or window.get("window_id") is None:
                return 409, {"error": "blocked", "reason": "blacklisted", "status": "declined"}
            blocked = self._blocked(window["window_id"])
            if blocked:
                return 409, {"error": "blocked", "reason": blocked, "status": "declined"}
            focused = focus if focus and focus.get("window_id") == window["window_id"] else None
            if window_id is not None and mode == "text":
                if not self._allowed("window_text"):
                    return 409, {"error": "permission_unavailable", "status": "unavailable"}
                request_id = self._request(window_id, "text", "look_window", named or focused)
            else:
                reason = "look" if window_id is None else "look_window"
                if focused:
                    target = focused
                elif named and (named.get("app") or named.get("bundle_id")):
                    if self.blacklist.hides(named):
                        return 409, {"error": "blocked", "reason": "blacklisted", "status": "declined"}
                    target = {**named, "window_id": window_id}
                elif window_id in self.windows:
                    target = self.windows[window_id]["meta"]
                else:
                    return 409, {"error": "blocked", "reason": "unknown_window", "status": "declined"}
                denied, request_id = self._image_request(target, reason)
                if denied:
                    return 409, {"error": denied, "status": "unavailable"}
            self.observations[request_id]["_one_shot"] = one_shot
            return 202, {"request_id": request_id, "status": "pending"}

    def image_after_text(self, request_id, paused):
        with self._lock:
            self._sync_policy()
            record = self.observations.get(request_id)
            if record is None or record["mode"] != "text" or record["_reason"] != "look_window" \
                    or record["policy_epoch"] != self.policy_epoch or record["reason"] not in ("ax_empty", "ax_unavailable"):
                return None
            _, answer = self.look(window_id=record["window_id"], mode="image", named=record["_meta"],
                                  one_shot=paused or record["_one_shot"])
            return answer.get("request_id")

    def readable(self, window_id):
        """None, or why privacy keeps the window unread (secure input, blacklist, incognito); share settings aside."""
        with self._lock:
            self._sync_policy()
            return self._blocked(window_id)

    def asked(self, body):
        """Which of LOOKS, the user's own open asks, body answers, or None. A pause does not hold back look_window, which names its window."""
        with self._lock:
            record = self.observations.get(body.get("request_id"))
            return record["_reason"] if record is not None and record["_reason"] in LOOKS and record["status"] == "pending" else None

    def image(self, request_id, window_id, image, url_host=None, keep=True):
        """keep False, during a pause: for the turn that asked, stored nowhere."""
        with self._lock:
            self._expire()
            reason = self.open.get(request_id)
            if reason is None or self.observations[request_id]["window_id"] != window_id:
                return 404, {"error": "unknown_request"}
            self._sync_policy()
            blocked = "blacklisted" if url_host and self.blacklist.hides_domain(url_host) else \
                self._blocked(window_id)
            if request_id not in self.open:
                return 404, {"error": "unknown_request"}
            del self.open[request_id]
            if blocked:
                self.budget.release(request_id)
                self._settle(request_id, "declined", blocked)
                return 409, {"error": "blocked", "reason": blocked, "status": "declined"}
            record = self.observations[request_id]
            if not keep:
                record["_one_shot"] = True
            keep = not record.get("_one_shot")
            meta = record["_meta"]
            if url_host:
                meta["url_host"] = url_host
                record["_period"] = _period(meta)
            look = reason in LOOKS
            if look:
                self.budget.sent(request_id)
        stored = None

        def valid():
            return record["policy_epoch"] == self.policy_epoch and not self._secure \
                and self.observations.get(request_id) is record and record["status"] == "pending"

        try:
            stored = keep and self.on_image is not None and self.on_image(
                window_id, request_id, image, meta, consent=_image_consent(reason),
                capture_valid=lambda: valid() and not record.get("_one_shot"))
        except sqlite3.Error:
            if not look:
                with self._lock:
                    self._settle(request_id, "failed", "capture_failed")
                    self._failed_releases.add(request_id)
                    self._release_failed_image(request_id)
            raise
        finally:
            if look:
                self._looked(record, image, keep, stored or None, valid)
        with self._lock:
            if stored and not look:
                self.budget.sent(request_id)
                self._settle(request_id, "ready")
            elif not look:
                self.budget.release(request_id)
                self._settle(request_id, "cancelled", "observation_not_permitted")
        return 202, {"accepted": True, "request_id": request_id, "status": "pending"}

    def failure(self, request_id, window_id, error):
        with self._lock:
            self._expire()
            record = self.observations.get(request_id)
            if record is None or record["window_id"] != window_id or record["status"] != "pending" \
                    or record["mode"] == "image" and request_id not in self.open:
                return 404, {"error": "unknown_request"}
            status = (TEXT_FAILURES if record["mode"] == "text" else FAILURES).get(error)
            if status is None:
                return 400, {"error": "invalid_payload"}
            if self.open.pop(request_id, None) is not None:
                self.budget.release(request_id)
            self._settle(request_id, status, error)
            state = self.windows.get(window_id, {})
            if state.get("ocr_request") == request_id:
                state["judge_at"] = self.clock()
            return 200, {"request_id": request_id, "status": status}

    def tick(self, away=False):
        with self._lock:
            self._sync_policy()
            self._expire()
            self._judge(away)
            now = self.clock()
            for window_id, state in self.windows.items():
                if "text_ts" in state and now - state["text_ts"] > WINDOW_TEXT_FRESH:
                    _drop_text(state)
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
        with self._lock:
            if on and not self._secure:
                self._bump()
            self._secure = bool(on)

    def window_text(self):
        """{"app", "title", "text", "source", "record"} of the focus window while fresh and shared, else None. source: "ax", whose text
        is a tree of elements, or "ocr"; record: as in recorded()."""
        with self._lock:
            self._sync_policy()
            if not self._allowed("window_text"):
                return None
            state = self._focus_text()
            return state and {"app": state["meta"]["app"], "title": state["meta"]["title"], "text": state["text"],
                              "source": state["source"], "record": state["record"]}

    def recorded(self, window_id, text, record):
        """record: the timeline's row that has text, which the window shows, or None."""
        with self._lock:
            state = self.windows.get(window_id, {})
            if state.get("text") == text:
                state["record"] = record

    def forget_window_text(self):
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
        state = self._window(window, create=False)
        if state is None or "text" not in state or self._blocked(window["window_id"]) \
                or state["text_epoch"] != self.policy_epoch \
                or self.clock() - state["text_ts"] > WINDOW_TEXT_FRESH:
            return None
        return state

    def view(self):
        """The latest look at the window in front while nothing blocks it, else None. text: its description, None when no model
        was asked for one; observation_id: its stored picture, or None."""
        with self._lock:
            self._sync_policy()
            view = self._view
            if view is None or self._blocked(view["window_id"]) or view["policy_epoch"] != self.policy_epoch:
                return None
            window = self.focus()
            if window is None or window.get("window_id") != view["window_id"]:
                return None
            self._window(window, create=False)
            return None if self._view is None else {k: v for k, v in view.items() if not k.startswith("_")}

    def forget_view(self):
        with self._lock:
            view = self.view()
            if view is None:
                return False
            self._view = None
            record = self.observations.get(view["request_id"])
            if record is not None:
                record["text"], record["reason"] = None, "deleted"
                record.pop("_image", None)
            return True

    def result(self, request_id):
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
            focus = self.focus() or {}
            window_id, period = focus.get("window_id"), _period(focus)
            return [{k: v for k, v in r.items() if not k.startswith("_")} for r in self.observations.values()
                    if not r.get("_one_shot") and (not r["text"] or r["window_id"] == window_id and r["_period"] == period)]

    def cancel(self, request_id, reason):
        with self._lock:
            record = self.observations.get(request_id)
            if record is None or record["status"] != "pending":
                return False
            if self.open.pop(request_id, None) is not None:
                self.budget.release(request_id)
            self._settle(request_id, "cancelled", reason)
            return True

    def withdraw(self, reason):
        """A pause began: every open request ends but the user's own look at a window they named."""
        with self._lock:
            self._clear_windows()
            for request_id, record in self.observations.items():
                if record["_reason"] == "look_window" and not record.get("_left"):
                    record["_one_shot"] = True
                    continue
                if record["status"] == "ready" and record["_reason"] in LOOKS:
                    record.pop("_image", None)
                    record["text"], record["reason"] = None, reason
                if record["status"] == "pending":
                    self.cancel(request_id, reason)

    def clear(self):
        with self._lock:
            self._bump()
            for record in self.observations.values():
                record.pop("_meta", None)

    def forget_since(self, cutoff):
        with self._lock:
            # An image uploaded and not yet stored is of the span, whenever it was asked for.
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

    def forget_hidden(self, hides, delete_existing=True):
        with self._lock:
            self._sync_policy()
            if not delete_existing:
                return 0
            return self._drop([r for r, record in self.observations.items()
                               if hides(record.get("_meta") or self.windows.get(record["window_id"], {}).get("meta") or {})])

    def _drop(self, request_ids):
        for request_id in request_ids:
            record = self.observations[request_id]
            state = self.windows.get(record["window_id"])
            if state is not None and state.get("ocr_request") == request_id:
                state["judged"] = None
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
        self.policy_epoch += 1
        self._clear_windows()
        for request_id in self.open:
            self.budget.release(request_id)
        self.open.clear()
        for request_id, record in self.observations.items():
            self._settle(request_id, "cancelled", "policy_changed")
            if record["_reason"] in LOOKS and record["status"] == "ready":
                record["text"], record["reason"] = None, "policy_changed"
                record.pop("_image", None)
            record.pop("_period", None)
            record.pop("_ax_hash", None)

    def _clear_windows(self):
        self._view = None
        for state in self.windows.values():
            _drop_document(state)

    def _blocked(self, window_id):
        """None, or why nothing of this window may be requested or kept."""
        if self._secure:
            return "secure_input"
        state = self.windows.get(window_id)
        if state is None:
            return None
        return "blacklisted" if self.blacklist.hides(state["meta"]) else state["block"]

    def _image_request(self, target, reason):
        if not self._allowed(_image_consent(reason)):
            return "vision_off", None
        for failed in tuple(self._failed_releases):
            self._release_failed_image(failed)
        denied = self.budget.check(look=reason in LOOKS)
        if denied:
            return denied, None
        self._window(target, create=False)
        return None, self._request(target["window_id"], "image", reason, target)

    def _release_failed_image(self, request_id):
        self.budget.release(request_id)
        self._failed_releases.discard(request_id)

    def _request(self, window_id, mode, reason, named=None):
        request_id, now = secrets.token_hex(6), self.clock()
        state = self.windows.get(window_id, {})
        meta = named or state.get("meta") or {}
        record = {
            "request_id": request_id, "mode": mode, "purpose": "current", "window_id": window_id,
            "app": meta.get("app"), "requested_at": now, "observed_at": None,
            "expires_at": now + (OCR_TTL if mode == "ocr" else IMAGE_TTL),
            "policy_epoch": self.policy_epoch, "status": "pending", "reason": None, "text": None,
            "_meta": {k: meta.get(k) for k in ("app", "bundle_id", "title", "url_host")},
            "_reason": reason, "_period": _period(meta), "_ax_hash": state.get("ax_hash")}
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

    def _looked(self, record, image, keep, stored, valid):
        """The picture of a look came: the line that waits for it takes it from its record."""
        with self._lock:
            self._sync_policy()
            if not valid() or not self._allowed(_image_consent(record["_reason"])):
                return
            window_id, request_id = record["window_id"], record["request_id"]
            self._settle(request_id, "ready")
            if not record.get("_left"):
                record["_image"] = image, stored
            if not keep or record.get("_one_shot"):
                return
            # A late picture of a window that lost the focus must not replace the focus window's view.
            focus = self.focus()
            newest = next(i for i, r in reversed(self.observations.items())
                          if r["mode"] == "image" and r["window_id"] == window_id)
            if newest == request_id and focus is not None and focus.get("window_id") == window_id \
                    and record["_period"] == _period(focus):
                self._view = {"window_id": window_id, "request_id": request_id, "observation_id": stored, "text": None, "pictured": False,
                              "ts": self.clock(), "policy_epoch": self.policy_epoch, "_period": record["_period"]}

    def picture(self, request_id):
        """Once: (the picture of a look, the id it is stored under or None); None when there is none or it may no longer be read."""
        with self._lock:
            self._sync_policy()
            came = self.observations.get(request_id, {}).pop("_image", None)
            if came and self._view is not None and self._view["request_id"] == request_id:
                self._view["pictured"] = True
            return came

    def leave(self, request_id):
        """The line that waited for this look is over: no picture is held for it, nor when one comes later."""
        with self._lock:
            record = self.observations.get(request_id)
            if record is not None:
                record["_left"] = True
                record.pop("_image", None)
                if record["_one_shot"]:
                    record["text"] = None

    def describe(self, request_id, valid):
        """What the model for background work says of a look's picture, for an engine that takes none; None when there is none to tell.
        valid(): whether it is still waited for."""
        with self._lock:
            seen, vision, epoch = self.picture(request_id), self.vision, self.policy_epoch
        if seen is None:
            return None
        waiting = valid()
        try:
            text = vision.describe(seen[0], valid) if waiting else None
        except Exception as error:
            logging.getLogger(__name__).info("a look was not described: %s", type(error).__name__, extra=slip(error))
            text = None
        expired = not waiting or not valid()
        with self._lock:
            self._sync_policy()
            record = self.observations.get(request_id)
            if record is None or epoch != self.policy_epoch or record["reason"] is not None or record.get("_left"):
                return None
            shown = self._view is not None and self._view["request_id"] == request_id
            if text is None or expired:
                record.update(status="expired" if expired else "failed", reason="timeout" if expired else "vision_error")
                if shown:
                    self._view = None
                return None
            record["text"] = text
            if shown:
                self._view = {**self._view, "text": text}
            return text

    def _settle(self, request_id, status, reason=None, text=None):
        record = self.observations.get(request_id)
        if record is None or record["status"] != "pending":
            return
        record.update(status=status, reason=reason, text=text)
        state = self.windows.get(record["window_id"])
        if record["mode"] == "image" and state is not None \
                and record["policy_epoch"] == self.policy_epoch and record["_period"] == state.get("period"):
            state["image_at"] = self.clock()
        if status not in ("expired", "cancelled"):
            record["observed_at"] = self.clock()

    def _expire(self):
        now = self.clock()
        for request_id, record in self.observations.items():
            if record["expires_at"] < now and (record["mode"] != "image" or request_id in self.open):
                if self.open.pop(request_id, None) is not None:
                    self.budget.release(request_id)
                self._settle(request_id, "expired")
