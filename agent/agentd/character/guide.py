import itertools
import logging
import threading
import time

from tool_gateway.computer_use import WAIT_MAX, ComputerUseError, observation_text
from tool_gateway.desktop import revoke_session

LOG = logging.getLogger(__name__)
SESSION = "guide"
READ_WAIT = 2.5  # seconds a turn waits for its window's snapshot; a first read of some apps takes 2.2
RELEASE_WAIT = 2.0  # seconds a release of the session may take, and a read waits for one still on its way
MIN_LINES = 3
PLACES = 6
DRAW_MS = 350
LINGER = 6.0  # seconds all stays up after the turn ends, the last place shown since, or her arrival at it; let_go_after waits as long
SPEECH_POLL = 0.5  # seconds between two looks at whether she still speaks
ON_WAY_HOLD = 15.0  # seconds from setting out a place she has not got to stays up at most
# seconds: a step may wait WAIT_MAX for the user, then LINGER
UNSETTLED_HOLD = WAIT_MAX + LINGER
MAX_TEXT = 80  # characters of a box's text the shell takes
ACT_LINGER = 0.6  # seconds an act's place stays up after the act, and she at it once she got there
ACT_SPOT = 24  # points of the box around an act's x, y
MARKS = 8


class Guide:
    """client: a ComputerControlClient on SESSION, None without a desktop endpoint."""

    def __init__(self, publish, timer=threading.Timer, clock=time.monotonic):
        self.client = None
        self._publish, self._timer_factory = publish, timer
        self._clock = clock
        self._style = lambda: None
        self._unit_at = None
        self._held = None
        self._acting = None
        self._lock = threading.Lock()
        self._ids = itertools.count(1)
        self._places = []
        self._marks = []
        self._owner = None
        self._read = False
        self._releasing = None
        self._cues = {}
        self._generation = 0
        self._settled = False
        self._timer = None
        self._listeners = []
        self._pointed_mark = None
        self._glance_owner = None
        self._ending = None  # of the latest let_go_after
        self._target, self._changes = None, 0
        self._told = 0
        self._telling = threading.Lock()  # one teller at a time, so no older place is told after a newer one
        self._pressed = []

    def on_change(self, callback):
        """callback({window_id, rect (window-local), target, act: press or hover for an act's place} or None) at each change. For a place
        in no window window_id and target are None and rect is on the screen, from the main display's top left. With the
        gesture "user" she looks at the user, and there is no rect."""
        self._listeners.append(callback)

    def listen(self, callback):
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
        with self._lock:
            place = next((p for p in self._places if annotation_id == f"g{p['n']}-box"), None)
            heard = list(self._pressed) if place else []
            if place and not heard:
                place["early"] = True
        for callback in heard:
            callback({"window_id": place["window_id"], "snapshot_id": place["snapshot_id"], "element_id": place["element_id"]})
        return bool(heard)

    def observe(self, target):
        """((snapshot_id, text) or None, what a trace keeps of it: never a title or any text of the window)."""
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
            result = client.call("desktop_observe", {"target": target, "fresh": True},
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
        client = client or self.client
        found = client.element_rect(snapshot_id, element_id) if client is not None else None
        return self._frame(found, text, snapshot_id, element_id) is not None

    def glance(self, owner, place):
        """place: as on_change tells it, None ends the glance. What is pointed at goes before one, but not before one at the user."""
        with self._lock:
            if place is None:
                if self._glance_owner is not owner:
                    return
                self._change(None)
            elif place["gesture"] == "user" or not self._places and not self._pointed_mark:
                self._change(place)
                self._glance_owner = owner
        self._tell()

    def mark(self, owner, key, kind, window_id, rect, text=None, start=None, closed=None, target=None,
             points=None, angles=None, duration=None, act=None, gesture=None, breaks=(), typography=None, look=None, moved=False):
        """rect: points of window_id, which target is, from its top left; both None for a rect on the screen. act: what her unit
        does there, press or hover; None points. look: the rect she looks at instead of rect. moved: the mark up under key goes
        there and stays the same one; nothing when it is gone."""
        with self._lock:
            up = next((m for m in self._marks if m["owner"] is owner and m["key"] == key and not m.get("fading")), None)
            if moved and up is None:
                return
            kept = [m for m in self._marks if m["owner"] is not owner or m["key"] != key]
            mark = {"n": up["n"] if moved else next(self._ids), "owner": owner, "key": key, "kind": kind, "window_id": window_id,
                    "rect": dict(rect), "text": text[:160 if kind == "note" else MAX_TEXT] if text else None, "start": start, "closed": closed,
                    "points": points, "angles": angles, "duration": duration, "breaks": breaks, "typography": typography,
                    # A choice waits for the user; the reactor's other marks of an action only follow it.
                    "act": key[:1] == ("action",) and not key[1].startswith("choice-")}
            room = max(0, MARKS - len(self._places) - sum(p["pointer"] for p in self._places))
            self._marks = (kept + [mark])[-room:] if room else []
            self._send()
            captions = ("note", "label", "hand", "sketch")
            accompanying = kind in captions and any(
                m["n"] == self._pointed_mark and m["owner"] is owner and m["kind"] not in captions
                for m in self._marks)
            if mark["act"] and gesture and self._cursor():
                gesture = "look"
            if not self._places and not accompanying:
                self._change({"window_id": window_id, "rect": dict(look or rect), "target": target,
                              **({"gesture": gesture} if gesture else {}), **({"act": act} if act else {})}, mark["n"])
            else:
                self._forget_removed_mark()
        self._tell()

    def fade_actions(self, owner):
        with self._lock:
            ids = {m["n"] for m in self._marks if m["owner"] is owner and not m.get("fading")
                   and m["kind"] not in ("note", "sketch", "label", "hand")}
            if not ids:
                return
            for mark in self._marks:
                if mark["n"] in ids:
                    mark["fading"] = True
            self._send()

            # Hold the target until the unit can press: a cold overlay may load before it paints.
            pressing = self._pointed_mark in ids and self._target and self._target.get("act") == "press"

        def expire():
            with self._lock:
                kept = [m for m in self._marks if m["n"] not in ids]
                if len(kept) == len(self._marks):
                    return
                self._marks = kept
                self._send()
                self._forget_removed_mark()
            self._tell()
        self._after(2.6 if pressing else 1.65, expire)

    def let_go(self):
        """She points at her mark no more; it stays up."""
        with self._lock:
            self._ending = None
            if self._pointed_mark is not None:
                self._change(None)
        self._tell()

    def let_go_after(self, owner, speaking, read, glance=None):
        """let_go once speaking() is over, and read and LINGER seconds after it, unless let_go comes first. glance: the place owner glances
        at from then on."""
        with self._lock:
            ending = self._ending = object()

        def wait():
            if self._ending is not ending:
                return
            if speaking():
                self._after(SPEECH_POLL, wait)
            else:
                self._after(read + LINGER, end)

        def end():
            with self._lock:
                if self._ending is not ending or self._pointed_mark is None:
                    return
                self._change(glance)
                self._glance_owner = owner if glance else None
            self._tell()
        wait()

    def _after(self, seconds, callback):
        timer = self._timer_factory(seconds, callback)
        timer.daemon = True
        timer.start()

    def _forget_removed_mark(self):
        if self._pointed_mark is not None and not any(m["n"] == self._pointed_mark for m in self._marks):
            self._change(None)

    def unmark(self, owner, key=None, *, keep=()):
        with self._lock:
            kept = [m for m in self._marks if m["owner"] is not owner or m["kind"] in keep or key is not None and m["key"] != key]
            if len(kept) == len(self._marks):
                return False
            self._marks = kept
            self._send()
            self._forget_removed_mark()
        self._tell()
        return True

    def dress(self, style):
        """style() -> the current character's annotate style or None."""
        self._style = style

    def _cursor(self):
        """Her steps show as a mouse pointer: she looks there, and neither draws nor sends her unit."""
        return (self._style() or {}).get("stroke") == "cursor"

    def arrived(self, place, on_way=False, unit=False, why=None):
        with self._lock:
            if why is not None:
                back = self._unit_at == (place["window_id"], place["rect"])
                LOG.info("guide act: her unit %s: %s", "is called back from there" if back else "does not get there", why)
            if on_way:
                self._held = (place["window_id"], place["rect"], self._clock())
                self._unit_at = None
                return
            if self._on_way_to(place):
                self._held = None
                if self._points_at_place() and not self._places:
                    self._leave(ACT_LINGER)
                if self._settled:
                    self._arm()
            if unit and why is None:
                self._unit_at = (place["window_id"], place["rect"])

    def _on_way_to(self, place):
        return self._held is not None and self._held[:2] == (place["window_id"], place["rect"])

    def _points_at_place(self):
        """Whether what is pointed at is a place, up or taken down, and no mark or glance."""
        return self._target is not None and self._pointed_mark is None and self._glance_owner is None

    def _leave(self, seconds):
        """Under _lock: the pointed place ends then, unless another is pointed at first."""
        changes = self._changes

        def leave():
            with self._lock:
                if self._changes != changes:
                    return
                self._change(None)
            self._tell()
        self._after(seconds, leave)

    def before_act(self, snapshot_id, element_id=None, client=None, point=None):
        client = client or self.client
        if client is None:
            found = None
        elif element_id is not None:
            found = client.element_rect(snapshot_id, element_id)
        else:
            snapshot = client.snapshot(snapshot_id)
            found = ({"x": point[0] - ACT_SPOT / 2, "y": point[1] - ACT_SPOT / 2, "width": ACT_SPOT,
                      "height": ACT_SPOT}, snapshot["target"]) if snapshot else None
        self._frame(found, None, snapshot_id, element_id, act=True)

    def after_act(self, ran=True):
        with self._lock:
            n, self._acting = self._acting, None
            if n is not None and not ran:
                self._change(None)
        if n is None:
            return
        if not ran:
            self._tell()
        self._after(ACT_LINGER, lambda: self._unframe(n))

    def _frame(self, found, text, snapshot_id, element_id, act=False, generation=None):
        """The place framed for found, (window-local rect, target); None without one or once generation is over."""
        if found is None or not (found[0]["width"] > 0 and found[0]["height"] > 0):
            return None
        rect, target = found
        place = {"n": next(self._ids), "window_id": target["window_id"], "rect": rect, "target": target,
                 "text": text[:MAX_TEXT] if text else None, "pointer": True, "snapshot_id": snapshot_id,
                 "element_id": element_id, **({"act": True} if act else {})}
        with self._lock:
            if generation is not None and generation != self._generation:
                return None
            if act:
                self._acting = place["n"]
            for older in self._places:
                older["pointer"] = False
            self._places = (self._places + [place])[-PLACES:]
            if self._settled and not self._cues:
                self._arm()
            elif not self._settled:
                self._arm(UNSETTLED_HOLD)
            self._send()
            self._change({"window_id": place["window_id"], "rect": dict(rect), "target": target,
                          **({"act": "press", **({"gesture": "look"} if self._cursor() else {})} if act else {})})
        self._tell()
        return place

    def _unframe(self, n):
        with self._lock:
            place = next((p for p in self._places if p["n"] == n), None)
            if place is None:
                return
            self._places.remove(place)
            self._send()
            if place["pointer"] and self._on_way_to(place):
                self._leave(ON_WAY_HOLD)
            elif place["pointer"]:
                self._change(None)
        self._tell()

    def own(self, owner):
        with self._lock:
            self._owner = owner
            self._generation += 1
            self._cues = {k: c for k, c in self._cues.items() if c[2] is None or c[2] is owner}

    def cue(self, speech_id, snapshot_id, elements, owner=None):
        """Shows elements once the clause speech_id reaches the user while owner (None: whichever) owns the guide."""
        with self._lock:
            if owner is None or owner is self._owner:
                self._cues[speech_id] = (snapshot_id, list(elements), owner)

    def reached(self, speech_id):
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
        """The turn ended well: all goes LINGER seconds after the last of its cues or places."""
        with self._lock:
            if owner is not None and owner is not self._owner:
                return
            self._settled = True
            if not self._cues:
                self._arm()

    def clear(self, reason, owner=None, timer=None):
        with self._lock:
            if owner is not None and owner is not self._owner or timer is not None and timer is not self._timer:
                return
            self._cues.clear()
            self._generation += 1
            self._settled = False
            self._held = None
            if self._timer is not None:
                self._timer.cancel()
                self._timer = None
            places, self._places = self._places, []
            if places:
                self._send()
            if self._points_at_place():
                self._change(None)
        self._release()
        if places:
            LOG.info("guide cleared: %s", reason)
        self._tell()

    def gone(self, annotation_id, reason):
        with self._lock:
            mark = next((m for m in self._marks if annotation_id == f"m{m['n']}"), None)
            if mark is not None:
                self._marks.remove(mark)
                self._forget_removed_mark()
        if mark is not None:
            self._tell()
            LOG.info("guide mark gone: %s", reason)
            if mark["closed"] is not None:
                mark["closed"](reason)
            return True
        with self._lock:
            for place in self._places:
                if annotation_id == f"g{place['n']}-box":
                    self._places.remove(place)
                    if place["pointer"]:
                        self._send()  # its pointer goes with it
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
        self._tell()
        return True

    def _arm(self, seconds=LINGER):
        """Under _lock."""
        if self._timer is not None:
            self._timer.cancel()
        timer = self._timer = self._timer_factory(seconds, lambda: self._expire(timer))
        timer.daemon = True
        timer.start()

    def _expire(self, timer):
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
        """Under _lock: boxes oldest first, then the pointer, then the marks."""
        listed = []
        for place in self._places:
            box = {"id": f"g{place['n']}-box", "kind": "box", "rect": dict(place["rect"]),
                   "window_id": place["window_id"], "draw_ms": DRAW_MS, **({"act": True} if place.get("act") else {})}
            listed.append({**box, "text": place["text"]} if place["text"] else box)
        listed += [{"id": f"g{place['n']}-pointer", "kind": "pointer", "rect": dict(place["rect"]),
                    "window_id": place["window_id"], "draw_ms": DRAW_MS, **({"act": True} if place.get("act") else {})}
                   for place in self._places if place["pointer"]]
        listed += [{"id": f"m{m['n']}", "kind": m["kind"], "rect": dict(m["rect"]),
                    **({"window_id": m["window_id"]} if m["window_id"] is not None else {}),
                    "draw_ms": m["duration"] or DRAW_MS, **({"text": m["text"]} if m["text"] else {}),
                    **({"typography": m["typography"]} if m["typography"] else {}),
                    **({"points": m["points"]} if m["points"] else {}),
                    **({"breaks": list(m["breaks"])} if m["breaks"] else {}),
                    **({"angles": list(m["angles"])} if m["angles"] else {}),
                    **({"fading": True} if m.get("fading") else {}),
                    **({"act": True} if m["act"] else {}),
                    **({"from": dict(m["start"])} if m["start"] else {})} for m in self._marks]
        style = self._style()
        self._publish("annotations", {"annotations": listed, **({"style": style} if style else {})})

    def _change(self, target, mark=None):
        """Under _lock: the pointed place is target; _tell tells it once _lock is let go."""
        self._glance_owner = None
        self._pointed_mark = mark
        self._target, self._changes = target, self._changes + 1

    def _tell(self):
        with self._telling:
            with self._lock:
                target, changes = self._target, self._changes
            if changes == self._told:
                return
            self._told = changes
            for callback in self._listeners:
                callback(target)
