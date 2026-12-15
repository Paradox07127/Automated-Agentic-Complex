"""GET /play/blackjack and POST /play/blackjack/start, /act and /leave: the game of twenty-one in server.card_table."""
from play.blackjack import ADVANCE, HIT, STAND, IllegalAction
from play.table import NoGame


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
            h._json(200, table.act(payload["action"]))
        except NoGame:
            h._json(409, {"error": "no_game"})
        except IllegalAction:
            h._json(409, {"error": "illegal_action"})
    return True
