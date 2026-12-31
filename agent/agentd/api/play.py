import secrets
import threading
from functools import partial

from brain.persona import cue
from character import doing
from play import relics, shop
from play.blackjack import CHARACTER, USER, Game, IllegalAction
from play.landlord import Landlord, Lobby
from play.director import ACTIONS, Director, guest_actions
from play.seat import Seat
from play.seen import SEATS, SIDES
from play.table import NoGame, Table
from traces.trace_store import new_trace_id


def _table(server):
    server.card_table = server.card_table or Table()
    return server.card_table


def show(h):
    h.json(200, _table(h.server).view())


def start(h, body):
    _answer(h, partial(begin, h.server, "twenty_one", body["level"], body["players"]))


def lobby(h, body):
    _answer(h, partial(_start, h.server, Lobby))


def deal(h, body):
    _answer(h, partial(begin, h.server, "dou_dizhu", body["level"]))


def _answer(h, begins):
    if not begins(answer=lambda view: h.json(200, view)):
        h.json(409, {"error": "character_hidden"})


def begin(server, game, level, players=None, answer=lambda view: None):
    """Deals a game to her and the user, over the one on the table; False while she is hidden. players: None: as many as last time. answer: gets it
    before she sits."""
    players = players or (getattr(server, "card_dealt", None) or {"players": 2})["players"]

    def dealt(view):
        server.card_dealt = {"game": game, "level": level, "players": players}
        answer(view)
    if game == "dou_dizhu":
        return _start(server, partial(Landlord, level=level), 1, answer=dealt)
    return _start(server, partial(Game, extras=players - 2, level=level), players - 2, answer=dealt)


def landlord(h, body):
    _step(h, "act", lambda table: table.landlord(body["action"], body["revision"], body.get("cards", [])))


def _start(server, kind, extras=0, *, answer):
    table = _table(server)
    if not server.avatar["visible"]:
        return False
    table.stepped = lambda body, cause, rev: _stepped(server, body, cause, rev)
    table.bought = lambda relic: _bought(server, relic)
    table.away = lambda game: leave_table(server, "leave", game)
    candidates = [row["id"] for row, package, _ in server.characters.entries()
                  if package is not None and package.render_enabled and "worn_by" not in row and row["id"] != server.character] if extras else []
    with _changing:
        _given_up(server, table.view()["game"])
        view, game = table.start(kind, extras, candidates)
        answer(view)
        sits = server.spatial.at_table()
        waits = seat(server).open_table(lambda ok: _opened(server, game, ok))
    if not sits and server.spatial.at_table():
        server.end_own_lines()
        server.live.stop("card_table")
    if not waits and (begun := table.begin(game)) is not None:
        _stepped(server, begun[0], "start", begun[1])
    return True


def _step(h, cause, step):
    try:
        view, rev = step(_table(h.server))
    except NoGame:
        return h.json(409, {"error": "no_game"})
    except IllegalAction as refused:
        return h.json(409, {"error": refused.code})
    h.json(200, view)
    _stepped(h.server, view, cause, rev)


def act(h, body):
    _step(h, "act", lambda table: table.act(body["action"]))


def buy(h, body):
    _step(h, "shop", lambda table: table.shop(body["action"], body.get("slot"), body.get("choice")))


def leave(h, body):
    _table(h.server)
    h.json(200, leave_table(h.server, "leave"))


def receipt(h, body):
    h.json(200, {"applied": seat(h.server).receipt(body)})


def director(server, timer=threading.Timer):
    def publish(event, data):
        server.registry.publish_event(event, data)
        if event == "expression":
            server.mood_bubble.played(data["tag"])

    if getattr(server, "card_director", None) is None:
        server.card_director = Director(publish, server._trace, lambda action, trace_id: _perform(server, action, trace_id),
                                        lambda: server.turn_generation, new_trace_id, server.spatial.dancing, timer)
    return server.card_director


def seat(server, timer=threading.Timer):
    if getattr(server, "card_seat", None) is None:
        server.card_seat = Seat(lambda data: server.feed.publish("room", data),
                                lambda attrs: server._trace("cardtable.room", new_trace_id(), attrs=attrs),
                                lambda: server.avatar["visible"],
                                hold=lambda held: _hold(server, held), timer=timer)
    return server.card_seat


def _hold(server, held):
    """At the table she only plays: every other source asks Spatial.at_table()."""
    server.spatial.table(ACTIONS if held else None)
    server.stack_view.hold(held)
    server.character_agent.semantic.recheck()


_changing = threading.RLock()  # which game is on the table, and her seat at it
_published = threading.Lock()  # a step's check against server.card_rev and its feed event, one step at a time


def _stepped(server, body, cause, rev):
    with _published:
        if rev <= getattr(server, "card_rev", 0):
            return
        server.card_rev = rev
        over = body["game"]["phase"] == "game_over"
        if over and not getattr(server, "card_over", False):
            server.mood.felt("game")
            server.together.game(server.character, body["game"])
        server.card_over = over
        event = {"cause": cause, "game": body["game"]}
        if actions := guest_actions(body["game"]):
            event["guest_actions"] = actions
        server.feed.publish("blackjack", event)
        _direct(server, body["game"])
    if (facts := _moment(body["game"])) is not None:
        _say(server, facts, "Say one short line to {user} about it, as a player at the table would and in your own way. Name no card "
                            "you hold, and explain no rule.")


