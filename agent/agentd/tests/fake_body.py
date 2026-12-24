"""A renderer's clip layers over a Pack's lengths: what the core's clip list makes of agentd's performs, on a clock of its own."""
import math

REST = None  # the id of the renderer's own rest loop


class Layer:
    def __init__(self):
        self.on = self.waits = None


class Body:
    """tell(id, phase, clip) at self.now: motion_state's phases, and "over" once a play is done."""

    def __init__(self, pack, tell, now=0.0):
        self.pack, self.tell, self.now, self.rests = pack, tell, now, [pack.normal]
        self.base, self.overlay = Layer(), Layer()
        self.shown, self.over_her = [], []  # [clock time, clip] of each clip the base layer began, and the overlay
        self._begin(self.base, self._rest())

    def _rest(self):
        return {"id": REST, "steps": self.rests, "hold": None, "timed": {}, "loop": True, "at": 0, "released": None}

    def hold(self, *rests):
        """Her body rests in the clips rests instead: a seat's enter and loop, or its exit and her base loop."""
        self.rests = rests
        self._begin(self.base, self._rest())
        self.rests = rests[-1:]

    def clip(self, layer=None):
        on = (layer or self.base).on
        return on and on["steps"][on["at"]]

    def play(self, id, steps, layer="base", hold=None, timed=None, start="now", loop=False):
        on = getattr(self, layer)
        new = {"id": id, "steps": steps, "hold": hold, "timed": timed or {}, "loop": loop, "at": 0, "released": None}
        if start in ("after_exit", "cycle_end") and on.on is not None:
            on.waits = new
        else:
            on.waits = None
            self._begin(on, new)

    def renew(self, id, new):
        for on in (self.base, self.overlay):
            for play in (on.on, on.waits):
                if play is not None and play["id"] == id:
                    play["id"] = new

    def release(self, id, now=False):
        on = self.base.on
        if on is not None and on["id"] == id:
            on["released"] = True
            if now and self.clip() == on["hold"]:
                self._leave(self.base)

    def stop(self, id):
        for on in (self.base, self.overlay):
            if on.waits is not None and on.waits["id"] == id:
                on.waits = None
            elif on.on is not None and on.on["id"] == id:
                on.on = None
                if on is self.base:
                    self._begin(on, on.waits or self._rest())
                on.waits = None

    def run(self, until):
        while True:
            at, on = min(((self._next(on)[0], on) for on in (self.base, self.overlay)), key=lambda x: x[0])
            if at > until + 1e-9:
                self.now = until
                return
            self.now = max(self.now, at)
            self._pass(on)

    def next_at(self):
        return min(self._next(on)[0] for on in (self.base, self.overlay))

    def _next(self, on):
        """(when the clip on the layer goes round or is left, whether it is left then)"""
        play = on.on
        if play is None:
            return math.inf, False
        clip, p = self.clip(on), self.pack
        length, last = p.lengths[clip], play["at"] == len(play["steps"]) - 1
        if p.loop(clip) and (play["loop"] or clip == play["hold"] or clip in play["timed"]):
            rounds = math.ceil((play["timed"].get(clip, 0) - 1e-4) / length)
            left = play["released"] if clip == play["hold"] else on.waits is not None if play["loop"] \
                else play["cycles"] + 1 >= rounds
            return play["since"] + (play["cycles"] + 1) * length, bool(left)
        return play["since"] + (length if last else p.goes_on_at(clip)), True

    def _pass(self, on):
        play, left = on.on, self._next(on)[1]
        clip = self.clip(on)
        if self.pack.loop(clip):
            play["cycles"] += 1
            if play["id"] is not REST:
                self.tell(play["id"], "cycle_end", clip)
        if left and on.on is play:
            self._leave(on)

    def _leave(self, on):
        play = on.on
        if play["id"] is not REST:
            self.tell(play["id"], "ended", self.clip(on))
        if play["at"] < len(play["steps"]) - 1:
            play["at"] += 1
            self._start(on)
            return
        on.on = None
        waits, on.waits = on.waits, None
        if waits is not None or on is self.base:
            self._begin(on, waits or self._rest())
        if play["id"] is not REST and waits is None:
            self.tell(play["id"], "over", None)

    def _begin(self, on, play):
        on.on = play
        self._start(on)

    def _start(self, on):
        on.on.update(since=self.now, cycles=0)
        (self.shown if on is self.base else self.over_her).append([self.now, self.clip(on)])
        if on.on["id"] is not REST:
            self.tell(on.on["id"], "started", self.clip(on))


class Show:
    """A chooser and the body it moves, without Spatial between them: each play goes out at once."""

    def __init__(self, chooser, refuse=lambda play: False):
        self.chooser, self.refuse = chooser, refuse
        self.gate, self.attending, self.plays, self.told_of = None, False, [], 0
        self.body = Body(chooser.pack, self.told)

    @property
    def now(self):
        return self.body.now

    def told(self, play, phase, clip):
        c = self.chooser
        if phase == "started":
            c.started(play, clip, self.now)
            rest = play.steps[play.steps.index(clip) + 1:]
            if play.one_by_one and rest and clip != play.hold:
                self.body.play(play, [rest[0]], play.layer, start="after_exit", loop=self.body.pack.loop(rest[0]))
        elif phase == "cycle_end":
            c.went_round(play, self.now)
        elif phase == "over":
            c.over(play, self.now)

    def send(self, **item):
        self.chooser.send(item, self.now)
        self.choose()

    def sit(self, act=None):
        use = self.body.pack.seat_use
        self.body.hold(use["enter"], use["loop"])
        self.send(kind="sit", act=act)

    def stand(self):
        self.body.hold(self.body.pack.normal)
        self.send(kind="stand")

    def put(self, play):
        if self.refuse(play):
            return
        self.plays.append(play)
        self.chooser.sent(play)
        if play.one_by_one:
            loop = play.layer == "base" and self.body.pack.loop(play.steps[0])
            self.body.play(play, play.steps[:1], play.layer, start=play.start, loop=loop)
        else:
            self.body.play(play, play.steps, hold=play.hold, timed=play.timed, start=play.start)
        self.choose()  # Spatial asks again as each play starts

    def choose(self):
        c = self.chooser
        overlay = c.choose_overlay(self.now, self.gate)
        if overlay is not None:
            self.put(overlay)
        play = c.choose(self.now, self.gate, self.attending)
        if play is None:
            return
        if play is not c.play:
            self.put(play)
            return
        play.released = True
        if not play.seated:
            e = c.pack.entries.get(play.hold)
            self.body.release(play, e is not None and e.exits_at_once)
        else:
            self.body.stop(play)
            c.over(play, self.now)

    def run(self, seconds):
        """The clips her body began since the last run and over seconds."""
        end, first = self.now + seconds, self.told_of
        self.choose()
        while self.now < end - 1e-9:
            due = self.chooser.due(self.now)
            at = min(end, self.body.next_at(), math.inf if due is None else due)
            self.body.run(at)
            self.choose()
        self.told_of = len(self.body.shown)
        return [clip for _, clip in self.body.shown[first:]]
