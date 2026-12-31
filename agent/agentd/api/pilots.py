"""Who drives her, the programs that may without asking, and the user's bots."""
from api.integration import say_as_written
from personal.history import PILOT
from piloting.chat_api import ChatApi
from piloting.onebot import OneBot

PAST = 20  # turns of its topic that a chat address, which keeps none itself, is sent


def _state(server):
    boarded = server.boarded
    return {"driving": boarded.name if boarded is not None else None, "allowed": server.allowed_pilots.names(), "bots": server.bots.shown()}


def pilots(h):
    h.json(200, _state(h.server))


def take_back(h, body):
    h.server.take_back()
    h.json(200, _state(h.server))


def forget(h, name):
    h.server.allowed_pilots.forget(name)
    h.json(200, _state(h.server))


def save_bot(h, body):
    problem = h.server.bots.save(body)
    h.json(200, _state(h.server)) if problem is None else h.json(400, {"error": problem})


def remove_bot(h, ident):
    server, found = h.server, h.server.bots.get(ident)
    if found is not None and any(pilot is not None and pilot.name == found[0]["name"] for pilot in (server.boarded, server.boarding)):
        server.take_back()
    server.bots.remove(ident)
    h.json(200, _state(server))


def drive(h, ident, body):
    server, found = h.server, h.server.bots.get(ident)
    if found is None:
        return h.json(404, {"error": "unknown_bot"})
    pilot = server.boarding = _pilot(server, *found)
    refused = pilot.connect()
    if refused is None and server.boarding is not pilot:
        pilot.left()
        return h.json(200, {"accepted": False})
    if refused is None:
        server.take_back()
        refused = server.board(pilot)
        if refused is not None:
            pilot.left()
    h.json(200, {"accepted": refused is None, **({"reason": refused} if refused else {})})


def _pilot(server, bot, key):
    if bot["kind"] == "onebot":
        return OneBot(bot, key, say=lambda text: say_as_written(server, bot["name"], text, written=text), busy=server._occupied,
                      gone=server.outside.release)

    def past(topic):
        return [(turn["user_text"], turn["reply"]) for turn in server.history.conversations.turns(topic, limit=PAST)["turns"]
                if turn["source"] == PILOT and turn["reply"]]
    return ChatApi(bot, key, past=past)