def _given_up(server, game):
    """game: the snapshot of the one that goes from the table. She remembers it when it had begun and was not over."""
    with _published:
        if game is not None and game["phase"] not in ("lobby", "game_over") and not getattr(server, "card_over", True):
            server.together.game(server.character, game)
        server.card_over = True


def leave_table(server, reason, game=None):
    with _changing:
        left = server.card_table.view()["game"]
        body, rev = server.card_table.leave(game)
        if body["game"] is not None:
            return body
        _given_up(server, left)
        with _published:
            if rev > getattr(server, "card_rev", 0):
                server.card_rev = rev
                server.feed.publish("blackjack", {"cause": "leave", "game": None})
            if getattr(server, "card_director", None) is not None:
                server.card_director.step(None, lambda: False)
        if getattr(server, "card_seat", None) is not None:
            server.card_seat.close_table(reason)
        return body


def _opened(server, game, ok):
    if ok:
        begun = server.card_table.begin(game)
        if begun is not None:
            _stepped(server, begun[0], "start", begun[1])
    else:
        leave_table(server, "leave", game)


def _bought(server, relic):
    if _raises_cap(relic):
        _say(server, "At the card table, in the shop between two rounds of twenty-one, you just bought something that lets your hand go "
                     "higher than before.",
             "Say one short line to {user} about it, playful and self-assured, without naming it or explaining the rules.")


def _moment(game):
    """What this step brought that a player would speak up at, in words that hold only what lies open; None for any other step."""
    if game.get("mode") == "landlord":
        last = game["history"][-1] if game["history"] else None
        if last is None or last["action"] != "play":
            return None
        who, seat = SEATS[last["seat"]], last["seat"]
        if game["winner"] is not None:
            sides = "the landlord" if game["winner"] == game["landlord"] else "the two against the landlord"
            return f"At the card table the round of Dou Dizhu just ended: {who} played the last card, and {sides} won. The landlord was " \
                f"{SEATS[game['landlord']]}."
        if last["kind"] in ("bomb", "rocket"):
            return f"At the card table, in Dou Dizhu, {who} just played a {last['kind']}."
        if seat != 2 and game["counts"][seat] <= 2:
            return f"At the card table, in Dou Dizhu, {who} just got down to {game['counts'][seat]} in hand."
        return None
    events = {event["type"]: event for event in game.get("events", ())}
    if "game_end" in events:
        return f"At the card table the game of twenty-one just ended: {SIDES.get(game['winner'], 'nobody')} won it."
    if "round_end" in events:
        lost, hp = events["round_end"]["hp_loss"], {name: game["sides"][name]["hp"] for name in (USER, CHARACTER)}
        ahead = hp[CHARACTER] - hp[USER]
        if ahead * (ahead + lost.get(CHARACTER, 0) - lost.get(USER, 0)) < 0:
            return f"At the card table, in twenty-one, {'you' if ahead > 0 else 'the user'} just took the lead: health left, you " \
                f"{hp[CHARACTER]}, the user {hp[USER]}."
    bust = [SIDES[event["side"]] for event in game.get("events", ()) if event["type"] == "bust" and event["side"] in (USER, CHARACTER)]
    return f"At the card table, in round {game['round']} of a game of twenty-one, {' and '.join(bust)} just went bust." if bust else None


def _say(server, facts, aim):
    """A line of her own at the table, unless something else is being said."""
    game = server.card_table.game
    if game is not None and server.character is not None and _may_say(server):
        server.claim_line(f"cardgame-{secrets.token_hex(6)}", cue("card_game", facts, aim.format(user=server.user_title())),
                          recheck=lambda: _may_say(server) and server.card_table.game is game,
                          reason={"code": "card_game"}, material=doing.told(server))


def _may_say(server):
    return server.gate.enabled and server.avatar["visible"] and not server.muted and server.gate.moment().touched


class _CapChanges:
    raised = False

    def cap(self, n, this_round=False):
        self.raised = self.raised or n > 0 and not this_round

    def __getattr__(self, name):
        return lambda *args, **kwargs: None


def _raises_cap(relic):
    gain = relics.HANDLERS.get(relic, {}).get("gain")
    if shop.relic_pool(relic) != "BigCardRelic" or gain is None:
        return False
    fx = _CapChanges()
    gain(fx)
    return fx.raised


def _direct(server, game):
    if server.avatar["visible"]:
        director(server).step(game, lambda: _seated(server))


def _seated(server):
    return server.avatar["visible"] and seat(server).seated()


def _perform(server, action_id, trace_id):
    motion = getattr(server, "motion", None)
    if motion is not None:
        motion.play_action(action_id, generation=server.turn_generation, trace_id=trace_id, group="card_game")
