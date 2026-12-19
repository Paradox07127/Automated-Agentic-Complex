"""The card table's director: each step of the game of twenty-one to her face, her gaze and her body.

A step's events play one after another, BEAT apart; each beat is an `expression` tag, a `gaze` target and an action row
of her package, any of them absent. Nobody deals: each side draws from its own deck, and she raises a hand at each of her
draws and stands. The first beat of a round's start, a draw, a discard, a bust and a round's end also sends the whole
table as a `cards` event (a discard's beat sends nothing else), whose deal is always null: the renderer flies a drawn card
from the top of its seat's own deck to that seat's hand itself, and a round's end puts each hand back on its own deck. Every card row tells its enhancement, back cards too;
`busted` tells each seat that has busted, from its bust to the round's end. A newer step drops the beats an older one has
still to play. Every C1 command sent is traced as face.expression, gaze.target or table.cards."""
import threading

from play.blackjack import CHARACTER, USER

BEAT = 1.0  # seconds between the beats of one step
HOLD_S, FADE_S = 2.0, 0.2  # an expression's hold and fades
GAZE_S = {"user": 2.0, "own_hand": 1.5, "room_point": 1.2}  # how long each kind of look lasts
# Points of the table in her frame, metres from her root along her right, up and ahead. Seated, her root is at room
# (0, 0, 1.97) facing -z, so her right is room -x; the points are the tops of the decks (the room package's cards.json
# regions deck_her at room (-0.69, 0.77), deck_user at (0.702, -0.88), each 10 cards high on the felt).
DECK = [0.69, 0.97, 1.2]
USER_CARD = [-0.702, 0.97, 2.85]  # the user's deck, which the user's drawn card leaves
ASIDE = [0.8, 1.2, 0.6]
USER_LOOK, OWN_HAND = {"kind": "user"}, {"kind": "own_hand"}
RAISE_HAND = "playcard_raise_hand"  # her package's action row of the seated raise of a hand
ACTIONS = (RAISE_HAND,)  # every action row the table plays, the only body clips while she sits at it
BACKS = 64  # back cards u0..u63, numbered in the order of the cards' uids; the place tells the owner
CARD_EVENTS = ("round_start", "draw", "discard", "bust", "round_end")  # the events whose first beat sends the table


def _at(point):
    return {"kind": "room_point", "point": list(point)}


def _card_id(card):
    return card["suit"][0] + str(card["rank"])


def _busted(game, n, side):
    """Whether `side` has busted once events[n] of the step `game` has played: from its bust to the round's end."""
    events = game["events"]
    busted = game["sides"][side]["busted"] and not any(
        e["type"] == "round_start" or e["type"] == "bust" and e.get("side") == side for e in events)
    for e in events[:n + 1]:
        if e["type"] == "bust" and e.get("side") == side:
            busted = True
        elif e["type"] in ("round_start", "round_end"):
            busted = False
    return busted


def table(game, n):
    """The `cards` event's {"cards", "deal", "busted"} once events[n] of the step `game` (its snapshot) has played. Each
    seat's deck holds the back cards of the cards it has not drawn, order 0 its bottom, each with its enhancement; her hand
    is her drawn cards face up, the user's hand the back cards drawn off the top of the user's deck; a card discarded this
    round is gone, with its enhancement. Back cards number by the order of the uids of the cards on the table, so a card
    keeps its id through a round, a card gained later taking the next. Once the round has ended each hand and discard lies
    face down on top of its own deck again. A face her hand already shows once, and any card past u63, stays off the
    table. busted: per seat (her, user), _busted."""
    events, later = game["events"][:n + 1], game["events"][n + 1:]
    back = any(e["type"] == "round_end" for e in events)
    seats = []
    for side in (CHARACTER, USER):
        state = game["sides"][side]
        hand, gone = list(state["hand"]), list(state["discards"])
        pile = [{"uid": uid, "enh": enh} for uid, enh in zip(state["deck_uids"], state["deck_backs"])]
        for e in reversed(later):  # the hand, the pile and the discards as they were at events[n]
            if e.get("side") != side:
                continue
            if e["type"] == "draw" and hand:
                hand.pop()
                pile.append(e["card"])
            elif e["type"] == "discard":
                hand.insert(e["at"], e["card"])
                gone = [c for c in gone if c["uid"] != e["card"]["uid"]]
            elif e["type"] == "relic":
                gained = {fx["value"]["uid"] for fx in e["effects"] if fx["type"] == "gain"}
                pile = [c for c in pile if c["uid"] not in gained]
        seats.append((side, hand, pile, gone))
    uids = sorted(c["uid"] for _, hand, pile, gone in seats for c in hand + pile + gone)
    ids = {uid: f"u{k}" for k, uid in enumerate(uids)}
    rows = []
    places = (("deck_her", "hand_her"), ("deck_user", "hand_user"))
    for (side, hand, pile, gone), (deck_place, hand_place) in zip(seats, places):
        deck = [(ids[c["uid"]], c["enh"]) for c in pile]
        gone_ids = [(ids[c["uid"]], c["enh"]) for c in gone]
        if side == CHARACTER:
            faces, held = [], []
            for c in hand:
                ident = _card_id(c)
                (held if ident in {f for f, _ in faces} else faces).append((ident, c))
            gone_ids += [(ids[c["uid"]], c["enh"]) for _, c in held]
            shown = [(ident, c["enh"]) for ident, c in faces]
        else:
            shown = [(ids[c["uid"]], c["enh"]) for c in hand]
        if back:
            deck += (shown if side == CHARACTER else shown[::-1]) + gone_ids
        else:
            rows += [{"id": ident, "face": "up" if side == CHARACTER else "down", "place": hand_place, "order": k,
                      "enh": enh} for k, (ident, enh) in enumerate(shown)]
            rows += [{"id": ident, "face": "down", "place": "gone", "order": k, "enh": enh}
                     for k, (ident, enh) in enumerate(gone_ids)]
        rows += [{"id": ident, "face": "down", "place": deck_place, "order": k, "enh": enh}
                 for k, (ident, enh) in enumerate(deck)]
    rows = [row for row in rows if not row["id"].startswith("u") or int(row["id"][1:]) < BACKS]
    return {"cards": rows[:BACKS], "deal": None, "busted": {"her": _busted(game, n, CHARACTER), "user": _busted(game, n, USER)}}


