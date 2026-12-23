"""Desktop-window play: from the Companion's observation of the windows around her (POST /behavior/window_scene),
which windows she stands behind, her peek and push, her give-way when a window covers her, the drag gesture and the
window-top climb candidate. She goes behind a window only by walking past its left or right side, a short way in; a
window the user raises or moves over her stays behind her. Boxes are {x, y, w, h} in C3 global points."""
import random
import threading
import time

PEEK_AFTER = 0.28  # seconds of side contact before she leans out from behind a window
PEEK_HOLD, PEEK_REST = (2.0, 4.0), (3.0, 6.0)  # seconds a peek lasts, then she stands back before the next
PEEK_KEEP = 0.5  # seconds a started peek outlasts its contact
PEEK_SLACK = 0.08  # her widths her middle line may come back past the edge before a started peek ends
PEEKING = frozenset(("behind", "peek"))  # the whys her peek turns between while she stays behind the same windows
SIDE_REACH = 0.65  # her widths from her middle line within which a window side is in contact
STEP = 0.1  # her widths her middle line moves before it is a walk: her standing sway heads nowhere
RESIZE = 0.05  # share of her height it changes by before it is a resize, which scales all of her: no walk
BRACE = 0.8  # seconds she braces against the window she was dropped on
FULL_VISIBLE = 0.02  # share of her body visible below which a window covers her fully
FULL_CLEAR = 0.05  # share visible from which a full cover is over
FULL_DWELL = 0.3  # seconds a full cover lasts before she acts: a window passing over her
FULL_LIMIT = 1.0  # seconds of full cover by which she is visible again unless the renderer started a give-way
GIVE_WAY_WAIT = 3.0  # seconds a started give-way may keep her covered: 3x its shortest walk's 0.94 s, for start and stop;
# also the seconds the renderer has to start one it was asked for
FULL_RECHECK = 0.1  # seconds between observations while a full cover is pending
FAR_WALK = 2.0  # her widths' walk to the nearest spot clear of a full cover past which she comes in front instead
GAP = 16  # points between her body and the side of the window she gives way to: the renderer's give-way kGap
# share of her body behind the window she walked behind past which she turns back; over half, so she can peek. Walk out:
DEEP = 0.6  # 0.6 x 0.4 m wide + kGap 16 pt (0.05 m) + kLeeway 0.3 m < the 1.37 m shortest walk, 0.94 s at 1.453 m/s
PARTIAL_ENTER, PARTIAL_LEAVE, PARTIAL_DWELL = 0.15, 0.05, 0.3  # the front app's window over her: share, share, seconds


def _key(window):
    return window["window_id"], window["generation"]


def _intersection(a, b):
    x, y = max(a["x"], b["x"]), max(a["y"], b["y"])
    w, h = min(a["x"] + a["w"], b["x"] + b["w"]) - x, min(a["y"] + a["h"], b["y"] + b["h"]) - y
    return {"x": x, "y": y, "w": w, "h": h} if w > 0 and h > 0 else None


def _union_box(a, b):
    x, y = min(a["x"], b["x"]), min(a["y"], b["y"])
    return {"x": x, "y": y, "w": max(a["x"] + a["w"], b["x"] + b["w"]) - x, "h": max(a["y"] + a["h"], b["y"] + b["h"]) - y}


def union_area(rects):
    """Area of the union of boxes, by coordinate compression."""
    xs = sorted({v for r in rects for v in (r["x"], r["x"] + r["w"])})
    ys = sorted({v for r in rects for v in (r["y"], r["y"] + r["h"])})
    area = 0.0
    for x0, x1 in zip(xs, xs[1:]):
        for y0, y1 in zip(ys, ys[1:]):
            if any(r["x"] <= x0 and x1 <= r["x"] + r["w"] and r["y"] <= y0 and y1 <= r["y"] + r["h"] for r in rects):
                area += (x1 - x0) * (y1 - y0)
    return area


