from play.dailies import picked, tells_progress


def show(h):
    h.json(200, {"game": picked(h.server.memory), "tell_progress": tells_progress(h.server.memory), **{name: game.public() for name, game in h.server.dailies.items()}})


def runs(h):
    """For a page that follows a run: show() starts maa-cli."""
    h.json(200, {name: (run := game.current()) and run.public() for name, game in h.server.dailies.items()})


def choose(h):
    changes = h.body()
    game, tell = changes.pop("game"), changes.pop("tell_progress", None)
    h.server.dailies[game].choose(**changes)
    if tell is not None:
        h.server.memory.set_setting("dailies_progress", "1" if tell else None)
    h.server.memory.set_setting("dailies_game", game)
    show(h)


def run(h, body):
    game = h.server.dailies[body["game"]]
    try:
        game.start() if body["action"] == "start" else game.stop()
    except ValueError as error:
        return h.json(409, {"error": str(error)})
    show(h)
