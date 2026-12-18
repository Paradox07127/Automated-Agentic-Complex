"""GET /play/blackjack, POST /play/blackjack/start, /act, /shop and /leave, and the shell's POST /play/blackjack/receipts:
the game of twenty-one in server.card_table. Each step, a route's or one the table takes by itself (a choice timed out,
her lone turn, her shop step, the shop's end), goes out as a /feed `blackjack` event {cause, game} carrying the new
snapshot, and its events go to the card table's director (play/director.py): her face, her gaze, her table actions and
the cards; starting a game opens the table room, whose receipt starts its first round, and leaving or ending it closes
the room (play/seat.py). When she buys
a relic of the cap family she says one line about it, written as her other lines are."""
import secrets
import threading

from character.stations import valid_receipt
from play import relics
from play.blackjack import ADVANCE, BUY, FINISH, HIT, LOCK, PICK, REFRESH, STAND, IllegalAction
from play.director import ACTIONS, Director
from play.seat import Seat
from play.table import NoGame
from traces.trace_store import new_trace_id


def route(h, method, path):
    table = h.server.card_table
    if method == "GET":
        h._json(200, table.view())
    elif path == "/play/blackjack/start":
        server = h.server
        table.stepped = lambda body, cause: _stepped(server, body, cause)
        table.bought = lambda relic: _bought(server, relic)
        body = table.start(begin=False)
        h._json(200, body)
        game = table.game
        if seat(server).open_table():
            seat(server).on_open = lambda ok: _opened(server, game, ok)
        else:
            _stepped(server, table.begin(game), "start")
    elif path == "/play/blackjack/leave":
        h._json(200, table.leave())
        h.server.feed.publish("blackjack", {"cause": "leave", "game": None})
        director(h.server).step(None, lambda: False)
        seat(h.server).close_table("leave")
    elif path == "/play/blackjack/receipts":
        payload = h.body_or_none()
        if not valid_receipt(payload):
            h._json(400, {"error": "invalid_receipt"})
        else:
            h._json(200, {"applied": seat(h.server).receipt(payload)})
    elif path == "/play/blackjack/shop":
        payload = h.body_or_none()
        if not _shop_step(payload):
            h._json(400, {"error": "invalid_payload"})
            return True
        try:
            body = table.shop(payload["action"], payload.get("slot"), payload.get("choice"))
            h._json(200, body)
            _stepped(h.server, body, "shop")
        except NoGame:
            h._json(409, {"error": "no_game"})
        except IllegalAction:
            h._json(409, {"error": "illegal_action"})
    else:
        payload = h.body_or_none()
        if not isinstance(payload, dict) or set(payload) != {"action"} or payload["action"] not in (HIT, STAND, ADVANCE):
            h._json(400, {"error": "invalid_payload"})
            return True
        try:
            body = table.act(payload["action"])
            h._json(200, body)
            _stepped(h.server, body, "act")
        except NoGame:
            h._json(409, {"error": "no_game"})
        except IllegalAction:
            h._json(409, {"error": "illegal_action"})
    return True


def _shop_step(payload):
    """{"action": buy|lock, "slot": n}, {"action": refresh|finish} or {"action": pick, "choice": any}."""
    if not isinstance(payload, dict):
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


def seat(server):
    """The server's seat at the card table, made at its first use; while it holds her body her Spatial lets only the
    table's own actions on it."""
    if getattr(server, "card_seat", None) is None:
        server.card_seat = Seat(lambda data: server.feed.publish("room", data),
                                lambda attrs: server._trace("scene.room", new_trace_id(), attrs=attrs),
                                lambda: server.avatar["visible"],
                                hold=lambda held: server.spatial.table(ACTIONS if held else None))
    return server.card_seat


def _stepped(server, body, cause):
    """One step of the game, cause start, act, timeout or turn: the feed's event, then the step to her; the game's end
    closes the room."""
    server.feed.publish("blackjack", {"cause": cause, "game": body["game"]})
    _direct(server, body["game"])
    if body["game"]["phase"] == "game_over":
        seat(server).close_table("game_end")


def _opened(server, game, ok):
    """The open of game's table was answered: she sits, so its first round starts; else, as the desktop table is the only
    place to play, game is left. Nothing when another game replaced it or it was left."""
    table = server.card_table
    if ok:
        body = table.begin(game)
        if body is not None:
            _stepped(server, body, "start")
    elif table.game is game:
        table.leave()
        server.feed.publish("blackjack", {"cause": "leave", "game": None})
        director(server).step(None, lambda: False)


def _bought(server, relic):
    """Her one line about a relic of the cap family she bought, when there is a character, shown, not muted or quiet,
    and idle."""
    if relics.family(relic) != relics.CAP or server.character is None or not server.avatar["visible"] or server.muted \
            or server.quiet_until is not None:
        return
    user = server.user_title()
    server.claim_line(f"cardgame-{secrets.token_hex(6)}",
                      f"At the card table, in the shop between two rounds of twenty-one, she just bought something that lets "
                      f"her hand go higher than before. Say one short line to {user} about it, playful and sure of herself, "
                      "without naming it or explaining the rules.",
                      reason={"code": "card_game"})


def _direct(server, game):
    """The step's face, gaze, actions and cards while she is shown; a hidden character gets none."""
    if server.avatar["visible"]:
        director(server).step(game, lambda: _seated(server))


def _seated(server):
    """She is shown and sits at the card table the renderer opened, or at a station of the room scene that suits a game
    (its `when` lists play)."""
    if not server.avatar["visible"]:
        return False
    if seat(server).seated():
        return True
    scene = server.stations.view()
    at = scene["current"]
    return at is not None and any(row["id"] == at["station"] and "play" in row["when"] for row in scene["stations"])


def _perform(server, action_id, trace_id):
    """Her package's action row action_id, only when her package has it."""
    motion = getattr(server, "motion", None)
    if motion is not None and any(row["id"] == action_id for row in motion.motions()):
        motion.play_action(action_id, generation=server.turn_generation, trace_id=trace_id, group="card_game")
