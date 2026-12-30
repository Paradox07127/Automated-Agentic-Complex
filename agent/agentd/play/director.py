from itertools import chain, count
import threading
import time
from collections import Counter

from play.blackjack import CHARACTER, SUITS, USER

BEAT = 1.0  # seconds between the beats of one step
CUT_S, JOIN_S = 0.3, 0.8  # a new round's decks are cut and put together again: its shuffle
DEAL_S = 1.3  # its first cards leave them this long after it began
INTRO_S = 5.0  # the opening draws the first seat this long before it deals, the game's spin taking 4.95 s
GATHER_S = 1.0  # the opening's open decks start back this long before it ends
HOLD_S, FADE_S = 2.0, 0.2
GAZE_S = {"user": 2.0, "own_hand": 1.5, "room_point": 1.2}
# Metres from her root along her right, up and ahead: the tops of the decks in the room package's cards.json.
DECK = [0.27, 0.97, 0.76]
USER_CARD = [-0.702, 0.97, 2.85]
ASIDE = [0.8, 1.2, 0.6]
# From her corner at Dou Dizhu: the middle of the table, the other player's face.
MIDDLE, PARTNER = [0.11, 0.95, 1.13], [1.24, 1.15, 1.24]
USER_LOOK, OWN_HAND = {"kind": "user"}, {"kind": "own_hand"}
RAISE_HAND = "playcard_raise_hand"
ACTIONS = (RAISE_HAND,)
ROWS = 64  # the cards one message holds, and the back cards there are
# Each side's deck and hand on the table. The opponents' cards lie face up; the user's are with the user.
PLACES = {CHARACTER: ("deck_her", "hand_her"), "guest1": ("deck_left", "hand_left"),
          "guest2": ("deck_right", "hand_right"), USER: ("deck_user", "hand_user")}
# The table's light strips by the seat they are beside.
LIGHTS = (("her", CHARACTER), ("user", USER), ("left", "guest1"), ("right", "guest2"))
NORMAL = {name: "normal" for name, _ in LIGHTS}


def _at(point):
    return {"kind": "room_point", "point": list(point)}


def _light(game, side):
    """A seat's strip: pink once it has busted, blue once it stands, yellow as it draws."""
    state = game["sides"].get(side)
    if state is None:
        return "normal"
    if state["busted"]:
        return "bust"
    if state["stood"]:
        return "stand"
    return "draw" if any(e["type"] == "draw" and e["side"] == side and not e["forced"] for e in game["events"]) else "normal"


def table(game, dealt=True):
    """The cards on the table as game has them; dealt False: with every hand still on its deck."""
    sides = [(*places, game["sides"][side]) for side, places in PLACES.items() if side in game["sides"]]
    # A back card shows its own number when it lies open, so the first card of each face takes that one.
    number = lambda c: SUITS.index(c["suit"]) * 13 + c["rank"] - 1  # noqa: E731
    owned = sorted((c for *_, side in sides for c in side["deck"]), key=lambda c: c["uid"])
    first = {number(c): c["uid"] for c in reversed(owned)}
    copies = Counter(map(number, owned))
    backs = {uid: k for k, uid in first.items()}
    free = chain((k for k in (*range(52, ROWS), *range(52)) if k not in first), count(ROWS))
    backs.update((c["uid"], next(free)) for c in owned if c["uid"] not in backs)
    rows, piles, gone, mine, faces = [], [], [], [], set()
    for deck, place, side in sides:
        pile = list(zip(side["deck_uids"], side["deck_backs"]))
        for k, c in enumerate(side["hand"]):
            if not dealt:
                pile.append((c["uid"], c["enh"]))
            elif place == "hand_user":
                mine.append((c["uid"], c["enh"], place, k))
            else:
                ident, face = c["suit"][0] + str(c["rank"]), number(c)
                if ident in faces or first[face] == c["uid"] and copies[face] > 1:
                    ident = f"u{face}"
                    if ident not in faces:
                        backs[first[face]], backs[c["uid"]], first[face] = backs[c["uid"]], face, c["uid"]
                if ident not in faces:
                    faces.add(ident)
                    rows.append({"id": ident, "face": "up", "place": place, "order": k, "enh": c["enh"]})
        piles += [(uid, enh, deck, k) for k, (uid, enh) in enumerate(pile)]
        gone += [(c["uid"], c["enh"], "gone", k) for k, c in enumerate(side["discards"])]
    # Of more cards than there are, the hands and the tops of the decks show.
    height = Counter(place for *_, place, _ in piles)
    piles.sort(key=lambda card: height[card[2]] - card[3])
    down = (mine + piles + gone)[:ROWS - len(rows)]
    used = {backs[uid] for uid, *_ in down} | {int(row["id"][1:]) for row in rows if row["id"][0] == "u"}
    spare = (k for k in range(ROWS) if k not in used)
    rows += [{"id": f"u{backs[uid] if backs[uid] < ROWS else next(spare)}", "face": "down", "place": place, "order": k, "enh": enh}
             for uid, enh, place, k in down]
    return {"cards": rows,
            "lights": {name: _light(game, side) for name, side in LIGHTS} if dealt else NORMAL.copy()}


