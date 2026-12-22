"""The guide: the places on other apps' windows she points the user to, read from a control snapshot, as the feed
event `annotations` (its body the whole list, which replaces the shell's, and the character's style to draw it in)."""
import itertools
import logging
import threading
import time

from tool_gateway.computer_use import WAIT_MAX, ComputerUseError, observation_text
from tool_gateway.desktop import revoke_session

LOG = logging.getLogger(__name__)
SESSION = "guide"  # agentd's own session on the shell's desktop endpoint
READ_WAIT = 2.5  # seconds a turn waits for its window's snapshot; a first read of some apps takes 2.2
RELEASE_WAIT = 2.0  # seconds a release of the session may take, and a read waits for one still on its way
MIN_LINES = 3  # a tree with fewer lines gives nothing to point at
PLACES = 6  # boxes up at once; past it the oldest goes
DRAW_MS = 350
LINGER = 6.0  # seconds all stays up after the turn ends, the last place shown since, or her arrival at it
ON_WAY_HOLD = 15.0  # seconds from setting out a place she has not got to stays up at most: to stand up and walk, not forever
# seconds the last place shown stays up while its turn has not ended: a step may wait that long for the user, then LINGER
UNSETTLED_HOLD = WAIT_MAX + LINGER
MAX_TEXT = 80  # characters of a box's text the shell takes
ACT_WAIT = 1.5  # seconds an act waits for her to get to its place
ACT_ON_WAY = 6.0  # once she set out for its place (stands up, walks), an act waits this long, then goes as if she were there
ACT_POLL = 0.05  # seconds between looks at whether the turn still runs while an act waits
ACT_LINGER = 0.6  # seconds an act's place stays up after the act
ACT_SPOT = 24  # points of the box around an act's x, y
MARKS = 8  # a live session's marks up at once; past it the oldest goes


