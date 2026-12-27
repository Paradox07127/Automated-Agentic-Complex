import threading

from play.blackjack import CHARACTER, USER

BEAT = 1.0  # seconds between the beats of one step
HOLD_S, FADE_S = 2.0, 0.2
GAZE_S = {"user": 2.0, "own_hand": 1.5, "room_point": 1.2}
# Metres from her root along her right, up and ahead: the tops of the decks in the room package's cards.json.
DECK = [0.69, 0.97, 1.2]
USER_CARD = [-0.702, 0.97, 2.85]
ASIDE = [0.8, 1.2, 0.6]
# From her corner at Dou Dizhu: the middle of the table, the other player's face.
MIDDLE, PARTNER = [0.11, 0.95, 1.13], [1.24, 1.15, 1.24]
USER_LOOK, OWN_HAND = {"kind": "user"}, {"kind": "own_hand"}
RAISE_HAND = "playcard_raise_hand"
TAKE_CARD = "playcard_deal_self"  # only in the package of a character who has it
ACTIONS = (RAISE_HAND, TAKE_CARD)
BACKS = 64
CARD_EVENTS = ("round_start", "draw", "discard", "bust", "round_end")


def _at(point):
    return {"kind": "room_point", "point": list(point)}


def _busted(game, n, side):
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
    events, later = game["events"][:n + 1], game["events"][n + 1:]
    back = any(e["type"] == "round_end" for e in events)
    seats = []
    for side in (CHARACTER, USER):
        state = game["sides"][side]
        hand, gone = list(state["hand"]), list(state["discards"])
        pile = [{"uid": uid, "enh": enh} for uid, enh in zip(state["deck_uids"], state["deck_backs"])]
        for e in reversed(later):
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
                ident = c["suit"][0] + str(c["rank"])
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
    return {"cards": rows[:BACKS],
            "busted": {"her": _busted(game, n, CHARACTER), "user": _busted(game, n, USER)}}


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
    cards = {"cards": rows, "busted": {"her": False, "user": False}}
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


def beats(event, game, takes=False):
    """(expression, gaze, action) of each beat of event; takes: she takes the card she draws from her deck herself."""
    kind, side = event["type"], event.get("side")
    mine = side == CHARACTER
    if kind == "game_start":
        return [("happy", USER_LOOK, None)]
    if kind == "round_start":
        return [("relaxed", USER_LOOK, None), (None, _at(DECK), None)]
    if kind == "draw":
        if mine:
            return [(None if event["forced"] else "think", OWN_HAND, TAKE_CARD if takes else RAISE_HAND)]
        return [(None if event["forced"] else "puzzled", _at(USER_CARD), None)]
    if kind == "stand":
        return [("confident", USER_LOOK, RAISE_HAND)] if mine else []
    if kind == "bust":
        return [("surprised", None, None), ("sad", OWN_HAND, None)] if mine else [("laugh", USER_LOOK, None)]
    if kind == "discard":
        return [(None, None, None)]
    if kind == "twenty_one":
        return [("confident", USER_LOOK, None)]
    if kind == "round_end":
        if event["winner"] == CHARACTER:
            return [("happy", USER_LOOK, None)]
        if event["winner"]:
            return [("sad" if game["sides"][CHARACTER]["busted"] else "smug", _at(ASIDE), None)]
        return [("puzzled", None, None)]
    if kind == "game_end":
        return [("happy" if event["winner"] == CHARACTER else "sad" if event["winner"] else "puzzled",
                 USER_LOOK, None)]
    return []


class Director:
    def __init__(self, publish, trace, perform, generation, new_trace, dancing, timer=threading.Timer, take=lambda: None):
        """take(): (seconds until her hand is on the card, seconds in all) of her TAKE_CARD, None without one."""
        self._take = take
        self._publish, self._trace, self._perform = publish, trace, perform
        self._generation, self._new_trace, self._dancing, self._timer = generation, new_trace, dancing, timer
        self._lock = threading.Lock()
        self._step = 0
        self._timers = []
        self._shown = None  # the last cards published

    def step(self, game, body):
        with self._lock:
            for timer in self._timers:
                timer.cancel()
            self._timers = []
            self._step += 1
            step = self._step
        if game and game.get("mode") == "landlord":
            self._later(step, *_landlord_step(game), self._new_trace(), body)
            return
        take = self._take() if game and body() else None
        planned, at = [], 0.0  # [(seconds from now, event, beat, cards)]
        for n, event in enumerate((game or {}).get("events", [])):
            if event.get("side") not in (None, USER, CHARACTER):
                continue  # Extra seats have their own HUD. Their hand never moves the seated character.
            for k, beat in enumerate(beats(event, game, take is not None)):
                cards = table(game, n) if k == 0 and event["type"] in CARD_EVENTS else None
                if beat[2] == TAKE_CARD:
                    planned += [(at, event, beat, None), (at + take[0], event, (None, None, None), cards)]
                    at += take[1]
                else:
                    planned.append((at, event, beat, cards))
                    at += BEAT
        if game and game["phase"] == "play":
            # A beat this step cut short, or a blessing after the last card event, leaves the table behind the game.
            cards = table(game, len(game["events"]))
            if cards != next((c for *_, c in reversed(planned) if c is not None), self._shown):
                planned.append((at, {"type": "table"}, (None, None, None), cards))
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
            self._shown = cards
            self._publish("cards", {**cards, "turn_generation": generation, "trace_id": trace_id})
            places = [row["place"] for row in cards["cards"]]
            self._trace("table.cards", trace_id, attrs={
                "event": label, "her": [row["id"] for row in cards["cards"] if row["place"] == "hand_her"],
                "user": places.count("hand_user"), "deck": places.count("deck_her") + places.count("deck_user"),
                "gone": places.count("gone")})
