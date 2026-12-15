"""The guide: the places on other apps' windows she points the user to, read from a control snapshot, as the feed
event `annotations` (its body the whole list, which replaces the shell's)."""
import itertools
import logging
import threading

from tool_gateway.computer_use import ComputerUseError, observation_text

LOG = logging.getLogger(__name__)
SESSION = "guide"  # agentd's own session on the shell's desktop endpoint
READ_WAIT = 2.5  # seconds a turn waits for its window's snapshot; a first read of some apps takes 2.2
MIN_LINES = 3  # a tree with fewer lines gives nothing to point at
PLACES = 6  # boxes up at once; past it the oldest goes
DRAW_MS = 350
LINGER = 6.0  # seconds all stays up after the turn ends, or after the last place shown since
MAX_TEXT = 80  # characters of a box's text the shell takes


class Guide:
    """publish(event, data): the feed's. client: a ComputerControlClient on SESSION, None without a desktop endpoint."""

    def __init__(self, publish, timer=threading.Timer):
        self.client = None
        self._publish, self._timer_factory = publish, timer
        self._lock = threading.Lock()
        self._ids = itertools.count(1)
        self._places = []  # {"n", "window_id", "rect", "target", "text", "pointer"}, oldest first
        self._cues = {}  # speech_id -> (snapshot_id, element ids) of a clause not yet playing
        self._settled = False  # the turn ended: LINGER runs from its end or the last place shown since
        self._timer = None
        self._listeners = []
        self._pressed = []  # callbacks of the desktop_wait_user calls waiting now

    def on_change(self, callback):
        """callback(target) each time the pointed place changes: {"window_id", "rect" (window-local), "target"}, or None."""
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
        """(snapshot_id, the model's text of it) of target's window with its text and no image; None when the shell
        gives none, or a tree under MIN_LINES lines."""
        client = self.client
        if client is None:
            return None
        try:
            result = client.call("desktop_observe", {"target": target, "include_text": True}, timeout=READ_WAIT)
        except ComputerUseError as error:
            LOG.info("guide snapshot refused: %s", error.code)
            return None
        if not isinstance(result.get("snapshot_id"), str) or (result.get("lines") or 0) < MIN_LINES:
            return None
        return result["snapshot_id"], observation_text(result)

    def show(self, snapshot_id, element_id, text=None, client=None):
        """Frames one line of a snapshot and moves the pointer to it; False, showing nothing, when the snapshot is
        gone or the line has no place. client: the ComputerControlClient whose snapshot it is, the guide's own by default."""
        client = client or self.client
        found = client.element_rect(snapshot_id, element_id) if client is not None else None
        if found is None or not (found[0]["width"] > 0 and found[0]["height"] > 0):
            return False
        rect, target = found
        place = {"n": next(self._ids), "window_id": target["window_id"], "rect": rect, "target": target,
                 "text": text[:MAX_TEXT] if text else None, "pointer": True, "snapshot_id": snapshot_id,
                 "element_id": element_id}
        with self._lock:
            for older in self._places:
                older["pointer"] = False
            self._places = (self._places + [place])[-PLACES:]
            if self._settled:
                self._arm()
            self._send()
        self._changed({"window_id": place["window_id"], "rect": dict(rect), "target": target})
        return True

    def cue(self, speech_id, snapshot_id, elements):
        """Shows elements of snapshot_id, in order, once the clause speech_id starts playing (started)."""
        with self._lock:
            self._cues[speech_id] = (snapshot_id, list(elements))

    def started(self, speech_id):
        with self._lock:
            cued = self._cues.pop(speech_id, None)
        for element_id in cued[1] if cued else ():
            self.show(cued[0], element_id)

    def settle(self):
        """The turn ended well: all goes LINGER seconds from now, or from the last place shown after now."""
        with self._lock:
            self._settled = True
            self._arm()

    def clear(self, reason):
        """Everything goes now, the cues still to play too."""
        with self._lock:
            self._cues.clear()
            self._settled = False
            if self._timer is not None:
                self._timer.cancel()
                self._timer = None
            pointed = any(p["pointer"] for p in self._places)
            if not self._places:
                return
            self._places = []
            self._send()
        LOG.info("guide cleared: %s", reason)
        if pointed:
            self._changed(None)

    def gone(self, annotation_id, reason):
        """The shell took annotation_id down (user, window_gone, overlay_lost); False when it is none of hers."""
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
        LOG.info("guide annotation gone: %s", reason)
        if ended:
            self._changed(None)
        return True

    def _arm(self):
        """Under _lock: the LINGER timer starts again."""
        if self._timer is not None:
            self._timer.cancel()
        timer = self._timer = self._timer_factory(LINGER, lambda: self._expire(timer))
        timer.daemon = True
        timer.start()

    def _expire(self, timer):
        with self._lock:
            if self._timer is not timer:
                return
        self.clear("turn_end")

    def _send(self):
        """Under _lock: the whole list, the boxes oldest first, then the one pointer."""
        listed = []
        for place in self._places:
            box = {"id": f"g{place['n']}-box", "kind": "box", "rect": dict(place["rect"]),
                   "window_id": place["window_id"], "draw_ms": DRAW_MS}
            listed.append({**box, "text": place["text"]} if place["text"] else box)
        listed += [{"id": f"g{place['n']}-pointer", "kind": "pointer", "rect": dict(place["rect"]),
                    "window_id": place["window_id"], "draw_ms": DRAW_MS} for place in self._places if place["pointer"]]
        self._publish("annotations", {"annotations": listed})

    def _changed(self, target):
        for callback in self._listeners:
            callback(target)
