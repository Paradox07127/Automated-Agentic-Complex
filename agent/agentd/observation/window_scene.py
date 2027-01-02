"""Boxes are {x, y, w, h} in C3 global points."""
import math
import random
import threading
import time

PEEK_AFTER = 0.28  # seconds of side contact, her body free, before she leans out from behind a window
PEEK_HOLD = (2.0, 4.0)  # seconds the one peek of a stay behind a window lasts
PEEK_RECHECK = 0.25  # seconds between observations while she leans: what takes her body ends it
PEEK_KEEP = 0.5  # seconds a started peek outlasts its contact
PEEK_SLACK = 0.08  # her widths her middle line may come back past the edge
PEEKING = frozenset(("behind", "peek"))
SIDE_REACH = 0.65  # her widths from her middle line within which a window side is in contact
STEP = 0.1  # her widths her middle line moves before it is a walk: her standing sway heads nowhere
RESIZE = 0.05  # share of her height it changes by before it is a resize, which scales all of her: no walk
BRACE = 0.8  # seconds she braces against the window she was dropped on
FULL_VISIBLE = 0.02  # share of her body visible below which a window covers her fully
FULL_CLEAR = 0.05  # share visible from which a full cover is over
FULL_DWELL = 0.3  # seconds a full cover lasts before she acts: a window passing over her
FULL_LIMIT = 1.0  # seconds of full cover by which she is visible again unless the renderer started a give-way
GIVE_WAY_WAIT = 3.0  # seconds for a give-way asked for to start
FULL_RECHECK = 0.1  # seconds between observations while a full cover is pending
WALK_RECHECK = 0.3  # seconds between observations while a window waits for her walk to end
FAR_WALK = 2.0  # her widths' walk to the nearest spot clear of a full cover past which she comes in front instead
GAP = 16  # points; the renderer's give-way kGap
DEEP = 0.6  # share of her behind a window past which she turns back, so walking out stays a short walk
FAR_WINDOW = 300  # points between her middle and a new front window's from which she glances at it
PARTIAL_ENTER, PARTIAL_LEAVE, PARTIAL_DWELL = 0.15, 0.05, 0.3  # the front app's window over her: share, share, seconds
SEATED_ENTER, SEATED_LEAVE = 0.6, 0.5  # the same shares while she sits on the ground
HIT_SPEED, HIT_FAST = 1.0, 4.0  # her widths a second from which a window that touches her makes her stagger, and dodge
HIT_AHEAD = 0.35  # seconds before a fast window reaches her from which she dodges
HIT_REST = 6.0  # seconds between two such reactions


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
    xs = sorted({v for r in rects for v in (r["x"], r["x"] + r["w"])})
    ys = sorted({v for r in rects for v in (r["y"], r["y"] + r["h"])})
    area = 0.0
    for x0, x1 in zip(xs, xs[1:]):
        for y0, y1 in zip(ys, ys[1:]):
            if any(r["x"] <= x0 and x1 <= r["x"] + r["w"] and r["y"] <= y0 and y1 <= r["y"] + r["h"] for r in rects):
                area += (x1 - x0) * (y1 - y0)
    return area


def side_contact(body, window):
    """The nearest exposed left or right side of `window` alongside her upper body, or None."""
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
    return {"mask": [], "pose": {"peek": 0, "push": 0}, "covered": None, "push": None, "hit": None,
            "recheck_s": None, "why": why}


def _lean(side, body):
    return side["sign"] * round(0.5 + 0.5 * min(side["distance"] / (SIDE_REACH * body["w"]), 1.0), 2)


def _rim(scene, window, side, reference):
    """In standing body heights, measured up from the feet."""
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


def _far(scene, window_id):
    """A window the scene does not list is out of her reach."""
    frame = next((w["frame"] for w in scene["windows"] if w["window_id"] == window_id), None)
    middle = lambda b: (b["x"] + b["w"] / 2, b["y"] + b["h"] / 2)  # noqa: E731
    return frame is None or math.dist(middle(frame), middle(scene["body"])) > FAR_WINDOW


