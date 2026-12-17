"""GET /play/blackjack, POST /play/blackjack/start, /act and /leave, and the shell's POST /play/blackjack/receipts: the
game of twenty-one in server.card_table. Each step, a route's or one the table takes by itself (a choice timed out, her
lone turn), goes out as a /feed `blackjack` event {cause} for the pages to read the table again, and its events go to the
card table's director (play/director.py): her face, her gaze, her table actions and the cards; starting a game opens the
table room and leaving or ending it closes the room (play/seat.py)."""
import threading

from character.stations import valid_receipt
from play.blackjack import ADVANCE, HIT, STAND, IllegalAction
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
        body = table.start()
        h._json(200, body)
        seat(server).open_table()
        _stepped(server, body, "start")
    elif path == "/play/blackjack/leave":
        h._json(200, table.leave())
        h.server.feed.publish("blackjack", {"cause": "leave"})
        director(h.server).step(None, lambda: False)
        seat(h.server).close_table("leave")
    elif path == "/play/blackjack/receipts":
        payload = h.body_or_none()
        if not valid_receipt(payload):
            h._json(400, {"error": "invalid_receipt"})
        else:
            h._json(200, {"applied": seat(h.server).receipt(payload)})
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


def director(server, timer=threading.Timer):
    """The server's card table director, made at its first use."""
    if getattr(server, "card_director", None) is None:
        server.card_director = Director(server.registry.publish_event, server._trace, lambda action, trace_id: _perform(server, action, trace_id),
                                        lambda: server.turn_generation, new_trace_id, timer)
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
    server.feed.publish("blackjack", {"cause": cause})
    _direct(server, body["game"])
    if body["game"]["phase"] == "game_over":
        seat(server).close_table("game_end")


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
