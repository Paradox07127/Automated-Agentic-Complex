from play.dailies import picked


def show(h):
    h.json(200, {"game": picked(h.server.memory), **{name: game.public() for name, game in h.server.dailies.items()}})


def choose(h):
    changes = h.body()
    game = changes.pop("game")
    h.server.memory.set_setting("dailies_game", game)
    h.server.dailies[game].choose(**changes)
    show(h)


def run(h, body):
    game = h.server.dailies[body["game"]]
    try:
        game.start() if body["action"] == "start" else game.stop()
    except ValueError as error:
        return h.json(409, {"error": str(error)})
    show(h)
