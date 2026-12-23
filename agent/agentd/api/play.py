"""The card table's routes; each step goes out as a /feed `blackjack` event and to her table director."""
import secrets
import threading

from brain.persona import cue
from play import relics, shop
from play.blackjack import IllegalAction
from play.director import ACTIONS, Director
from play.seat import Seat, valid_receipt
from play.table import NoGame, Table
from traces.trace_store import new_trace_id


def route(h, method, path):
    table = h.server.card_table = h.server.card_table or Table()
    if method == "GET":
        h.json(200, table.view())
    elif path == "/play/blackjack/start":
        server = h.server
        table.stepped = lambda body, cause, rev: _stepped(server, body, cause, rev)
        table.bought = lambda relic: _bought(server, relic)
        body, game = table.start()
        h.json(200, body)
        if not seat(server).open_table(lambda ok: _opened(server, game, ok)) \
                and (begun := table.begin(game)) is not None:
            _stepped(server, begun[0], "start", begun[1])
    elif path == "/play/blackjack/leave":
        h.json(200, leave_table(h.server, "leave"))
    elif path == "/play/blackjack/receipts":
        payload = h.body()
        if not valid_receipt(payload):
            h.json(400, {"error": "invalid_receipt"})
        else:
            h.json(200, {"applied": seat(h.server).receipt(payload)})
    else:
        payload, cause = h.body(), path.rpartition("/")[2]
        try:
            body, rev = table.act(payload["action"]) if cause == "act" \
                else table.shop(payload["action"], payload.get("slot"), payload.get("choice"))
        except NoGame:
            return h.json(409, {"error": "no_game"})
        except IllegalAction:
            return h.json(409, {"error": "illegal_action"})
        h.json(200, body)
        _stepped(h.server, body, cause, rev)


def director(server, timer=threading.Timer):
    if getattr(server, "card_director", None) is None:
        server.card_director = Director(server.registry.publish_event, server._trace, lambda action, trace_id: _perform(server, action, trace_id),
                                        lambda: server.turn_generation, new_trace_id, server.spatial.dancing, timer)
    return server.card_director


def seat(server, timer=threading.Timer):
    """While it holds her body her Spatial lets only the table's own actions on it."""
    if getattr(server, "card_seat", None) is None:
        server.card_seat = Seat(lambda data: server.feed.publish("room", data),
                                lambda attrs: server._trace("cardtable.room", new_trace_id(), attrs=attrs),
                                lambda: server.avatar["visible"],
                                hold=lambda held: server.spatial.table(ACTIONS if held else None), timer=timer)
    return server.card_seat


_published = threading.Lock()  # a step's check against server.card_rev and its feed event, one step at a time


def _stepped(server, body, cause, rev):
    """Nothing goes out when a later step (rev) was published first; the end of the game closes the room."""
    with _published:
        if rev <= getattr(server, "card_rev", 0):
            return
        server.card_rev = rev
        server.feed.publish("blackjack", {"cause": cause, "game": body["game"]})
    _direct(server, body["game"])
    if body["game"]["phase"] == "game_over":
        seat(server).close_table("game_end")


def leave_table(server, reason, game=None):
    """Leaves the current game, or only game when given; nothing when another game holds the table."""
    body, rev = server.card_table.leave(game)
    if body["game"] is not None:
        return body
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
    """The desktop table is the only place to play, so a table that did not open leaves the game."""
    if ok:
        begun = server.card_table.begin(game)
        if begun is not None:
            _stepped(server, begun[0], "start", begun[1])
    else:
        leave_table(server, "leave", game)


def _bought(server, relic):
    if not _raises_cap(relic) or server.character is None or not _may_say(server):
        return
    user = server.user_title()
    server.claim_line(f"cardgame-{secrets.token_hex(6)}",
                      cue("card_game", "At the card table, in the shop between two rounds of twenty-one, she just bought "
                          "something that lets her hand go higher than before.",
                          f"Say one short line to {user} about it, playful and sure of herself, without naming it or "
                          "explaining the rules."),
                      recheck=lambda: _may_say(server) and server.card_table.game is not None,
                      reason={"code": "card_game"})


def _may_say(server):
    return server.avatar["visible"] and not server.muted and server.quiet_until is None


class _CapChanges:
    """A relic handler's Effects that keeps only whether its cap rose for good."""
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
    if motion is not None and any(row["id"] == action_id for row in motion.motions()):
        motion.play_action(action_id, generation=server.turn_generation, trace_id=trace_id, group="card_game")