class WindowScene:
    def __init__(self, spatial, clock=time.monotonic, rng=None):
        self.spatial, self.clock, self.rng = spatial, clock, rng or random.Random()
        self._lock = threading.Lock()
        self._session, self._seq = None, None
        self._windows, self._rev = {}, 0
        self._moved, self._dragged = 0, False
        self._body_rev = -1
        self._front = None  # the last front window, kept while there is none
        self.last = None
        self._hit_at = -math.inf
        self.reset()

    def reset(self):
        """Another body: it has made no walk and left no window alone."""
        with self._lock:
            self._reset_play()
            self._traced = (None, frozenset())
            self._left_alone = {}  # window id -> (its state then, what she does not do there until that changes)
            self._sent = self._sent_state = self._answer = None
            self._sent_at = None  # clock time since which _sent waits for the renderer's answer

    def _reset_play(self):
        self._clear_play()
        self._seat_since, self._seat_ended = None, None

    def _clear_play(self):
        self._partial, self._partial_since, self._partial_sent = False, None, None
        self._anchor, self._behind, self._last = None, True, None
        self._contact = self._brace = self._full_since = self._giving = self._giving_why = None
        self._was = None
        self._peeked = None  # the window she is behind, once she leaned out from it

    def state(self, window_id):
        with self._lock:
            return self._state(window_id)

    def _state(self, window_id):
        window = self._windows.get(window_id)
        return window and window["rev"], self._moved

    def _track(self, scene):
        front = scene["front"] and scene["front"]["window_id"]
        # A replacement can be reported even when it is outside the nearby scene.
        for w in [*scene["pointed"], scene["front"]]:
            if w is not None and (last := self._windows.get(w["window_id"])) and last["key"][0] != w["generation"]:
                del self._windows[w["window_id"]]
                self._left_alone.pop(w["window_id"], None)
        seen = {}
        for w in scene["windows"]:
            frame, last = w["frame"], self._windows.get(w["window_id"])
            edges = tuple((e["side"], tuple(tuple(segment) for segment in e["segments"])) for e in w["edges"])
            key = (w["generation"], (frame["x"], frame["y"], frame["w"], frame["h"]), edges)
            if last is None or last["key"] != key or w["window_id"] == front and not last["front"]:
                self._rev += 1
                last = {"rev": self._rev}
                self._left_alone.pop(w["window_id"], None)
            seen[w["window_id"]] = {"key": key, "front": w["window_id"] == front, "rev": last["rev"]}
        dragged = scene["her"] == "dragging"
        if dragged and not self._dragged:
            self._moved += 1
            self._left_alone.clear()
            self._windows.clear()
        elif self.last is not None:
            for w in self.last["windows"]:
                wid = w["window_id"]
                if wid not in seen and wid not in self._left_alone:
                    self._windows.pop(wid, None)
        self._windows.update(seen)
        self._dragged = dragged

    def _leave_alone(self, window_id, *what):
        """what: "behind" (she does not go behind it), "climb" (nor onto it), "give_way" (nor out of its way)."""
        state = self._state(window_id)
        kept = self._left_alone.get(window_id, (state, ()))
        self._left_alone[window_id] = state, {*what, *(kept[1] if kept[0] == state else ())}

    def _leaves(self, window_id, what):
        return what in self._left_alone.get(window_id, (None, ()))[1]

    def covering(self):
        """Spatial calls it under its lock; this lock is never held while Spatial is called."""
        with self._lock:
            return self._covering()

    def _covering(self):
        return self._sent is not None and (self._answer is None or self._answer["phase"] not in ("ended", "refused"))

    def leaning(self):
        """As covering, under Spatial's lock."""
        with self._lock:
            return self._contact is not None and self._contact["on"]

    def body_action(self, body):
        kind, phase, window_id = body["kind"], body["phase"], body["window_id"]
        if kind not in ("give_way", "give_way_stand", "peek"):
            return
        with self._lock:
            if self._answer and body["at_ms"] < self._answer["at_ms"]:
                return
            if self._sent is None or window_id != self._sent[0]:
                if self._answer and phase == "started":
                    self._answer.pop("walking", None)  # another window or a keep-clear
                return
            if kind == "give_way_stand":  # she walks once she stands
                phase = "standing" if phase == "started" else "waiting"
            covering = self._covering()
            self._answer = {"phase": phase, "at": self.clock(), "at_ms": body["at_ms"]}
            if phase == "started":
                self._answer["walking"] = False
            released = covering and not self._covering()
        if released:
            self.spatial.wake()

    def body_report(self, state):
        """A free body after this walk recovers a lost end. A gap or a new link can lose the walk itself too."""
        with self._lock:
            answer = self._answer
            if state is None:
                self._body_rev = -1
                return
            if state["rev"] <= self._body_rev:  # capabilities can repeat a report
                return
            missed = self._body_rev < 0 or state["rev"] > self._body_rev + 1
            self._body_rev = state["rev"]
            if not answer or "walking" not in answer or state["at_ms"] < answer["at_ms"]:
                return
            released = False
            if state["holder"] == "give_way":
                answer.update(walking=True, at_ms=state["at_ms"])
            elif state["at_ms"] > answer["at_ms"]:
                walked = answer["walking"] or missed
                free = state["holder"] is None and not state["blocks"] and not state["user_dances"]
                if walked and not free:  # what took her body from the walk may keep it: she comes free later
                    answer["walking"] = True
                    return
                del answer["walking"]
                if walked:
                    released = True
                    answer.update(phase="ended", at_ms=state["at_ms"])
        if released:
            self.spatial.wake()

    def post(self, seq, scene, session):
        """One observation; None when `seq` is older than the last one taken from the same sender `session`."""
        ctx = self.spatial.window_context()
        now = self.clock()
        with self._lock:
            if session == self._session and seq < self._seq:
                return None
            if session != self._session or scene is None:
                self._windows.clear()
                self._left_alone.clear()
                self._reset_play()
            self._session, self._seq = session, seq
            front, focused = self._front, None
            if scene is not None and scene["front"] is not None:
                self._front = scene["front"]["window_id"]
                if front not in (None, self._front) and _far(scene, self._front):
                    focused = self._front
            covering = self._covering()
            reply, rim, end_seat = self._decide(scene, ctx, now)
            previous, self.last = self.last, scene
            sent = reply["covered"] and _key(reply["covered"])
            if sent != self._sent:
                self._sent, self._answer, self._sent_at = sent, None, now
                self._sent_state = sent and self._state(sent[0])
            why, place = reply["why"], (tuple(reply["mask"]), sent)
            last_place, whys = self._traced
            if not (whys == {why} or why in PEEKING and whys <= PEEKING and place == last_place):
                whys = frozenset()
            traced = why not in whys or reply["hit"] is not None
            self._traced = place, whys | {why}
        if covering and sent is None:
            self.spatial.wake()
        if traced:
            self.spatial.trace_window({"why": reply["why"], "peek": reply["pose"]["peek"], "push": reply["pose"]["push"],
                                       "covered": reply["covered"] and reply["covered"]["window_id"], "hit": reply["hit"],
                                       "mask": reply["mask"]})
        if end_seat:
            self.spatial.end_window_seat()
        self.spatial.window_rim(rim)
        self.spatial.director.guide_scene(previous, scene)
        if focused is not None:
            self.spatial.user_focus(focused)
        return {"seq": seq, **reply}

    def _decide(self, scene, ctx, now):
        """(reply, the window whose top she may take or None, whether her seat on a window ends)."""
        if scene is None:
            return _rest(), None, False
        self._track(scene)
        if scene["her"] == "dragging":
            self._reset_play()
            return _rest(), None, False
        if scene["her"] == "attached":
            return self._seated(scene, ctx, now)
        self._seat_since, self._seat_ended = None, None
        # A walk out from under a window goes on by that window's rules; on any other she is judged where it ends.
        if ctx["gives_way"] and (self._giving is None or self._giving != self._sent):
            ctx = {**ctx, "walking": True}
        previous, front = self.last and self.last["front"], scene["front"]
        if (previous and _key(previous)) != (front and _key(front)):
            self._partial, self._partial_since, self._partial_sent = False, None, None
        reply, body, windows = _rest(), scene["body"], scene["windows"]
        recheck = []
        anchor = self._depth(scene, ctx, now, reply)
        mask = []
        if anchor is not None and self._behind:
            visual = _union_box(body, scene["visual"])
            mask = [w for w in windows if w["order"] <= anchor["order"] and _intersection(visual, w["frame"])]
        if self._full(scene, ctx, now, mask, reply, recheck):
            return self._done(reply, recheck), None, False
        reply["mask"] = [w["window_id"] for w in mask]
        self._turn_back(scene, ctx, anchor, recheck)
        self._keep_giving(scene, ctx, now, reply, recheck)
        if ctx["gives_way"] and self._giving is None:  # clear of that window, her walk still ends first
            ctx = {**ctx, "walking": True}
        if self._anchor is None:
            anchor = None
        self._partial_rule(scene, ctx, now, reply, recheck)
        if anchor is not None:
            self._peek(scene, ctx, now, anchor, reply, recheck)
        self._hit(scene, ctx, now, anchor, reply)
        rim = None
        if anchor is not None and scene["her"] == "free" and self._behind and not scene["window_drag"] \
                and not ctx["stay"] and not self._leaves(anchor["window_id"], "climb"):
            rim = {"window_id": anchor["window_id"], "generation": anchor["generation"]}
        return self._done(reply, recheck), rim, False

    def _hit(self, scene, ctx, now, anchor, reply):
        """A window whose leading side comes at her upper body: she dodges a fast one, staggers from the touch of another."""
        if not ctx["push"] or not ctx["free"] or not ctx["startles"] or ctx["stay"] or ctx["bust"] or ctx["seated"] \
                or scene["her"] != "free" or now - self._hit_at < HIT_REST:
            return
        body = scene["body"]
        for w in scene["windows"]:
            speed, toward = abs(w["vx"]) / body["w"], 1 if w["vx"] > 0 else -1
            if speed < HIT_SPEED or anchor is not None and self._behind and w["order"] <= anchor["order"]:
                continue
            lead = w["frame"]["x"] + (w["frame"]["w"] if toward > 0 else 0)
            far = toward * (body["x"] + (0 if toward > 0 else body["w"]) - lead) / body["w"]  # her widths, below 0 over her
            fast = speed >= HIT_FAST
            if not -0.5 < far <= (speed * HIT_AHEAD if fast else 0):
                continue
            low, high = body["y"] + 0.28 * body["h"], body["y"] + 0.72 * body["h"]
            side = "right" if toward > 0 else "left"
            if any(e["side"] == side and any(hi >= low and lo <= high for lo, hi in e["segments"]) for e in w["edges"]):
                self._hit_at = now
                reply["hit"] = {"window_id": w["window_id"], "from": "left" if toward > 0 else "right", "fast": fast}
                return

    @staticmethod
    def _done(reply, recheck):
        reply["recheck_s"] = round(max(min(recheck), 0.01), 3) if recheck else None
        return reply

    @staticmethod
    def _seat_cover(scene):
        body = scene["body"]
        over = [(w, r["w"] * r["h"]) for w in scene["windows"] if (r := _intersection(w["frame"], body))]
        if over:
            area = body["w"] * body["h"]
            solid = [w for w, a in over if a >= PARTIAL_LEAVE * area]
            return _covered(min(solid or [w for w, _ in over], key=lambda w: w["order"]))
        front = scene["front"]
        if front is not None and _intersection(front["frame"], body):
            return _covered(front)
        return None

    def _seated(self, scene, ctx, now):
        self._clear_play()
        visible = scene["attached_visible"]
        if visible is None or visible >= FULL_CLEAR:
            self._seat_since, self._seat_ended = None, None
        elif visible < FULL_VISIBLE and self._seat_since is None:
            self._seat_since = now
        if self._seat_since is None:
            return _rest(), None, False
        if self._seat_ended is not None:
            if self._seat_ended == "cover":
                reply = _rest("seat_covered")
                reply["covered"] = self._seat_cover(scene)
                return reply, None, False
            return _rest(), None, False
        if now - self._seat_since < FULL_DWELL:
            reply = _rest("full_cover_wait")
            reply["recheck_s"] = FULL_RECHECK
            return reply, None, False
        reply = _rest("seat_covered")
        if ctx["window_sit"]:
            self._seat_ended = "cancel"
            return reply, None, True
        self._seat_ended = "cover"
        reply["covered"] = self._seat_cover(scene)
        return reply, None, True

    def _depth(self, scene, ctx, now, reply):
        """The window she stands behind, or in front of every window when self._behind is False; None for none."""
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
            if ctx["push"] and not ctx["stay"]:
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
            if self._behind and self._last is not None and anchor is None and self._anchor in self._last:
                survivor = next((find(k) for k in reversed(self._last[:self._last.index(self._anchor)]) if find(k)), None)
                if survivor is not None:
                    anchor, self._behind = survivor, True
            if anchor is not None and not _intersection(_union_box(body, scene["visual"]), anchor["frame"]):
                side = side_contact(body, anchor)
                brace = self._brace
                braced = brace is not None and brace["key"] == _key(anchor) and now < brace["until"]
                if (side is None or side["sign"] * heading >= 0) and not braced:
                    anchor = None
            if ctx["bust"] and self._behind:
                anchor = None
            side = self._approach(scene, ctx, heading)
            if side is not None and (anchor is None or not self._behind or side["order"] > anchor["order"]):
                anchor, self._behind = side, True
        self._last = [_key(w) for w in windows]
        self._anchor = anchor and _key(anchor)
        if anchor is None:
            self._contact = self._brace = self._peeked = None
        return anchor

    def _approach(self, scene, ctx, heading):
        if scene["her"] != "free" or not heading or ctx["typing"] or ctx["bust"]:
            return None
        body, front = scene["body"], scene["front"] and scene["front"]["window_id"]
        middle, best = body["x"] + body["w"] / 2, None
        for w in scene["windows"]:
            if w["window_id"] == front or self._leaves(w["window_id"], "behind"):
                continue
            side = side_contact(body, w)
            if side is None or side["sign"] * heading >= 0:
                continue
            edge = w["frame"]["x"] + (w["frame"]["w"] if side["sign"] > 0 else 0)
            if (middle - heading - edge) * side["sign"] >= 0 and (best is None or side["distance"] < best[0]):
                best = (side["distance"], w)
        return best and best[1]

    def _turn_back(self, scene, ctx, anchor, recheck):
        if anchor is None or not self._behind or self._giving is not None or ctx["stay"] or ctx["bust"]:
            return
        if ctx["walking"]:
            recheck.append(WALK_RECHECK)
            return
        body = scene["body"]
        overlap = _intersection(anchor["frame"], body)
        if overlap is not None and overlap["w"] * overlap["h"] > DEEP * body["w"] * body["h"]:
            self._giving, self._giving_why = _key(anchor), "deep_give_way"
            self._leave_alone(anchor["window_id"], "behind", "climb")

    def _full(self, scene, ctx, now, mask, reply, recheck):
        body = scene["body"]
        area = body["w"] * body["h"]
        overlaps = [r for r in (_intersection(w["frame"], body) for w in mask) if r is not None]
        visible = 1 - union_area(overlaps) / area
        if visible >= FULL_CLEAR:
            self._full_since = None
        elif visible < FULL_VISIBLE and self._full_since is None:
            self._full_since = now
        if self._full_since is not None and (scene["window_drag"] or ctx["walking"]):
            self._full_since = now
        if self._full_since is None:
            return False
        elapsed = now - self._full_since
        reply["mask"] = [w["window_id"] for w in mask]
        if elapsed < FULL_DWELL:
            reply["why"] = "full_cover_wait"
            giving = next((w for w in mask if _key(w) == self._giving), None)
            if giving is not None:
                reply["covered"] = _covered(giving)
            recheck.append(FULL_RECHECK)
            return True
        if not ctx["stay"] and not ctx["bust"]:
            target = max(mask, key=lambda w: (r := _intersection(w["frame"], body)) and r["w"] * r["h"] or 0)
            frame, middle = target["frame"], body["x"] + body["w"] / 2
            walk = min(middle - frame["x"], frame["x"] + frame["w"] - middle) + GAP + body["w"] / 2
            if walk <= FAR_WALK * body["w"]:
                self._giving, self._giving_why = _key(target), "full_cover_give_way"
                self._leave_alone(target["window_id"], "climb")
                reply["covered"] = _covered(target)
                answer = self._answer if self._sent == _key(target) else None
                if (answer is None or answer["phase"] in ("standing", "waiting")) and elapsed < FULL_LIMIT:
                    reply["why"] = "full_cover_give_way"
                    recheck.append(min(FULL_RECHECK, FULL_LIMIT - elapsed))
                    return True
                if answer is not None and answer["phase"] == "started":
                    reply["why"] = "full_cover_give_way"
                    recheck.append(FULL_RECHECK)
                    return True
        elif ctx["lean"]:
            contact = next(((w, s) for w in mask for s in [side_contact(body, w)] if s is not None), None)
            if elapsed < FULL_LIMIT and contact is not None:
                reply["pose"]["peek"] = _lean(contact[1], body)
                reply["pose"]["rim"] = _rim(scene, *contact, body)
                reply["why"] = "full_cover_peek"
                recheck.append(min(FULL_RECHECK, FULL_LIMIT - elapsed))
                return True
        self._anchor = None
        if reply["covered"] is None:
            self._giving = None
        for w in mask:
            self._leave_alone(w["window_id"], "behind")
        self._full_since = self._contact = None
        reply["mask"], reply["pose"]["peek"], reply["why"] = [], 0, "full_cover_front"
        return True

    def _left(self, window, ctx, now):
        """Seconds left to start this give-way, all of them while she walks, at most 0 once that is over."""
        if self._sent != _key(window):
            return GIVE_WAY_WAIT
        if ctx["walking"]:  # it starts once her walk ended
            self._sent_at = now
        answer = self._answer
        if answer is not None and answer["phase"] != "waiting":
            return GIVE_WAY_WAIT if answer["phase"] in ("standing", "started") else 0.0
        return GIVE_WAY_WAIT - (now - (self._sent_at if answer is None else answer["at"]))

    def _keep_giving(self, scene, ctx, now, reply, recheck):
        if self._giving is None:
            return
        window = next((w for w in scene["windows"] if _key(w) == self._giving), None)
        body = scene["body"]
        overlap = window and _intersection(window["frame"], body)
        if ctx["stay"] or ctx["bust"] or not overlap or overlap["w"] * overlap["h"] < PARTIAL_LEAVE * body["w"] * body["h"]:
            self._giving = None
            return
        left = self._left(window, ctx, now)
        if left <= 0:
            self._giving = self._anchor = self._contact = None
            self._leave_alone(window["window_id"], "behind")
            reply["mask"], reply["why"] = [], "full_cover_front"
            return
        reply["covered"] = _covered(window)
        reply["why"] = self._giving_why if window["window_id"] in reply["mask"] else "full_cover_front"
        recheck.append(left)

    def _partial_rule(self, scene, ctx, now, reply, recheck):
        front = scene["front"]
        fraction = front["fraction"] if front is not None else 0.0
        enter, leave = (SEATED_ENTER, SEATED_LEAVE) if ctx["seated"] else (PARTIAL_ENTER, PARTIAL_LEAVE)
        if fraction < leave if self._partial else fraction >= enter:
            self._partial_since = now if self._partial_since is None else self._partial_since
            if now - self._partial_since >= PARTIAL_DWELL:
                self._partial, self._partial_since = not self._partial, None
            else:
                recheck.append(PARTIAL_DWELL - (now - self._partial_since))
        else:
            self._partial_since = None
        if not self._partial or ctx["stay"] or fraction < leave:
            self._partial_sent = None
            return
        key = _key(front)
        window = next((w for w in scene["windows"] if _key(w) == key), None)
        if window is None or ctx["typing"] and self._partial_sent != key or reply["covered"] is not None:
            return
        if ctx["walking"] and self._partial_sent != key:
            recheck.append(WALK_RECHECK)
            return
        wid = window["window_id"]
        if self._partial_sent == key and self._left(window, ctx, now) <= 0:
            if self._sent_state == self._state(wid):
                self._leave_alone(wid, "give_way")
            else:
                self._sent = None
        if self._leaves(wid, "give_way"):
            self._partial_sent = None
            return
        self._partial_sent = key
        reply["covered"], reply["why"] = _covered(window), "partial_give_way"
        recheck.append(self._left(window, ctx, now))

    def _peek(self, scene, ctx, now, anchor, reply, recheck):
        body = scene["body"]
        if reply["why"] == "rest":
            reply["why"] = "behind" if self._behind else "front"
        near = [(w, s) for w in scene["windows"] if w["order"] <= anchor["order"]
                for s in [side_contact(body, w)] if s is not None]
        brace = self._brace
        if not near:
            self._brace = None
        elif brace is not None and now < brace["until"] and any(_key(w) == brace["key"] for w, _ in near):
            w, side = next((w, s) for w, s in near if _key(w) == brace["key"])
            reply["pose"].update(push=-brace["sign"], rim=_rim(scene, w, side, brace["body"]))
            reply["why"] = "brace"
            recheck.append(brace["until"] - now)
            return
        key, c = _key(anchor), self._contact
        if self._peeked == key or not ctx["lean"] or not self._behind or reply["covered"] is not None \
                or key in (self._giving, self._partial_sent):
            self._contact = None
            return
        if not ctx["free"]:
            self._contact = None
            if c is not None and c["on"]:
                self._peeked = key
            return
        middle, slack = body["x"] + body["w"] / 2, PEEK_SLACK * body["w"] if c is not None else 0
        contact = next(((w, s) for w, s in near if (c is None or c["key"] == (_key(w), s["sign"]))
                        and w["frame"]["x"] - slack <= middle <= w["frame"]["x"] + w["frame"]["w"] + slack), None)
        if contact is None and (c is None or not c["on"] or now - c["seen"] >= PEEK_KEEP or not near):
            self._contact = None
            if c is not None and c["on"]:
                self._peeked = key
            return
        if contact is not None:
            window, side = contact
            if c is None:
                c = self._contact = {"key": (_key(window), side["sign"]), "on": False, "until": now + PEEK_AFTER}
            c.update(seen=now, side=side, rim=_rim(scene, window, side, body))
        else:
            recheck.append(PEEK_KEEP - (now - c["seen"]))
        if now >= c["until"]:
            if c["on"]:
                self._peeked, self._contact = key, None
                return
            c.update(on=True, until=now + self.rng.uniform(*PEEK_HOLD))
        if c["on"]:
            reply["pose"].update(peek=_lean(c["side"], body), rim=c["rim"])
            reply["why"] = "peek"
            recheck.append(PEEK_RECHECK)
        recheck.append(c["until"] - now)
