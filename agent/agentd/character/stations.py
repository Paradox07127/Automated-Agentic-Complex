"""Where she stands in the room scene: the shell reports the scene's stations (POST /scene/active), each Spatial poll
derives her situation from the Director's level and the card table and picks a station that fits it, a named request
(POST /scene/station) goes out at once, and each choice reaches the shell as one /feed `station` event whose receipt
(POST /scene/receipts) makes it current. Kept in memory only, and only while scene_studio is on."""
import random
import re
import secrets
import threading
import time
from collections import OrderedDict

from infra import plugins

PLUGIN = "scene_studio"
SITUATIONS = ("default", "greet", "talk", "rest", "play")
# the Director's level (director.LEVELS) -> her situation; None: she stays where she is
LEVEL_SITUATIONS = {"held": None, "give_way": None, "offstage": None, "returned": "greet", "speech": "talk",
                    "attend": "talk", "quiet": "rest", "hard": "rest", "routine": "default", "idle": "default"}
AUTO_GAP = 20.0  # seconds between two switches of her own
STARTED_BY_USER = ("talk", "play")  # entering these goes to their station past AUTO_GAP
NAMED_HOLD = 60.0  # seconds a named station holds her own switches back
DEFAULT_TURN = 240.0  # seconds she stays at one default station before she turns to another
HALTING = ("unsupported", "no_capability")  # receipts after which this scene gets no more switches of her own
MAX_STATIONS = 64
KEPT = 32  # requests a late receipt can still answer
ID = re.compile(r"^[A-Za-z0-9_.:-]{1,64}$")
REQUEST_ID = re.compile(r"^[0-9a-f]{16}$")


def situation(level, playing):
    """Her situation for the Director's level (None before its first poll) and whether a game is in progress."""
    if level is not None and LEVEL_SITUATIONS.get(level, "default") is None:
        return None
    return "play" if playing else LEVEL_SITUATIONS.get(level, "default")


def _id(value):
    return value if isinstance(value, str) and ID.fullmatch(value) else None


def _stations(items):
    """The summary rows of a report, or None when any row does not decode; `when` keeps the known situations."""
    if not isinstance(items, list) or len(items) > MAX_STATIONS:
        return None
    rows = []
    for item in items:
        if not isinstance(item, dict) or _id(item.get("id")) is None:
            return None
        cameras, when, side = item.get("cameras", []), item.get("when", []), item.get("side")
        if not isinstance(cameras, list) or not all(_id(c) for c in cameras) or not isinstance(when, list) \
                or not all(isinstance(w, str) for w in when) or not (side is None or isinstance(side, str)):
            return None
        rows.append({"id": item["id"], "cameras": list(cameras), "when": [w for w in when if w in SITUATIONS],
                     "side": side})
    return rows if len({row["id"] for row in rows}) == len(rows) else None


def valid_report(body):
    """Whether body is a POST /scene/active report: {"scene": null} or {"scene", "default", "stations"}."""
    if not isinstance(body, dict) or "scene" not in body:
        return False
    if body["scene"] is None:
        return True
    rows = _stations(body.get("stations"))
    return _id(body["scene"]) is not None and rows is not None and (
        body.get("default") is None or any(row["id"] == body["default"] for row in rows))


def valid_receipt(body):
    """{"request_id", "seq" of its feed event, "ok", "reason"?}"""
    return isinstance(body, dict) and isinstance(body.get("request_id"), str) \
        and REQUEST_ID.fullmatch(body["request_id"]) is not None and type(body.get("seq")) is int \
        and body["seq"] >= 1 and isinstance(body.get("ok"), bool) \
        and (body.get("reason") is None or isinstance(body["reason"], str) and len(body["reason"]) <= 200)