class Guide:
    """publish(event, data): the feed's. client: a ComputerControlClient on SESSION, None without a desktop endpoint.
    clock, wait(event, seconds): what an act's wait for her reads and blocks on."""

    def __init__(self, publish, timer=threading.Timer, clock=time.monotonic, wait=threading.Event.wait):
        self.client = None
        self._publish, self._timer_factory = publish, timer
        self._clock, self._wait = clock, wait
        self._present = None  # attend's; None: no one tells her arrival
        self._style = lambda: None  # dress's
        self._arrival = None  # {"window_id", "rect", "event"} of the place an act waits for her at
        self._here = None  # window id she last got to in this pointing
        self._on_way = None  # (window id, rect) of the place she last set out for and has not got to
        self._unit_at = None  # (window id, rect) of the place her unit got to since she or it last set out
        self._held = None  # (window id, rect, when she set out) of that place while it outlasts LINGER
        self._acting = None  # n of the place of the act running now
        self._lock = threading.Lock()
        self._ids = itertools.count(1)
        self._places = []  # {"n", "window_id", "rect", "target", "text", "pointer"}, oldest first
        self._marks = []  # {"n", "owner", "key", "kind", "window_id", "rect", "text", "start", "closed"}, oldest first
        self._owner = None  # own's: the turn whose cues, settle and clear take effect
        self._read = False  # the guide's session read a window since it was last released
        self._releasing = None  # Event of the last release of the session, set once it is done
        self._cues = {}  # speech_id -> (snapshot_id, element ids, owner) of a clause not yet playing
        self._generation = 0  # clear and own advance it: a clause's lines shown from before either go up no more
        self._settled = False  # the turn ended: LINGER runs from its end, its last cue played or the last place shown
        self._timer = None
        self._listeners = []
        self._pointed_mark = None
        self._glance_owner = None
        self._target, self._changes = None, 0  # the pointed place on_change tells, and how often it changed
        self._told = 0  # the change the listeners were last told
        self._telling = threading.Lock()  # one teller at a time, so no older place is told after a newer one
        self._pressed = []  # callbacks of the desktop_wait_user calls waiting now

    def on_change(self, callback):
        """callback(target) each time the pointed place changes: {"window_id", "rect" (window-local), "target"} and "act"
        True for an act's place, or None."""
        self._listeners.append(callback)

    def listen(self, callback):
        """callback({"window_id", "snapshot_id", "element_id"}) for each press the shell reports inside one of her boxes,
        until the returned function is called; first for the presses that came while no one listened."""
        with self._lock:
            self._pressed.append(callback)
            early = [p for p in self._places if p.pop("early", False)]
        for place in early:
            callback({"window_id": place["window_id"], "snapshot_id": place["snapshot_id"], "element_id": place["element_id"]})

        def stop():
            with self._lock:
                self._pressed.remove(callback)
        return stop

    def pressed(self, annotation_id):
        """The user pressed inside the box annotation_id (POST /annotations/pressed); False when it is none of hers or no
        one waits for a press."""
        with self._lock:
            place = next((p for p in self._places if annotation_id == f"g{p['n']}-box"), None)
            heard = list(self._pressed) if place else []
            if place and not heard:
                place["early"] = True  # she showed it and has not started waiting: the next listener hears it
        for callback in heard:
            callback({"window_id": place["window_id"], "snapshot_id": place["snapshot_id"], "element_id": place["element_id"]})
        return bool(heard)

    def observe(self, target):
        """(read, about) of target's window with its text and no image. read: (snapshot_id, the model's text of it),
        None when the shell gives none or a tree under MIN_LINES lines. about: what a trace keeps of it, {"lines"},
        else {"reason"} of the miss with its "code" or "lines"; never a title or any text of the window. A miss gives the
        session back at once; a snapshot, once clear takes its places down."""
        client = self.client
        if client is None:
            LOG.info("guide snapshot none: no control client")
            return None, {"reason": "no_client"}
        with self._lock:
            releasing = self._releasing
        if releasing is not None:  # a release that lands after this read would drop its snapshot
            releasing.wait(RELEASE_WAIT)
        with self._lock:
            self._read = True
        try:
            # fresh: the whole tree, never a diff against an earlier turn's read of the window
            result = client.call("desktop_observe", {"target": target, "include_text": True, "fresh": True},
                                 timeout=READ_WAIT, internal=True)
        except ComputerUseError as error:
            self._release()
            if error.code == "bridge_timeout":
                LOG.info("guide snapshot none: no answer in %.1f s", READ_WAIT)
                return None, {"reason": "timeout"}
            LOG.info("guide snapshot refused: %s", error.code)
            return None, {"reason": "refused", "code": error.code}
        lines = result.get("lines") or 0
        if not isinstance(result.get("snapshot_id"), str):
            self._release()
            LOG.info("guide snapshot none: no snapshot_id")
            return None, {"reason": "no_snapshot"}
        if lines < MIN_LINES:
            self._release()
            LOG.info("guide snapshot none: %d lines, under %d", lines, MIN_LINES)
            return None, {"reason": "too_few_lines", "lines": lines}
        return (result["snapshot_id"], observation_text(result)), {"lines": lines}

    def _release(self):
        """The guide's session goes back to the shell, which ends a stop the user gave it and its input watch."""
        client = self.client
        with self._lock:
            read, self._read = self._read, False
            if not read or client is None:
                return
            done = self._releasing = threading.Event()

        def release():
            try:
                revoke_session(client.config, client.session_id, "own_turn_end", RELEASE_WAIT)
            finally:
                done.set()
        threading.Thread(target=release, daemon=True).start()

    def show(self, snapshot_id, element_id, text=None, client=None):
        """Frames one line of a snapshot and moves the pointer to it; False, showing nothing, when the snapshot is
        gone or the line has no place. client: the ComputerControlClient whose snapshot it is, the guide's own by default."""
        client = client or self.client
        found = client.element_rect(snapshot_id, element_id) if client is not None else None
        return self._frame(found, text, snapshot_id, element_id) is not None

    def glance(self, owner, target):
        """Look at the user's window while listening, without marking its centre as a suggested click."""
        with self._lock:
            if target is None:
                if self._glance_owner is not owner:
                    return
                self._change(None)
            elif not self._places and not self._pointed_mark:
                size = target["bounds"]
                self._change({"window_id": target["window_id"], "target": target, "gesture": "look",
                              "rect": dict(x=0, y=0, width=size["width"], height=size["height"])})
                self._glance_owner = owner
        self._tell()

    def mark(self, owner, key, kind, window_id, rect, text=None, start=None, closed=None, target=None,
             points=None, angles=None, duration=None, pressed=False, gesture=None, breaks=(), typography=None):
        """Shows owner's mark key, a box, ring, arrow (from start) or label (text) at rect, in points of window_id with
        its top left as origin, apart from her places. With a target and no other place she can attend to the box. owner's
        mark of the same key goes first. It stays until unmark or the shell takes it down; closed(), if given, once the
        user closed it."""
        with self._lock:
            kept = [m for m in self._marks if m["owner"] is not owner or m["key"] != key]
            mark = {"n": next(self._ids), "owner": owner, "key": key, "kind": kind, "window_id": window_id,
                    "rect": dict(rect), "text": text[:160 if kind == "note" else MAX_TEXT] if text else None, "start": start, "closed": closed,
                    "points": points, "angles": angles, "duration": duration, "breaks": breaks, "typography": typography}
            # the shell keeps the first MARKS of the whole list, her places and their pointer first
            room = max(0, MARKS - len(self._places) - sum(p["pointer"] for p in self._places))
            self._marks = (kept + [mark])[-room:] if room else []
            self._send()
            # A caption can appear with speech well after the character has set out.
            # Keep her on the mark she was pointed to instead of dispatching her unit to the caption.
            captions = ("note", "label", "hand", "sketch")
            accompanying = kind in captions and any(
                m["n"] == self._pointed_mark and m["owner"] is owner and m["kind"] not in captions
                for m in self._marks)
            if target is not None and not self._places and not accompanying:
                self._change({"window_id": window_id, "rect": dict(rect), "target": target,
                              **({"gesture": gesture} if gesture else {}), **({"act": True} if pressed else {})}, mark["n"])
            else:
                self._forget_removed_mark()
        self._tell()

    def fade_actions(self, owner):
        """Retire only this operation's marks. The dispatched unit can finish its flight after the ink clears."""
        with self._lock:
            ids = {m["n"] for m in self._marks if m["owner"] is owner and not m.get("fading")
                   and m["kind"] not in ("note", "sketch", "label", "hand")}
            if not ids:
                return
            for mark in self._marks:
                if mark["n"] in ids:
                    mark["fading"] = True
            self._send()

            # A cold overlay may need to load before it can paint. Its own animation
            # fades the mark after drawing. Hold the target until the unit can press.
            pressing = self._pointed_mark in ids and self._target and self._target.get("act")

        def expire():
            with self._lock:
                kept = [m for m in self._marks if m["n"] not in ids]
                if len(kept) == len(self._marks):
                    return
                self._marks = kept
                self._send()
                self._forget_removed_mark()
            self._tell()
        timer = self._timer_factory(2.6 if pressing else 1.65, expire)
        timer.daemon = True
        timer.start()

    def _forget_removed_mark(self):
        if self._pointed_mark is not None and not any(m["n"] == self._pointed_mark for m in self._marks):
            self._change(None)

    def unmark(self, owner, key=None, *, keep=()):
        """owner's mark key goes, or with key None each of owner's; False when none was up."""
        with self._lock:
            kept = [m for m in self._marks if m["owner"] is not owner or m["kind"] in keep or key is not None and m["key"] != key]
            if len(kept) == len(self._marks):
                return False
            self._marks = kept
            self._send()
            self._forget_removed_mark()
        self._tell()
        return True

    def attend(self, present):
        """present() -> whether she is on stage to go to a place; from then on an act waits for her arrival there."""
        self._present = present

    def dress(self, style):
        """style() -> the current character's annotate style, {"stroke", "color"}, or None; each list sent carries it."""
        self._style = style

    def arrived(self, place, on_way=False, unit=False, why=None):
        """The Director's: she stands looking at place, as on_change gave it; on_way: she only set out for it, or sent
        her unit there. unit: her unit stands there in her place, or with why ended, which is logged as called back
        once it got there, else as not getting there; either way an act waiting there goes, but she has not been to
        its window."""
        with self._lock:
            if why is not None:
                back = self._unit_at == (place["window_id"], place["rect"])
                LOG.info("guide act: her unit %s: %s", "is called back from there" if back else "does not get there", why)
            arrival = self._arrival
            there = arrival is not None and (arrival["window_id"], arrival["rect"]) == (place["window_id"], place["rect"])
            if on_way:
                self._on_way = (place["window_id"], place["rect"])
                self._held = (place["window_id"], place["rect"], self._clock())
                self._unit_at = None
                if there:
                    arrival["seconds"] = ACT_ON_WAY
                return
            if self._held is not None and self._held[:2] == (place["window_id"], place["rect"]):
                self._held = None
                if self._settled:
                    self._arm()
            if not unit:
                self._here, self._on_way = place["window_id"], None
            elif why is None:
                self._unit_at = (place["window_id"], place["rect"])
            if there:
                arrival["event"].set()

    def before_act(self, snapshot_id, element_id=None, client=None, point=None, is_current=lambda: True):
        """Frames an act's place, element_id's control or the ACT_SPOT box around point (window-local x, y), and moves
        the pointer to it; returns once she got there, after ACT_WAIT (ACT_ON_WAY once she set out), or once is_current()
        is False. It waits DRAW_MS
        alone when no one tells her arrival, she is hidden or she got to this window before in this pointing. False,
        framing nothing and at once, when the snapshot is gone or the line has no place."""
        client = client or self.client
        if client is None:
            found = None
        elif element_id is not None:
            found = client.element_rect(snapshot_id, element_id)
        else:
            snapshot = client.snapshot(snapshot_id)
            found = ({"x": point[0] - ACT_SPOT / 2, "y": point[1] - ACT_SPOT / 2, "width": ACT_SPOT,
                      "height": ACT_SPOT}, snapshot["target"]) if snapshot else None
        arrival = {"event": threading.Event()}
        place = self._frame(found, None, snapshot_id, element_id, arrival)
        if place is None:
            return False
        try:
            start = self._clock()
            while not arrival["event"].is_set() and is_current():
                left = start + arrival["seconds"] - self._clock()
                if left <= 0:
                    break
                self._wait(arrival["event"], min(left, ACT_POLL))
        finally:
            with self._lock:
                awaited = self._arrival is arrival
                if awaited:
                    self._arrival = None
        if awaited and not arrival["event"].is_set() and is_current():
            LOG.info("guide act: no arrival in %.1f s", arrival["seconds"])
        return True

    def after_act(self, ran=True):
        """The act before_act framed is over: its place alone goes ACT_LINGER seconds from now. ran False: it failed,
        was refused or the user's own input cut it short; the pointing ends at once, which calls her unit back before
        its press plays out."""
        with self._lock:
            n, self._acting = self._acting, None
            if n is not None and not ran:
                self._change(None)
        if n is None:
            return
        if not ran:
            self._tell()
        timer = self._timer_factory(ACT_LINGER, lambda: self._unframe(n))
        timer.daemon = True
        timer.start()

    def _frame(self, found, text, snapshot_id, element_id, arrival=None, generation=None):
        """Frames found, (window-local rect, target) or None, and moves the pointer to it; the place, or None when it has
        no place. arrival: an act's, which waits at this place. generation: a cue's, as reached took it; once a clear
        or own advanced it, nothing is framed."""
        if found is None or not (found[0]["width"] > 0 and found[0]["height"] > 0):
            return None
        rect, target = found
        place = {"n": next(self._ids), "window_id": target["window_id"], "rect": rect, "target": target,
                 "text": text[:MAX_TEXT] if text else None, "pointer": True, "snapshot_id": snapshot_id,
                 "element_id": element_id}
        present = arrival is not None and self._present is not None and self._present()
        with self._lock:
            if generation is not None and generation != self._generation:
                return None
            if arrival is not None:
                self._acting = place["n"]
                arrival.update(window_id=place["window_id"], rect=dict(rect), seconds=DRAW_MS / 1000)
                if present and self._here != place["window_id"]:
                    arrival["seconds"] = ACT_ON_WAY if self._on_way == (place["window_id"], rect) else ACT_WAIT
                    self._arrival = arrival
            for older in self._places:
                older["pointer"] = False
            self._places = (self._places + [place])[-PLACES:]
            if self._settled and not self._cues:
                self._arm()
            elif not self._settled:
                self._arm(UNSETTLED_HOLD)
            self._send()
            self._change({"window_id": place["window_id"], "rect": dict(rect), "target": target,
                          **({"act": True} if arrival is not None else {})})
        self._tell()
        return place

    def _unframe(self, n):
        with self._lock:
            place = next((p for p in self._places if p["n"] == n), None)
            if place is None:
                return
            self._places.remove(place)
            self._send()
            if place["pointer"]:
                self._change(None)
        self._tell()

    def own(self, owner):
        """owner: the turn whose cue, settle and clear take effect from now on; those of a turn before it do nothing."""
        with self._lock:
            self._owner = owner
            self._generation += 1
            self._cues = {k: c for k, c in self._cues.items() if c[2] is None or c[2] is owner}

    def cue(self, speech_id, snapshot_id, elements, owner=None):
        """Shows elements of snapshot_id, in order, once the clause speech_id reaches the user (reached), while owner
        (None: whichever) still owns the guide."""
        with self._lock:
            if owner is None or owner is self._owner:
                self._cues[speech_id] = (snapshot_id, list(elements), owner)

    def reached(self, speech_id):
        """The clause speech_id first reached the user: it started playing, or it will not play and its text, already
        shown, stands alone."""
        with self._lock:
            cued = self._cues.pop(speech_id, None)
            if cued and cued[2] is not None and cued[2] is not self._owner:
                cued = None
            generation = self._generation
        if cued is None:
            return
        client = self.client
        for element_id in cued[1]:
            found = client.element_rect(cued[0], element_id) if client is not None else None
            self._frame(found, None, cued[0], element_id, generation=generation)
        with self._lock:
            if self._settled and not self._cues and generation == self._generation:
                self._arm()

    def settle(self, owner=None):
        """The turn ended well: all goes LINGER seconds from now, or from the last of its cues reaching the user or
        the last place shown after now. owner: the turn that ended; None, whichever."""
        with self._lock:
            if owner is not None and owner is not self._owner:
                return
            self._settled = True
            if not self._cues:
                self._arm()

    def clear(self, reason, owner=None, timer=None):
        """Her places go now, the cues still to play too, and the guide's session goes back to the shell; marks stay.
        owner: the turn that ended; None, whichever (the user spoke, she hid, a cut). timer: _expire's, which clears
        only while it is still the current one."""
        with self._lock:
            if owner is not None and owner is not self._owner or timer is not None and timer is not self._timer:
                return
            self._cues.clear()
            self._generation += 1
            self._settled = False
            self._here = self._on_way = self._held = None
            if self._timer is not None:
                self._timer.cancel()
                self._timer = None
            pointed = any(p["pointer"] for p in self._places)
            places, self._places = self._places, []
            if places:
                self._send()
            if pointed:
                self._change(None)
        self._release()
        if not places:
            return
        LOG.info("guide cleared: %s", reason)
        if pointed:
            self._tell()

    def gone(self, annotation_id, reason):
        """The shell took annotation_id down (user, window_gone, overlay_lost); False when it is none of hers."""
        with self._lock:
            mark = next((m for m in self._marks if annotation_id == f"m{m['n']}"), None)
            if mark is not None:
                self._marks.remove(mark)
                self._forget_removed_mark()
        if mark is not None:
            self._tell()
            LOG.info("guide mark gone: %s", reason)
            if reason == "user" and mark["closed"] is not None:
                mark["closed"]()
            return True
        with self._lock:
            for place in self._places:
                if annotation_id == f"g{place['n']}-box":
                    self._places.remove(place)
                elif annotation_id == f"g{place['n']}-pointer" and place["pointer"]:
                    place["pointer"] = False
                else:
                    continue
                ended = place["pointer"] or annotation_id.endswith("-pointer")
                break
            else:
                return False
            if ended:
                self._change(None)
        LOG.info("guide annotation gone: %s", reason)
        if ended:
            self._tell()
        return True

    def _arm(self, seconds=LINGER):
        """Under _lock: the LINGER timer starts again, to fire in seconds."""
        if self._timer is not None:
            self._timer.cancel()
        timer = self._timer = self._timer_factory(seconds, lambda: self._expire(timer))
        timer.daemon = True
        timer.start()

    def _expire(self, timer):
        """All goes, unless the pointed place is one she is on her way to: then it waits for her, up to ON_WAY_HOLD; or
        the turn ended and a cue still waits to play: the last of them to reach the user starts LINGER again."""
        with self._lock:
            if self._timer is not timer or self._settled and self._cues:
                return
            held = self._held
            pointed = next(((p["window_id"], p["rect"]) for p in self._places if p["pointer"]), None)
            left = held[2] + ON_WAY_HOLD - self._clock() if held is not None and pointed == held[:2] else 0
            if left > 0:
                self._arm(left)
                return
            reason = "turn_end" if self._settled else "turn_unsettled"
        self.clear(reason, timer=timer)

    def _send(self):
        """Under _lock: the whole list, the boxes oldest first, then the one pointer, then the marks oldest first."""
        listed = []
        for place in self._places:
            box = {"id": f"g{place['n']}-box", "kind": "box", "rect": dict(place["rect"]),
                   "window_id": place["window_id"], "draw_ms": DRAW_MS}
            listed.append({**box, "text": place["text"]} if place["text"] else box)
        listed += [{"id": f"g{place['n']}-pointer", "kind": "pointer", "rect": dict(place["rect"]),
                    "window_id": place["window_id"], "draw_ms": DRAW_MS} for place in self._places if place["pointer"]]
        listed += [{"id": f"m{m['n']}", "kind": m["kind"], "rect": dict(m["rect"]), "window_id": m["window_id"],
                    "draw_ms": m["duration"] or DRAW_MS, **({"text": m["text"]} if m["text"] else {}),
                    **({"typography": m["typography"]} if m["typography"] else {}),
                    **({"points": m["points"]} if m["points"] else {}),
                    **({"breaks": list(m["breaks"])} if m["breaks"] else {}),
                    **({"angles": list(m["angles"])} if m["angles"] else {}),
                    **({"fading": True} if m.get("fading") else {}),
                    **({"from": dict(m["start"])} if m["start"] else {})} for m in self._marks]
        style = self._style()
        self._publish("annotations", {"annotations": listed, **({"style": style} if style else {})})

    def _change(self, target, mark=None):
        """Under _lock: the pointed place is target from now on; _tell, once _lock is let go, tells it."""
        self._glance_owner = None
        self._pointed_mark = mark
        self._target, self._changes = target, self._changes + 1

    def _tell(self):
        """Tells the listeners the pointed place as it is now, unless they were told it since its last change."""
        with self._telling:
            with self._lock:
                target, changes = self._target, self._changes
            if changes == self._told:
                return
            self._told = changes
            for callback in self._listeners:
                callback(target)