def side_contact(body, window):
    """The exposed left or right side of `window` alongside her upper body, nearest first: {sign, hand_y}, or None."""
    cx = body["x"] + body["w"] / 2
    best = None
    for edge in window["edges"]:
        if edge["side"] not in ("left", "right"):
            continue
        sign = -1 if edge["side"] == "left" else 1
        distance = abs(cx - (window["frame"]["x"] + (window["frame"]["w"] if sign > 0 else 0)))
        if distance > body["w"] * SIDE_REACH:
            continue
        hand = body["y"] + body["h"] * 0.5
        for lo, hi in edge["segments"]:
            if hi >= body["y"] + 0.28 * body["h"] and lo <= body["y"] + 0.72 * body["h"] \
                    and (best is None or distance < best[0]):
                best = (distance, {"sign": sign, "distance": distance, "segment": (lo, hi), "hand_y": max(lo + 0.5, min(hi - 0.5, hand))})
    return best and best[1]


def _rest(why="rest"):
    return {"mask": [], "pose": {"peek": 0, "push": 0}, "drag_gesture": False, "covered": None, "push": None,
            "recheck_s": None, "why": why}


def _lean(side, body):
    """The peek's signed lean: half for a window side at her middle line, full for one SIDE_REACH past it."""
    return side["sign"] * round(0.5 + 0.5 * min(side["distance"] / (SIDE_REACH * body["w"]), 1.0), 2)


def _rim(scene, window, side, reference):
    """Palm target on the exposed segment, in standing body heights measured up from the feet."""
    x = window["frame"]["x"] + (window["frame"]["w"] if side["sign"] > 0 else 0)
    h = reference["h"]
    y = reference["y"] + h * (0.32 if scene["y_down"] else 0.68)
    low, high = side["segment"]
    y = max(low, min(high, y))
    v = (y - reference["y"]) / h
    return {"x": round((x - reference["x"] - reference["w"] / 2) / h, 4),
            "y": round(1 - v if scene["y_down"] else v, 4)}


def _covered(window):
    return {"window_id": window["window_id"], "generation": window["generation"], "frame": dict(window["frame"])}