def beats(event, game):
    """[(expression tag, gaze target, action id)], one per beat, for one event of the step `game` (its snapshot)."""
    kind, side = event["type"], event.get("side")
    mine = side == CHARACTER
    if kind == "game_start":
        return [("happy", USER_LOOK, None)]
    if kind == "round_start":
        return [("relaxed", USER_LOOK, None), (None, _at(DECK), None)]
    if kind == "draw":
        if mine:
            return [(None if event["forced"] else "think", OWN_HAND, RAISE_HAND)]
        return [(None if event["forced"] else "puzzled", _at(USER_CARD), None)]
    if kind == "stand":
        return [("confident", USER_LOOK, RAISE_HAND)] if mine else []
    if kind == "bust":
        return [("surprised", None, None), ("sad", OWN_HAND, None)] if mine else [("laugh", USER_LOOK, None)]
    if kind == "discard":
        return [(None, None, None)]  # the table alone
    if kind == "twenty_one":
        return [("confident", USER_LOOK, None)]
    if kind == "round_end":
        if event["winner"] == CHARACTER:
            return [("happy", USER_LOOK, None)]
        if event["winner"] == USER:
            # her own bust saddens her; a hand beaten on points she shrugs off
            return [("sad" if game["sides"][CHARACTER]["busted"] else "smug", _at(ASIDE), None)]
        return [("puzzled", None, None)]
    if kind == "game_end":
        return [("happy" if event["winner"] == CHARACTER else "sad" if event["winner"] == USER else "puzzled",
                 USER_LOOK, None)]
    return []


class Director:
    """publish(event, data): the /events publish; trace(kind, trace_id, attrs=...): the trace sink; perform(action_id,
    trace_id): her package's action row, when it has that row; generation(): the turn generation; new_trace() -> a
    trace id; dancing(): the user's play plays a dance, and a beat sends her no face or gaze; timer(seconds, fn, args):
    threading.Timer's signature, for later beats."""

    def __init__(self, publish, trace, perform, generation, new_trace, dancing, timer=threading.Timer):
        self._publish, self._trace, self._perform = publish, trace, perform
        self._generation, self._new_trace, self._dancing, self._timer = generation, new_trace, dancing, timer
        self._lock = threading.Lock()
        self._step = 0
        self._timers = []

    def step(self, game, body):
        """The beats of the step `game` (a snapshot; None plays nothing) from now on; body() says, at each beat, whether
        her body may take the table's actions."""
        with self._lock:
            for timer in self._timers:
                timer.cancel()
            self._timers = []
            self._step += 1
            step = self._step
        planned = [(event, beat, table(game, n) if k == 0 and event["type"] in CARD_EVENTS else None)
                   for n, event in enumerate((game or {}).get("events", [])) for k, beat in enumerate(beats(event, game))]
        trace_id = self._new_trace()
        for n, (event, beat, cards) in enumerate(planned):
            if n == 0:
                self._later(step, event, beat, cards, trace_id, body)
                continue
            timer = self._timer(n * BEAT, self._later, args=(step, event, beat, cards, trace_id, body))
            timer.daemon = True
            with self._lock:
                if step != self._step:
                    return
                self._timers.append(timer)
            timer.start()

    def _later(self, step, event, beat, cards, trace_id, body):
        with self._lock:  # held while it publishes, so a newer step's beats come after it
            if step == self._step:
                self._play(event, beat, cards, trace_id, body)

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
            seconds = GAZE_S[gaze["kind"]]
            self._publish("gaze", {"target": gaze, "duration_s": seconds, "turn_generation": generation, "trace_id": trace_id})
            self._trace("gaze.target", trace_id, attrs={"kind": gaze["kind"], "point": gaze.get("point"), "duration_s": seconds,
                                                         "event": label})
        if action is not None and body():
            self._perform(action, trace_id)
        if cards is not None:
            self._publish("cards", {**cards, "turn_generation": generation, "trace_id": trace_id})
            places = [row["place"] for row in cards["cards"]]
            self._trace("table.cards", trace_id, attrs={
                "event": label, "deal": cards["deal"], "her": [row["id"] for row in cards["cards"] if row["place"] == "hand_her"],
                "user": places.count("hand_user"), "deck": places.count("deck_her") + places.count("deck_user"),
                "gone": places.count("gone")})
