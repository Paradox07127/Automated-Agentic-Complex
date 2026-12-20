"""GET /play/blackjack, POST /play/blackjack/start, /act, /shop and /leave, and the shell's POST /play/blackjack/receipts:
the game of twenty-one in server.card_table. Each step, a route's or one the table takes by itself (a choice timed out,
her lone turn, her shop step, the shop's end), goes out as a /feed `blackjack` event {cause, game} carrying the new
snapshot, and its events go to the card table's director (play/director.py): her face, her gaze, her table actions and
the cards; starting a game opens the table room, whose receipt starts its first round, and leaving or ending it closes
the room (play/seat.py). When she buys
a relic that raises her cap she says one line about it, written as her other lines are."""
import secrets
import threading

from brain.persona import cue
from play import relics, shop
from play.blackjack import ADVANCE, BUY, FINISH, HIT, LOCK, PICK, REFRESH, STAND, IllegalAction
from play.director import ACTIONS, Director
from play.seat import Seat, valid_receipt
from play.table import NoGame
from traces.trace_store import new_trace_id


def route(h, method, path):
    table = h.server.card_table
    if method == "GET":
        h.json(200, table.view())
    elif path == "/play/blackjack/start":
        server = h.server
        table.stepped = lambda body, cause, rev: _stepped(server, body, cause, rev)
        table.bought = lambda relic: _bought(server, relic)
        body, game = table.start(begin=False)
        h.json(200, body)
        if not seat(server).open_table(lambda ok: _opened(server, game, ok)) \
                and (begun := table.begin(game)) is not None:
            _stepped(server, begun[0], "start", begun[1])
    elif path == "/play/blackjack/leave":
        h.json(200, leave_table(h.server, "leave"))
    elif path == "/play/blackjack/receipts":
        payload = h.body_or_none()
        if not valid_receipt(payload):
            h.json(400, {"error": "invalid_receipt"})
        else:
            h.json(200, {"applied": seat(h.server).receipt(payload)})
    elif path == "/play/blackjack/shop":
        payload = h.body_or_none()
        if not _shop_step(payload):
            h.json(400, {"error": "invalid_payload"})
            return True
        try:
            body, rev = table.shop(payload["action"], payload.get("slot"), payload.get("choice"))
            h.json(200, body)
            _stepped(h.server, body, "shop", rev)
        except NoGame:
            h.json(409, {"error": "no_game"})
        except IllegalAction:
            h.json(409, {"error": "illegal_action"})
    else:
        payload = h.body_or_none()
        if not isinstance(payload, dict) or set(payload) != {"action"} or payload["action"] not in (HIT, STAND, ADVANCE):
            h.json(400, {"error": "invalid_payload"})
            return True
        try:
            body, rev = table.act(payload["action"])
            h.json(200, body)
            _stepped(h.server, body, "act", rev)
        except NoGame:
            h.json(409, {"error": "no_game"})
        except IllegalAction:
            h.json(409, {"error": "illegal_action"})
    return True


def _shop_step(payload):
    """{"action": buy|lock, "slot": n}, {"action": refresh|finish} or {"action": pick, "choice": any}."""
    if not isinstance(payload, dict) or not isinstance(payload.get("action"), str):
        return False
    keys = {BUY: {"action", "slot"}, LOCK: {"action", "slot"}, REFRESH: {"action"}, FINISH: {"action"},
            PICK: {"action", "choice"}}.get(payload.get("action"))
    return keys is not None and set(payload) == keys and ("slot" not in keys or type(payload["slot"]) is int)


def director(server, timer=threading.Timer):
    """The server's card table director, made at its first use."""
    if getattr(server, "card_director", None) is None:
        server.card_director = Director(server.registry.publish_event, server._trace, lambda action, trace_id: _perform(server, action, trace_id),
                                        lambda: server.turn_generation, new_trace_id, server.spatial.dancing, timer)
    return server.card_director


def seat(server, timer=threading.Timer):
    """The server's seat at the card table, made at its first use; while it holds her body her Spatial lets only the
    table's own actions on it."""
    if getattr(server, "card_seat", None) is None:
        server.card_seat = Seat(lambda data: server.feed.publish("room", data),
                                lambda attrs: server._trace("cardtable.room", new_trace_id(), attrs=attrs),
                                lambda: server.avatar["visible"],
                                hold=lambda held: server.spatial.table(ACTIONS if held else None), timer=timer)
    return server.card_seat


_published = threading.Lock()  # a step's check against server.card_rev and its feed event, one step at a time


def _stepped(server, body, cause, rev):
    """One step of the game, cause start, act, timeout or turn: the feed's event, then the step to her; the game's end
    closes the room. Nothing when a later step (rev, Table's) was published first."""
    with _published:
        if rev <= getattr(server, "card_rev", 0):
            return
        server.card_rev = rev
        server.feed.publish("blackjack", {"cause": cause, "game": body["game"]})
    _direct(server, body["game"])
    if body["game"]["phase"] == "game_over":
        seat(server).close_table("game_end")


def leave_table(server, reason, game=None):
    """Leaves the current game, or only game when given: its leave goes out unless a later step went out first, so a
    step a table timer took before the leave is dropped; then her table's beats end and the room closes for reason
    (Seat.close_table's). Nothing more when another game holds the table. The table's body."""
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
    """The open of game's table was answered: she sits, so its first round starts; else, as the desktop table is the only
    place to play, game is left. Nothing when another game replaced it or it was left."""
    if ok:
        begun = server.card_table.begin(game)
        if begun is not None:
            _stepped(server, begun[0], "start", begun[1])
    else:
        leave_table(server, "leave", game)


def _bought(server, relic):
    """Her one line about a relic she bought that raises her cap, when there is a character, shown, not muted or quiet,
    and idle; until the line is first said, so long as she is still shown, not muted or quiet and at a game."""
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
    """A relic of the cap family whose gain raises its owner's cap (relics.HANDLERS)."""
    gain = relics.HANDLERS.get(relic, {}).get("gain")
    if shop.relic_pool(relic) != "BigCardRelic" or gain is None:
        return False
    fx = _CapChanges()
    gain(fx)
    return fx.raised


def _direct(server, game):
    """The step's face, gaze, actions and cards while she is shown; a hidden character gets none."""
    if server.avatar["visible"]:
        director(server).step(game, lambda: _seated(server))


def _seated(server):
    """She is shown and sits at the card table the renderer opened."""
    return server.avatar["visible"] and seat(server).seated()


def _perform(server, action_id, trace_id):
    """Her package's action row action_id, only when her package has it."""
    motion = getattr(server, "motion", None)
    if motion is not None and any(row["id"] == action_id for row in motion.motions()):
        motion.play_action(action_id, generation=server.turn_generation, trace_id=trace_id, group="card_game")