def opening(game):
    """Every seat's whole deck dealt out open, then the same cards back on the decks."""
    open_decks = {name: {**side, "hand": side["deck"], "deck_uids": [], "deck_backs": [], "discards": [], "busted": False, "stood": False}
                  for name, side in game["sides"].items()}
    shown = table({**game, "sides": open_decks})
    return shown, {**shown, "cards": [{**row, "face": "down", "place": row["place"].replace("hand_", "deck_")}
                                      for row in shown["cards"]]}


def cut(piles):
    """The upper half of every deck beside it, face down."""
    counts = Counter(row["place"] for row in piles["cards"])
    rows = []
    for row in piles["cards"]:
        half = counts[row["place"]] // 2
        if row["place"].startswith("deck_") and row["order"] >= half:
            row = {**row, "place": row["place"].replace("deck_", "cut_"), "order": row["order"] - half}
        rows.append(row)
    return {**piles, "cards": rows}


def guest_actions(game):
    """One seated gesture per acting guest in this step, in the roster's order."""
    guests = game.get("guests")
    if not guests:
        return []
    if game.get("mode") == "landlord":
        last = game["history"][-1] if game["history"] else None
        return [RAISE_HAND] if guests[0] and last and last["seat"] == 2 and last["action"] in ("call", "play") else []
    acting = {e.get("side") for e in game["events"] if e["type"] in ("draw", "stand")}
    return [RAISE_HAND if guest and f"guest{i}" in acting else None for i, guest in enumerate(guests, 1)]


