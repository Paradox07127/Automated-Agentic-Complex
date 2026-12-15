"""GET /play/blackjack and POST /play/blackjack/start, /act and /leave: the game of twenty-one in server.card_table.
A step in which she asks for a card raises her hand once."""
from play.blackjack import ADVANCE, CHARACTER, HIT, STAND, IllegalAction
from play.table import NoGame
from traces.trace_store import new_trace_id

RAISE_HAND = "playcard_raise_hand"  # her package's action row of the card table's seated raise of a hand


def route(h, method, path):
    table = h.server.card_table
    if method == "GET":
        h._json(200, table.view())
    elif path == "/play/blackjack/start":
        h._json(200, table.start())
    elif path == "/play/blackjack/leave":
        h._json(200, table.leave())
    else:
        payload = h.body_or_none()
        if not isinstance(payload, dict) or set(payload) != {"action"} or payload["action"] not in (HIT, STAND, ADVANCE):
            h._json(400, {"error": "invalid_payload"})
            return True
        try:
            body = table.act(payload["action"])
            h._json(200, body)
            _raise_hand(h.server, body["game"])
        except NoGame:
            h._json(409, {"error": "no_game"})
        except IllegalAction:
            h._json(409, {"error": "illegal_action"})
    return True


def _raise_hand(server, game):
    """Her raise of a hand for a step in which she asked for a card, while she is shown and sits at a station of the
    room scene that suits a game (its `when` lists play); a package without the row plays nothing (play_action's
    unknown_action)."""
    motion = getattr(server, "motion", None)
    if motion is None or not server.avatar["visible"]:
        return
    scene = server.stations.view()
    at = scene["current"]
    if at is None or not any(row["id"] == at["station"] and "play" in row["when"] for row in scene["stations"]):
        return
    if {"type": HIT, "side": CHARACTER} in game["events"]:
        motion.play_action(RAISE_HAND, generation=server.turn_generation, trace_id=new_trace_id(), group="card_game")