class Stations:
    def __init__(self, publish, trace, clock=time.monotonic, rng=None, enabled=lambda: plugins.on(PLUGIN)):
        """publish(data): one /feed `station` event. trace(attrs): one scene.station trace event."""
        self.publish, self.trace, self.clock = publish, trace, clock
        self.rng = rng if rng is not None else random.Random()
        self.enabled = enabled
        self._lock = threading.Lock()
        self._sent = OrderedDict()  # request_id -> (scene revision, station, camera)
        self._revision = 0
        self._last_auto = None  # clock() of her last switch of her own
        self._clear(None)

    def _clear(self, scene):
        self.scene = scene  # {"scene", "default", "stations"} of the report, or None
        self._revision += 1
        self.current = None  # {"station", "camera"} the shell last confirmed
        self._applied = 0  # feed seq of the station event whose receipt took effect last; an older one comes too late
        self.situation = None  # the situation the last poll derived
        self._served = None  # the situation whose station was settled
        self._since = self.clock()  # when she last came to a station or settled where she was
        self._hold_until = None  # clock() until which a named station holds her own switches back
        self._halted = False

    def report(self, body):
        """The shell's POST /scene/active report; False (and nothing kept) while the plug-in is off or for a body
        valid_report refuses."""
        if not self.enabled() or not valid_report(body):
            return False
        with self._lock:
            self._clear(None if body["scene"] is None else {
                "scene": body["scene"], "default": body.get("default"), "stations": _stations(body["stations"])})
        return True

    def view(self):
        with self._lock:
            scene = self.scene if self.enabled() else None
            return {"scene": None if scene is None else scene["scene"],
                    "stations": [] if scene is None else [dict(row) for row in scene["stations"]],
                    "current": None if scene is None or self.current is None else dict(self.current),
                    "situation": None if scene is None else self.situation}

    def tick(self, level, playing):
        """One Spatial poll: the Director's level and whether a game is in progress."""
        if not self.enabled():
            if self.scene is not None:
                with self._lock:
                    self._clear(None)
            return
        with self._lock:
            if self.scene is None:
                return
            now = self.clock()
            before, self.situation = self.situation, situation(level, playing)
            now_in = self.situation
            if now_in is None or self._halted:
                return
            if self._hold_until is not None and now < self._hold_until:
                return
            entering = now_in in STARTED_BY_USER and now_in != before
            if not entering and self._last_auto is not None and now - self._last_auto < AUTO_GAP:
                return
            at = self._at()
            fits = [row["id"] for row in self.scene["stations"] if now_in in row["when"]]
            if self._served == now_in:
                if now_in != "default" or now - self._since < DEFAULT_TURN:
                    return
            elif at in fits or not fits:
                self._served, self._since = now_in, now
                return
            choices = [ident for ident in fits if ident != at]
            if not choices:
                self._since = now
                return
            self._served, self._since, self._last_auto = now_in, now, now
            self._send(self.rng.choice(choices), None, "auto")

    def name(self, station, camera=None):
        """A named station (POST /scene/station): (status, body)."""
        with self._lock:
            if self.scene is None:
                return 409, {"error": "no_scene"}
            row = next((row for row in self.scene["stations"] if row["id"] == station), None)
            if row is None:
                return 404, {"error": "unknown_station"}
            if camera is not None and camera not in row["cameras"]:
                return 404, {"error": "unknown_camera"}
            now = self.clock()
            self._hold_until, self._since = now + NAMED_HOLD, now
            self._served = self.situation if self.situation in row["when"] else None
            request_id = self._send(station, camera, "named")
            return 200, {"request_id": request_id, "station": station, "camera": camera}

    def receipt(self, body):
        """The shell's receipt of a `station` event; True when it answers a request of this process not answered yet."""
        with self._lock:
            sent = self._sent.pop(body["request_id"], None)
            if sent is None:
                return False
            revision, station, camera = sent
            if revision != self._revision or body["seq"] < self._applied:
                return True
            self._applied = body["seq"]
            reason = body.get("reason")
            if body["ok"]:
                self.current = {"station": station, "camera": camera}
            elif reason in HALTING:
                self._halted = True
            elif reason in ("busy", "failed"):
                self._served = None  # tried again once the gap allows
            return True

    def _at(self):
        """The station she stands at: the confirmed one, else the scene's default, where the renderer starts her."""
        return self.current["station"] if self.current is not None else self.scene["default"]

    def _send(self, station, camera, reason):
        request_id = secrets.token_hex(8)
        self._sent[request_id] = (self._revision, station, camera)
        while len(self._sent) > KEPT:
            self._sent.popitem(last=False)
        self.trace({"situation": self.situation, "from": self._at(), "to": station, "camera": camera, "reason": reason})
        self.publish({"request_id": request_id, "station": station, **({} if camera is None else {"camera": camera})})
        return request_id