class WindowScene:
    def __init__(self, spatial, clock=time.monotonic, rng=None):
        """spatial: her Spatial, which gives window_context(), takes the climb hint and the end of a seat on a window
        and traces each change of decision; clock: seconds for the timers; rng: draws the peek's hold and rest."""
        self.spatial, self.clock, self.rng = spatial, clock, rng or random.Random()
        self._traced = (None, frozenset())  # (the last reply's mask and covered, each why traced since why last changed)
        self._lock = threading.Lock()
        self._session, self._seq = None, None
        # window id -> {key: (generation, frame), front, rev} of the last scene's windows; rev is new when the window
        # appears, moves, changes generation or becomes the front window again
        self._windows, self._rev = {}, 0
        self._moved, self._dragged = 0, False  # how many times the user took her up; whether the last scene had her so
        # holds keyed to a window's state (_state): she does not go behind a window she came in front of or turned back
        # from, nor climb one she gave way to, while it stays as it was (window id -> its _state then)
        self._front_hold = {}
        self._no_climb = {}
        self._partial_hold = {}  # nor give way again to a front window whose partial give-way is over
        self._sent = None  # window id of the last reply's covered
        self._sent_at = None  # clock time since which _sent waits for the renderer's answer
        self._answer = None  # the renderer's last give-way report for _sent: {phase, at}
        self.last = None  # the last scene taken, which the Director's guide level reads; read only
        self.reset()

    def reset(self):
        """Her character or motion changed: what she does among the windows starts over."""
        with self._lock:
            self._reset_play()

    def _reset_play(self):
        self._clear_play()
        self._partial, self._partial_since, self._partial_sent = False, None, None
        self._seat_since, self._seat_ended = None, False

    def _clear_play(self):
        self._anchor, self._behind, self._last = None, True, None
        self._contact = self._brace = self._full_since = self._giving = self._giving_why = None
        self._support = None
        self._was = None  # (her middle line's x, her height) where her last walk or resize was seen

    def state(self, window_id):
        """What a hold on window_id (None: on no window) is keyed to: the window's revision, None once it left the scene
        unless a hold names it, and how many times the user took her up. Spatial calls it under its lock."""
        with self._lock:
            return self._state(window_id)

    def _state(self, window_id):
        window = self._windows.get(window_id)
        return window and window["rev"], self._moved

    def _track(self, scene):
        """Each window's revision and the user's drags of her from one scene."""
        front = scene["front"] and scene["front"]["window_id"]
        seen = {}
        for w in scene["windows"]:
            frame, last = w["frame"], self._windows.get(w["window_id"])
            edges = tuple((e["side"], tuple(tuple(segment) for segment in e["segments"])) for e in w["edges"])
            key = (w["generation"], (frame["x"], frame["y"], frame["w"], frame["h"]), edges)
            if last is None or last["key"] != key or w["window_id"] == front and not last["front"]:
                self._rev += 1
                last = {"rev": self._rev}
            seen[w["window_id"]] = {"key": key, "front": w["window_id"] == front, "rev": last["rev"]}
        # a window out of her reach leaves the scene: one a hold names keeps its revision for her return
        held = self._front_hold.keys() | self._no_climb.keys() | self._partial_hold.keys()
        self._windows = {**{k: v for k, v in self._windows.items() if k in held}, **seen}
        dragged = scene["her"] == "dragging"
        if dragged and not self._dragged:
            self._moved += 1
        self._dragged = dragged

    def covering(self):
        """Whether the last reply asked the renderer to give way to a window that covers her. Spatial calls it under its
        lock; this lock is never held while Spatial is called."""
        with self._lock:
            return self._sent is not None

    def body_action(self, kind, phase, window_id, reason):
        """The renderer core's report of an action it started, ended or refused on its own (C3 body_action): its
        give-way for the window the last reply covered answers that cover, also one that relocates her to a peek."""
        if kind not in ("give_way", "peek"):
            return
        with self._lock:
            if window_id is None or window_id != self._sent:
                return
            if phase == "refused" and reason in ("walking", "busy"):
                phase = "waiting"  # her body is not free yet: the renderer, still asked, gives way once it is
            self._answer = {"phase": phase, "at": self.clock()}

    def post(self, seq, scene, session):
        """One observation; None when `seq` is older than the last one taken from the same sender `session`."""
        ctx = self.spatial.window_context()
        now = self.clock()
        with self._lock:
            if session == self._session and seq < self._seq:
                return None
            self._session, self._seq = session, seq
            previous, self.last = self.last, scene
            self._stop_walk = False
            reply, climb, end_seat = self._decide(scene, ctx, now)
            stop_walk = self._stop_walk
            sent = reply["covered"] and reply["covered"]["window_id"]
            if sent != self._sent:
                self._sent, self._answer, self._sent_at = sent, None, now
            why, place = reply["why"], (tuple(reply["mask"]), sent)
            last_place, whys = self._traced
            # Her peek's turns out and back trace once each while she stays behind the same windows.
            if not (whys == {why} or why in PEEKING and whys <= PEEKING and place == last_place):
                whys = frozenset()
            traced = why not in whys
            self._traced = place, whys | {why}
        if traced:
            self.spatial.trace_window({"why": reply["why"], "peek": reply["pose"]["peek"], "push": reply["pose"]["push"],
                                       "covered": reply["covered"] and reply["covered"]["window_id"],
                                       "mask": reply["mask"]})
        if end_seat:
            self.spatial.end_window_seat()
        if stop_walk:
            self.spatial.end_walk_for_cover()
        self.spatial.window_climb(climb)
        self.spatial.director.guide_scene(previous, scene)
        return {"seq": seq, **reply}

    def _decide(self, scene, ctx, now):
        """(reply, climb hint or None, whether her seat on a window ends)."""
        if scene is not None:
            self._track(scene)
            self._front_hold = {k: v for k, v in self._front_hold.items() if v == self._state(k)}
            self._no_climb = {k: v for k, v in self._no_climb.items() if v == self._state(k)}
            self._partial_hold = {k: v for k, v in self._partial_hold.items() if v == self._state(k)}
        if scene is None or scene["her"] == "dragging":
            self._reset_play()
            reply = _rest()
            reply["drag_gesture"] = scene is not None and scene["play"] and not ctx["reduce_motion"]
            return reply, None, False
        if scene["her"] == "attached":
            return self._seated(scene, now)
        self._seat_since, self._seat_ended = None, False
        reply, body, windows = _rest(), scene["body"], scene["windows"]
        recheck = []
        anchor = None
        if scene["play"]:
            anchor = self._depth(scene, ctx, now, reply)
        else:
            self._clear_play()
        mask = []
        if anchor is not None and self._behind:
            visual = _union_box(body, scene["visual"])
            mask = [w for w in windows if w["order"] <= anchor["order"] and _intersection(visual, w["frame"])]
        if self._full(scene, ctx, now, mask, reply, recheck):
            self._support = None
            return self._done(reply, recheck), None, False
        reply["mask"] = [w["window_id"] for w in mask]
        self._turn_back(scene, ctx, now, anchor)
        self._keep_giving(scene, ctx, now, reply, recheck)
        if self._anchor is None:  # she came in front of the window she gave way to
            anchor = None
        self._partial_rule(scene, ctx, now, reply, recheck)
        if anchor is not None:
            self._peek(scene, ctx, now, anchor, reply, recheck)
        self._rest_hand(scene, ctx, now, reply, recheck)
        climb = None  # whether she reaches its top is the body_state's window_tops[].climb, which the Director reads
        if scene["play"] and anchor is not None and scene["her"] == "free" and self._behind and not scene["window_drag"] \
                and not ctx["stay"] and not ctx["reduce_motion"] and anchor["window_id"] not in self._no_climb:
            climb = {"window_id": anchor["window_id"], "generation": anchor["generation"]}
        return self._done(reply, recheck), climb, False

    @staticmethod
    def _done(reply, recheck):
        reply["recheck_s"] = round(max(min(recheck), 0.01), 3) if recheck else None
        return reply

    def _seated(self, scene, now):
        """She sits on or climbs a window: a window over her for FULL_DWELL ends that seat; the renderer masks her."""
        self._clear_play()
        self._partial, self._partial_since, self._partial_sent = False, None, None
        visible = scene["attached_visible"]
        if visible is None or visible >= FULL_CLEAR:
            self._seat_since, self._seat_ended = None, False
        elif visible < FULL_VISIBLE and self._seat_since is None:
            self._seat_since = now
        if self._seat_since is None or self._seat_ended:
            return _rest(), None, False
        if now - self._seat_since < FULL_DWELL:
            reply = _rest("full_cover_wait")
            reply["recheck_s"] = FULL_RECHECK
            return reply, None, False
        self._seat_ended = True
        return _rest("seat_covered"), None, True

    def _depth(self, scene, ctx, now, reply):
        """The window she stands behind, or in front of every window when self._behind is False; None for none. She
        goes behind a window as she walks toward its side and comes out once clear of it. A drop brings her in front of
        the window under her and may push it."""
        windows, body = scene["windows"], scene["body"]
        find = lambda key: next((w for w in windows if _key(w) == key), None)  # noqa: E731
        middle, was = body["x"] + body["w"] / 2, self._was
        heading = 0 if was is None else middle - was[0]
        resized = was is not None and abs(body["h"] - was[1]) > RESIZE * was[1]
        if abs(heading) < STEP * body["w"] or resized:
            heading = 0
        if heading or resized or was is None:
            self._was = middle, body["h"]
        if scene["her"] == "dropped":
            anchor = next((w for w in windows if _intersection(w["frame"], body)), None)
            self._behind = False
            if ctx["push"] and not ctx["stay"] and not ctx["reduce_motion"]:
                for w in windows:
                    side = side_contact(body, w)
                    if side is None:
                        continue
                    anchor = w
                    self._brace = {"key": _key(w), "sign": side["sign"], "until": now + BRACE, "body": body}
                    reply["push"] = {"window_id": w["window_id"], "generation": w["generation"],
                                     "direction": -side["sign"], "hand_y": side["hand_y"]}
                    break
        else:
            anchor = self._anchor and find(self._anchor)
            if self._last is not None and anchor is None and self._anchor is not None and self._anchor in self._last:
                # her window went: she stays behind the one that stood just in front of it
                survivor = next((find(k) for k in reversed(self._last[:self._last.index(self._anchor)]) if find(k)), None)
                if survivor is not None:
                    anchor, self._behind = survivor, True
            if anchor is not None and not _intersection(_union_box(body, scene["visual"]), anchor["frame"]):
                side = side_contact(body, anchor)
                brace = self._brace
                braced = brace is not None and brace["key"] == _key(anchor) and now < brace["until"]
                if (side is None or side["sign"] * heading >= 0) and not braced:
                    anchor = None  # she walked out, or stands beside it
            if ctx["bust"] and self._behind:
                anchor = None  # bust framing forbids her walks: she cannot walk out from behind a window either
            side = self._approach(scene, ctx, heading)
            if side is not None and (anchor is None or not self._behind or side["order"] > anchor["order"]):
                anchor, self._behind = side, True
        self._last = [_key(w) for w in windows]
        self._anchor = anchor and _key(anchor)
        if anchor is None:
            self._contact = self._brace = None
        return anchor

    def _approach(self, scene, ctx, heading):
        """The window whose left or right side she walks toward, within side contact reach and not yet past it: the
        window she goes behind before any of her crosses it. None while she drops, is quiet or stands, and in bust
        framing; never the front app's window or one held in front."""
        if scene["her"] != "free" or not heading or ctx["reduce_motion"] or ctx["typing"] or ctx["bust"]:
            return None
        body, front = scene["body"], scene["front"] and scene["front"]["window_id"]
        middle, best = body["x"] + body["w"] / 2, None
        for w in scene["windows"]:
            if w["window_id"] == front or w["window_id"] in self._front_hold:
                continue
            side = side_contact(body, w)
            if side is None or side["sign"] * heading >= 0:
                continue
            edge = w["frame"]["x"] + (w["frame"]["w"] if side["sign"] > 0 else 0)
            # her middle line was outside the side at the last sample: a walk may cross it between two samples
            if (middle - heading - edge) * side["sign"] >= 0 and (best is None or side["distance"] < best[0]):
                best = (side["distance"], w)
        return best and best[1]

    def _turn_back(self, scene, ctx, now, anchor):
        """Behind a window past DEEP of her body she gives way to it, and neither goes behind it again nor climbs it
        while it stays as it was."""
        if anchor is None or not self._behind or self._giving is not None or ctx["stay"] or ctx["bust"]:
            return
        body = scene["body"]
        overlap = _intersection(anchor["frame"], body)
        if overlap is not None and overlap["w"] * overlap["h"] > DEEP * body["w"] * body["h"]:
            self._giving, self._giving_why = _key(anchor), "deep_give_way"
            self._stop_walk = True
            state = self._state(anchor["window_id"])
            self._front_hold[anchor["window_id"]] = self._no_climb[anchor["window_id"]] = state

    def _full(self, scene, ctx, now, mask, reply, recheck):
        """The covered rule: True when it decides this reply. Her give-way lasts until the renderer refuses or ends it,
        GIVE_WAY_WAIT after it started it, or FULL_LIMIT into the cover when the renderer does not answer or refused it
        while her body was not free."""
        body = scene["body"]
        area = body["w"] * body["h"]
        overlaps = [r for r in (_intersection(w["frame"], body) for w in mask) if r is not None]
        visible = 1 - union_area(overlaps) / area
        if visible >= FULL_CLEAR:
            self._full_since = None
        elif visible < FULL_VISIBLE and self._full_since is None:
            self._full_since = now
        if self._full_since is not None and scene["window_drag"]:
            self._full_since = now  # the window is in the user's hand: the time counts from its release
        if self._full_since is None:
            return False
        elapsed = now - self._full_since
        reply["mask"] = [w["window_id"] for w in mask]
        if elapsed < FULL_DWELL:
            reply["why"] = "full_cover_wait"
            giving = next((w for w in mask if _key(w) == self._giving), None)
            if giving is not None:  # a give-way under way goes on
                reply["covered"] = _covered(giving)
            recheck.append(FULL_RECHECK)
            return True
        if not ctx["stay"] and not ctx["bust"]:
            target = max(mask, key=lambda w: (r := _intersection(w["frame"], body)) and r["w"] * r["h"] or 0)
            frame, middle = target["frame"], body["x"] + body["w"] / 2
            walk = min(middle - frame["x"], frame["x"] + frame["w"] - middle) + GAP + body["w"] / 2
            # a longer run does not clear her by FULL_LIMIT: she comes in front at once
            if walk <= FAR_WALK * body["w"]:
                if self._giving != _key(target):
                    self._stop_walk = True
                self._giving, self._giving_why = _key(target), "full_cover_give_way"
                self._no_climb[target["window_id"]] = self._state(target["window_id"])
                reply["covered"] = _covered(target)
                answer = self._answer if self._sent == target["window_id"] else None
                if (answer is None or answer["phase"] == "waiting") and elapsed < FULL_LIMIT:
                    reply["why"] = "full_cover_give_way"
                    recheck.append(min(FULL_RECHECK, FULL_LIMIT - elapsed))
                    return True
                if answer is not None and answer["phase"] == "started" and now - answer["at"] < GIVE_WAY_WAIT:
                    reply["why"] = "full_cover_give_way"
                    recheck.append(min(FULL_RECHECK, GIVE_WAY_WAIT - (now - answer["at"])))
                    return True
        else:
            contact = next(((w, s) for w in mask for s in [side_contact(body, w)] if s is not None), None)
            if elapsed < FULL_LIMIT and contact is not None and not ctx["reduce_motion"]:
                reply["pose"]["peek"] = _lean(contact[1], body)
                reply["pose"]["rim"] = _rim(scene, *contact, body)
                reply["why"] = "full_cover_peek"
                recheck.append(min(FULL_RECHECK, FULL_LIMIT - elapsed))
                return True
        # in front of every window
        self._anchor = None
        for w in mask:
            self._front_hold[w["window_id"]] = self._state(w["window_id"])
        self._full_since = self._contact = None
        reply["mask"], reply["pose"]["peek"], reply["why"] = [], 0, "full_cover_front"
        return True

    def _left(self, window_id, now):
        """Seconds the renderer has left for its give-way to window_id, at most 0 once that is over: it refused or ended
        it, or GIVE_WAY_WAIT went by since it started it, refused it while her body was not free or, unanswered, since it
        was asked."""
        if self._sent != window_id:
            return GIVE_WAY_WAIT  # asked with this reply
        answer = self._answer
        if answer is not None and answer["phase"] not in ("started", "waiting"):
            return 0.0
        return GIVE_WAY_WAIT - (now - (self._sent_at if answer is None else answer["at"]))

    def _keep_giving(self, scene, ctx, now, reply, recheck):
        """After a full cover or a turn back she walks on until the window she gives way to no longer overlaps her. Once
        the renderer's give-way is over (_left) while the window still overlaps her: she comes in front of it."""
        if self._giving is None:
            return
        window = next((w for w in scene["windows"] if _key(w) == self._giving), None)
        body = scene["body"]
        overlap = window and _intersection(window["frame"], body)
        if ctx["stay"] or ctx["bust"] or not overlap or overlap["w"] * overlap["h"] < PARTIAL_LEAVE * body["w"] * body["h"]:
            self._giving = None
            return
        left = self._left(window["window_id"], now)
        if left <= 0:
            self._giving = self._anchor = self._contact = None
            self._front_hold[window["window_id"]] = self._state(window["window_id"])
            reply["mask"], reply["why"] = [], "full_cover_front"
            return
        reply["covered"] = _covered(window)
        reply["why"] = self._giving_why if window["window_id"] in reply["mask"] else "full_cover_front"
        recheck.append(left)

    def _partial_rule(self, scene, ctx, now, reply, recheck):
        """The front app's window over at least PARTIAL_ENTER of her for PARTIAL_DWELL: she gives way unless she stays
        or the user types; it ends under PARTIAL_LEAVE for PARTIAL_DWELL, or once the renderer's give-way is over
        (_left) until the window changes."""
        front = scene["front"]
        fraction = front["fraction"] if front is not None else 0.0
        if fraction < PARTIAL_LEAVE if self._partial else fraction >= PARTIAL_ENTER:
            self._partial_since = now if self._partial_since is None else self._partial_since
            if now - self._partial_since >= PARTIAL_DWELL:
                self._partial, self._partial_since = not self._partial, None
            else:
                recheck.append(PARTIAL_DWELL - (now - self._partial_since))
        else:
            self._partial_since = None
        if not self._partial or ctx["stay"] or fraction < PARTIAL_LEAVE:
            self._partial_sent = None
            return
        window = next((w for w in scene["windows"] if _key(w) == (front["window_id"], front["generation"])), None)
        if window is None or ctx["typing"] and self._partial_sent != _key(window) or reply["covered"] is not None:
            return
        wid = window["window_id"]
        if self._partial_sent == _key(window) and self._left(wid, now) <= 0:
            self._partial_hold[wid] = self._state(wid)
        if wid in self._partial_hold:
            self._partial_sent = None
            return
        self._partial_sent = _key(window)
        reply["covered"], reply["why"] = _covered(window), "partial_give_way"
        recheck.append(self._left(wid, now))

    def _rest_hand(self, scene, ctx, now, reply, recheck):
        """Rest a palm once per encounter with an exposed vertical rim. No window nudge or depth change."""
        if (not scene["play"] or scene["her"] != "free" or ctx["reduce_motion"] or ctx["typing"]
                or ctx["bust"] or scene["window_drag"] or reply["covered"] or self._contact
                or reply["why"] not in ("front", "rest")):
            self._support = None
            return
        body = scene["body"]
        for window in scene["windows"]:
            side = side_contact(body, window)
            if side is None:
                continue
            key = (_key(window), side["sign"])
            held = self._support
            current = held and held["key"] == key
            # Leave a window raised across her middle alone. She reaches from the clear side only.
            target = _rim(scene, window, side, body)
            if not (0 < -target["x"] * side["sign"] <= 0.28 and 0.52 <= target["y"] <= 0.78):
                continue
            middle = body["x"] + body["w"] / 2
            if not current or abs(held["middle"] - middle) > body["w"] * STEP:
                held = self._support = {"key": key, "middle": middle, "since": now}
            elapsed = now - held["since"]
            if elapsed < PEEK_AFTER:
                recheck.append(PEEK_AFTER - elapsed)
            elif elapsed < PEEK_AFTER + PEEK_HOLD[0]:
                reply["pose"].update(push=-side["sign"], rim=target)
                reply["why"] = "support"
                recheck.append(PEEK_AFTER + PEEK_HOLD[0] - elapsed)
            return
        self._support = None

    def _peek(self, scene, ctx, now, anchor, reply, recheck):
        """The brace after a drop; else her lean out past the side of a window in front of her that reaches her middle
        line, after PEEK_AFTER of contact: PEEK_HOLD out, PEEK_REST back, again while the contact lasts. None from a
        window she gives way to."""
        body = scene["body"]
        boundary = anchor["order"] + 1 if self._behind else 0
        if reply["why"] == "rest":
            reply["why"] = "behind" if self._behind else "front"
        near = [] if ctx["reduce_motion"] else [
            (w, s) for w in scene["windows"] if w["order"] <= anchor["order"] for s in [side_contact(body, w)] if s is not None]
        brace = self._brace
        if not near:
            self._brace = None
        elif brace is not None and now < brace["until"] and any(_key(w) == brace["key"] for w, _ in near):
            w, side = next((w, s) for w, s in near if _key(w) == brace["key"])
            reply["pose"].update(push=-brace["sign"], rim=_rim(scene, w, side, brace["body"]))
            reply["why"] = "brace"
            recheck.append(brace["until"] - now)
            return
        middle, c = body["x"] + body["w"] / 2, self._contact
        if c is not None and (reply["covered"] is not None or c["key"][0] in (self._giving, self._partial_sent)):
            c = self._contact = None
        slack = PEEK_SLACK * body["w"] if c is not None else 0
        contact = next(((w, s) for w, s in near if w["order"] < boundary and reply["covered"] is None
                        and _key(w) not in (self._giving, self._partial_sent)
                        and w["frame"]["x"] - slack <= middle <= w["frame"]["x"] + w["frame"]["w"] + slack), None)
        if contact is None and (c is None or now - c["seen"] >= PEEK_KEEP or not near):
            self._contact = None
            return
        if contact is not None:
            window, side = contact
            key = (_key(window), side["sign"])
            if c is None or c["key"] != key:
                c = self._contact = {"key": key, "on": False, "until": now + PEEK_AFTER}
            c.update(seen=now, side=side, rim=_rim(scene, window, side, body))
        else:
            recheck.append(PEEK_KEEP - (now - c["seen"]))
        if now >= c["until"]:
            c["on"] = not c["on"]
            c["until"] = now + self.rng.uniform(*(PEEK_HOLD if c["on"] else PEEK_REST))
        if c["on"]:
            reply["pose"].update(peek=_lean(c["side"], body), rim=c["rim"])
            reply["why"] = "peek"
        recheck.append(c["until"] - now)
