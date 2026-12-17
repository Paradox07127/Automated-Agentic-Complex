"""The card table's director: each step of the game of twenty-one to her face, her gaze and her body.

A step's events play one after another, BEAT apart; each beat is an `expression` tag, a `gaze` target and an action row
of her package, any of them absent. The first beat of a round's start, a deal and a round's end also sends the whole
table as a `cards` event. A newer step drops the beats an older one has still to play. Every C1 command sent is traced
as face.expression, gaze.target or table.cards."""
import threading

from play.blackjack import CHARACTER, SUITS, USER

BEAT = 1.0  # seconds between the beats of one step
HOLD_S, FADE_S = 2.0, 0.2  # an expression's hold and fades
GAZE_S = {"user": 2.0, "own_hand": 1.5, "room_point": 1.2}  # how long each kind of look lasts
# Points of the table in her frame, metres from her root along her right, up and ahead.
DECK = [0.3, 0.76, 0.35]
CARD = {USER: [0.0, 0.76, 0.55], CHARACTER: [-0.15, 0.76, 0.3]}  # where the card dealt to each side lands
ASIDE = [0.8, 1.2, 0.6]
USER_LOOK, OWN_HAND = {"kind": "user"}, {"kind": "own_hand"}
RAISE_HAND = "playcard_raise_hand"  # her package's action row of the seated raise of a hand
DEAL = {USER: "playcard_deal_out", CHARACTER: "playcard_deal_self"}  # her package's rows of a deal to each side
ACTIONS = (RAISE_HAND, *DEAL.values())  # every action row the table plays, the only body clips while she sits at it
PLACE = {USER: "user", CHARACTER: "her"}  # a `cards` place of each side's hand
FLIGHTS = 4  # flight cards u0..u3 carry the user's cards off the table, reused in turn
CARD_EVENTS = ("round_start", "deal", "round_end")  # the events whose first beat sends the table


def _at(point):
    return {"kind": "room_point", "point": list(point)}


def _card_id(card):
    return card["suit"][0] + str(card["rank"])


def table(game, n):
    """The `cards` event's {"cards", "deal"} once events[n] of the step `game` (its snapshot) has played. Her deck's 52
    cards and the flight cards each have one row; order is a card's index in the hand it went to (or left, when gone),
    and in the deck its index there: her undealt cards in suit and rank order, then the idle flight cards."""
    events, later = game["events"][:n + 1], game["events"][n + 1:]
    hands = {}
    for side in (CHARACTER, USER):
        hand = game["sides"][side]["hand"]
        hands[side] = hand[:len(hand) - sum(e["type"] == "deal" and e["side"] == side for e in later)]
    gone = any(e["type"] == "round_end" for e in events)
    rows = [{"id": _card_id(card), "face": "up" if card["face_up"] else "down", "place": "gone" if gone else "her",
             "order": k} for k, card in enumerate(hands[CHARACTER])]
    held = {row["id"] for row in rows}
    deck = [ident for suit in SUITS for rank in range(1, 14) if (ident := suit[0] + str(rank)) not in held]
    users = len(hands[USER])
    flown = {k % FLIGHTS: k for k in range(users)}  # flight -> the user's latest card it carried
    deck += [f"u{j}" for j in range(FLIGHTS) if j not in flown]
    rows += [{"id": ident, "face": "down", "place": "deck", "order": k} for k, ident in enumerate(deck)]
    rows += [{"id": f"u{j}", "face": "down", "place": "gone" if gone else "user", "order": k} for j, k in sorted(flown.items())]
    deal = None
    if events[-1]["type"] == "deal":
        side = events[-1]["side"]
        deal = {"id": _card_id(events[-1]["card"]) if side == CHARACTER else f"u{(users - 1) % FLIGHTS}",
                "action": DEAL[side], "to": PLACE[side]}
    return {"cards": rows, "deal": deal}


def beats(event, game):
    """[(expression tag, gaze target, action id)], one per beat, for one event of the step `game` (its snapshot)."""
    kind, side = event["type"], event.get("side")
    mine = side == CHARACTER
    if kind == "game_start":
        return [("happy", USER_LOOK, None)]
    if kind == "round_start":
        return [("relaxed", USER_LOOK, None), (None, _at(DECK), None)]
    if kind == "deal":
        return [(None, _at(CARD[side]), DEAL[side])]
    if kind == "hit":
        return [("think", OWN_HAND, RAISE_HAND)] if mine else [("puzzled", USER_LOOK, None)]
    if kind == "bust":
        return [("surprised", None, None), ("sad", OWN_HAND, None)] if mine else [("laugh", USER_LOOK, None)]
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
        return [("happy" if event["winner"] == CHARACTER else "sad", USER_LOOK, None)]
    return []


class Director:
    """publish(event, data): the /events publish; trace(kind, trace_id, attrs=...): the trace sink; perform(action_id,
    trace_id): her package's action row, when it has that row; generation(): the turn generation; new_trace() -> a
    trace id; timer(seconds, fn, args): threading.Timer's signature, for later beats."""

    def __init__(self, publish, trace, perform, generation, new_trace, timer=threading.Timer):
        self._publish, self._trace, self._perform = publish, trace, perform
        self._generation, self._new_trace, self._timer = generation, new_trace, timer
        self._lock = threading.Lock()
        self._step = 0
        self._timers = []

    def step(self, game, body):
        """The beats of the step `game` (a snapshot; None plays nothing) from now on; body() says, at each beat, whether
        her body may take the table's actions."""
        planned = [(event, beat, table(game, n) if k == 0 and event["type"] in CARD_EVENTS else None)
                   for n, event in enumerate((game or {}).get("events", [])) for k, beat in enumerate(beats(event, game))]
        with self._lock:
            for timer in self._timers:
                timer.cancel()
            self._timers = []
            self._step += 1
            step = self._step
        trace_id = self._new_trace()
        for n, (event, beat, cards) in enumerate(planned):
            if n == 0:
                self._play(event, beat, cards, trace_id, body)
                continue
            timer = self._timer(n * BEAT, self._later, args=(step, event, beat, cards, trace_id, body))
            timer.daemon = True
            with self._lock:
                if step != self._step:
                    return
                self._timers.append(timer)
            timer.start()

    def _later(self, step, event, beat, cards, trace_id, body):
        with self._lock:
            if step != self._step:
                return
        self._play(event, beat, cards, trace_id, body)

    def _play(self, event, beat, cards, trace_id, body):
        tag, gaze, action = beat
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
                "event": label, "deal": cards["deal"], "her": [row["id"] for row in cards["cards"] if row["place"] == "her"],
                "user": places.count("user"), "deck": places.count("deck"), "gone": places.count("gone")})
