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
    with h.server._switch_lock:  # a program that shows its key meanwhile is in before this or not at all
        h.server.allowed_pilots.forget(name)
    h.json(200, _state(h.server))


def save_bot(h, body):
    server, ident = h.server, body.get("id")
    before = ident and server.bots.saved(ident)
    problem = server.bots.save(body)
    if problem is not None:
        return h.json(400, {"error": problem})
    if before and server.bots.saved(ident) != before:
        server.take_back(ident)  # it is connected as it was saved before
    h.json(200, _state(server))


def remove_bot(h, ident):
    h.server.bots.remove(ident)
    h.server.take_back(ident)
    h.json(200, _state(h.server))


def drive(h, ident, body):
    server = h.server
    if server.bots.saved(ident) is None:
        return h.json(404, {"error": "unknown_bot"})
    refused = server.connect_bot(ident, lambda bot, key: _pilot(server, bot, key))
    h.json(200, {"accepted": refused is None, **({"reason": refused} if refused else {})})


def _pilot(server, bot, key):
    if bot["kind"] == "onebot":
        def say(text):
            with server._switch_lock:
                if server.boarded is pilot:
                    return say_as_written(server, bot["name"], text, by=pilot, written=text).get("line_id")
        pilot = OneBot(bot, key, say=say, busy=server._occupied, gone=server.outside.release)
        return pilot

    def past(topic):
        """model: an answer that was cut is given as far as the user heard it, or whole when they heard nothing: they may have read it."""
        return [(turn["user_text"], turn["reply"]) for turn in server.history.conversations.turns(topic, limit=PAST, model=True)["turns"]
                if turn["source"] == PILOT and turn["reply"]]
    return ChatApi(bot, key, past=past)