def _landlord_step(game):
    # Both players hold up their hands, backs to the table. Only a public play lies in the face-up row,
    # never the character's private hand. The HUD holds the whole play for longer runs and jokers.
    rows = [{"id": f"u{base + i}", "face": "down", "place": place, "order": i, "enh": None}
            for base, place, count in ((0, "held_left", game["counts"][2]), (20, "held_right", game["counts"][1]))
            for i in range(count)]
    target = game["target"]
    if len(target) <= 15 and all(c < 52 for c in target):
        rows.extend({"id": "shcd"[c % 4] + str((c // 4 + 2) % 13 + 1), "face": "up", "place": "hand_her",
                     "order": i, "enh": None} for i, c in enumerate(target))
    cards = {"cards": rows, "lights": NORMAL.copy()}
    last = game["history"][-1] if game["history"] else None
    if game["winner"] is not None:
        won = (game["winner"] == game["landlord"]) == (game["landlord"] == 1)
        beat = ("happy" if won else "sad", USER_LOOK, None)
    elif not last:
        beat = ("relaxed", _at(MIDDLE), None)
    elif last["seat"] == 1 and last["action"] in ("call", "play"):
        beat = ("confident", USER_LOOK, RAISE_HAND)
    elif game["turn"] == 1:
        beat = ("think", OWN_HAND, None)
    else:
        beat = (None, USER_LOOK if game["turn"] == 0 else _at(PARTNER), None)
    return {"type": "landlord_" + (last["action"] if last else "deal")}, beat, cards


def beats(event, game):
    """(expression, gaze) of each beat of event."""
    kind, side = event["type"], event.get("side")
    mine = side == CHARACTER
    if kind == "game_start":
        return [("happy", USER_LOOK)]
    if kind == "round_start":
        return [("relaxed", USER_LOOK), (None, _at(DECK))]
    if kind == "draw":
        if mine:
            return [(None if event["forced"] else "think", OWN_HAND)]
        return [(None if event["forced"] else "puzzled", _at(USER_CARD))]
    if kind == "stand":
        return [("confident", USER_LOOK)] if mine else []
    if kind == "bust":
        return [("surprised", None), ("sad", OWN_HAND)] if mine else [("laugh", USER_LOOK)]
    if kind == "discard":
        return [(None, None)]
    if kind == "twenty_one":
        return [("confident", USER_LOOK)]
    if kind == "round_end":
        if event["winner"] == CHARACTER:
            return [("happy", USER_LOOK)]
        if event["winner"]:
            return [("sad" if game["sides"][CHARACTER]["busted"] else "smug", _at(ASIDE))]
        return [("puzzled", None)]
    if kind == "game_end":
        return [("happy" if event["winner"] == CHARACTER else "sad" if event["winner"] else "puzzled",
                 USER_LOOK)]
    return []


class Director:
    def __init__(self, publish, trace, perform, generation, new_trace, dancing, timer=threading.Timer, clock=time.monotonic):
        self._publish, self._trace, self._perform = publish, trace, perform
        self._generation, self._new_trace, self._dancing, self._timer = generation, new_trace, dancing, timer
        self._lock = threading.Lock()
        self._step = 0
        self._timers = []
        self._clock = clock
        self._waiting = []  # [(when, cards)] of this step, still to be laid

    def step(self, game, body):
        with self._lock:
            for timer in self._timers:
                timer.cancel()
            self._timers = []
            self._step += 1
            step = self._step
            waiting, self._waiting = self._waiting, []
        if game and game.get("mode") == "landlord":
            self._later(step, *_landlord_step(game), self._new_trace(), body)
            return
        if game and game.get("mode") == "lobby":
            self._later(step, {"type": "lobby"}, (None, None, None), {"cards": [], "lights": NORMAL.copy()},
                        self._new_trace(), body)
            return
        events = game["events"] if game else []
        planned, at = [], 0.0  # [(seconds from now, event, beat, cards)]
        laid, quiet = {"type": "table"}, (None, None, None)
        if game and game.get("reveal_left_s") is not None:
            shown, gathered = opening(game)
            planned = [(0.0, laid, quiet, table(game, dealt=False)), (INTRO_S, laid, quiet, shown),
                       (game["reveal_left_s"] - GATHER_S, laid, quiet, gathered)]
        elif game:
            # The numbers on the page change at once, so the cards do too: no later step can cut one short.
            if waiting:  # a hand dealt from a cut deck would jump: the last step's cards are laid first
                now = self._clock()
                planned = [(max(0.0, when - now), laid, quiet, rows) for when, rows in waiting]
                at = planned[-1][0] + CUT_S
            if any(e["type"] == "round_start" for e in events):
                piles = table(game, dealt=False)
                planned += [(at + start, laid, quiet, rows)
                            for start, rows in ((0.0, piles), (CUT_S, cut(piles)), (JOIN_S, piles))]
                at += DEAL_S
            at = max(at, game["decide_s"])
            acts = any(e.get("side") == CHARACTER and e["type"] in ("draw", "stand") for e in events)
            planned.append((at, laid, (None, None, RAISE_HAND if acts else None), table(game)))
        for event in events:
            if event.get("side") not in (None, USER, CHARACTER):
                continue  # Extra seats have their own HUD. Their hand never moves the seated character.
            for tag, gaze in beats(event, game):
                planned.append((at, event, (tag, gaze, None), None))
                at += BEAT
        trace_id = self._new_trace()
        for at, event, beat, cards in planned:
            if at == 0:
                self._later(step, event, beat, cards, trace_id, body)
                continue
            timer = self._timer(at, self._later, args=(step, event, beat, cards, trace_id, body))
            timer.daemon = True
            with self._lock:
                if step != self._step:
                    return
                self._timers.append(timer)
                if cards is not None:
                    self._waiting.append((self._clock() + at, cards))
            timer.start()

    def _later(self, step, event, beat, cards, trace_id, body):
        with self._lock:  # held while it publishes, so a newer step's beats come after it
            if step == self._step:
                self._waiting = [row for row in self._waiting if row[1] is not cards]
                self._play(event, beat, cards, trace_id, body)

    def speaks(self, intent):
        """She begins to say something at the table: to the user, or over her own cards while she thinks about it."""
        with self._lock:
            self._look(OWN_HAND if intent in ("think", "uncertain") else USER_LOOK, "speech", self._generation(), self._new_trace())

    def _look(self, gaze, label, generation, trace_id):
        seconds = GAZE_S[gaze["kind"]]
        self._publish("gaze", {"target": gaze, "duration_s": seconds, "turn_generation": generation, "trace_id": trace_id})
        self._trace("gaze.target", trace_id, attrs={"kind": gaze["kind"], "point": gaze.get("point"), "duration_s": seconds,
                                                     "event": label})

    def _play(self, event, beat, cards, trace_id, body):
        tag, gaze, action = beat
        if self._dancing():
            tag = gaze = None
        label = event["type"] + (":" + event["side"] if "side" in event else "")
        generation = self._generation()
        if tag is not None:
            self._publish("expression", {"tag": tag, "hold_s": HOLD_S, "fade_s": FADE_S, "turn_generation": generation,
                                         "trace_id": trace_id})
            self._trace("face.expression", trace_id, attrs={"tag": tag, "hold_s": HOLD_S, "fade_s": FADE_S, "event": label})
        if gaze is not None:
            self._look(gaze, label, generation, trace_id)
        if action is not None and body():
            self._perform(action, trace_id)
        if cards is not None:
            self._publish("cards", {**cards, "turn_generation": generation, "trace_id": trace_id})
            places = [row["place"] for row in cards["cards"]]
            self._trace("table.cards", trace_id, attrs={
                "event": label, "her": [row["id"] for row in cards["cards"] if row["place"] == "hand_her"],
                "guests": places.count("hand_left") + places.count("hand_right"), "user": places.count("hand_user"),
                "deck": sum(place.startswith("deck_") for place in places),
                "gone": places.count("gone")})
