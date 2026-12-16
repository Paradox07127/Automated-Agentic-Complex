"""GET /play/blackjack and POST /play/blackjack/start, /act and /leave: the game of twenty-one in server.card_table.
Each step's events go to the card table's director (play/director.py): her face, her gaze and her table actions."""
import threading

from play.blackjack import ADVANCE, HIT, STAND, IllegalAction
from play.director import Director
from play.table import NoGame
from traces.trace_store import new_trace_id


def route(h, method, path):
    table = h.server.card_table
    if method == "GET":
        h._json(200, table.view())
    elif path == "/play/blackjack/start":
        body = table.start()
        h._json(200, body)
        _direct(h.server, body["game"])
    elif path == "/play/blackjack/leave":
        h._json(200, table.leave())
        director(h.server).step(None, lambda: False)
    else:
        payload = h.body_or_none()
        if not isinstance(payload, dict) or set(payload) != {"action"} or payload["action"] not in (HIT, STAND, ADVANCE):
            h._json(400, {"error": "invalid_payload"})
            return True
        try:
            body = table.act(payload["action"])
            h._json(200, body)
            _direct(h.server, body["game"])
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


def _direct(server, game):
    """The step's face, gaze and actions while she is shown; a hidden character gets none."""
    if server.avatar["visible"]:
        director(server).step(game, lambda: _seated(server))


def _seated(server):
    """She is shown and sits at a station of the room scene that suits a game (its `when` lists play)."""
    scene = server.stations.view()
    at = scene["current"]
    return server.avatar["visible"] and at is not None and any(row["id"] == at["station"] and "play" in row["when"]
                                                               for row in scene["stations"])


def _perform(server, action_id, trace_id):
    """Her package's action row action_id, only when her package has it."""
    motion = getattr(server, "motion", None)
    if motion is not None and any(row["id"] == action_id for row in motion.motions()):
        motion.play_action(action_id, generation=server.turn_generation, trace_id=trace_id, group="card_game")
