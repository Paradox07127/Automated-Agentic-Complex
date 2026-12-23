from character.binding import Bindings, effective
from character.character_state import CharacterState
from components.index import Index as ComponentIndex
from daemon.optional import start_optional
from infra import paths, plugins
from infra.platform import COMPONENT_PLATFORM
from voice.tuning import VoiceTuning


def move_user_title(server):
    """The name she calls the user by is a memory; one that an older build kept in a persona becomes it when there is none."""
    titles = server.bindings.user_titles()
    if not titles or server.memory is None:
        return
    if server.memory.title() is None:
        server.memory.add(titles.get(server.character) or next(iter(titles.values())), "confirmed_by_user", kind="name", manual=True)
    server.bindings.drop_user_titles()


def start(server, args, store_db, mouth):
    state_dir, repository = server.state_dir, args.repository
    server.bindings = Bindings(state_dir, repository, lambda: server.motion.settings.backend, args.voice_provider)
    start_optional(server, "user_title", lambda: move_user_title(server))
    server.voice_tuning = VoiceTuning(state_dir)
    server.component_index = ComponentIndex(args.component_index, COMPONENT_PLATFORM)
    start_optional(server, "components", server.component_store.clean)
    server.character_voice_enabled = args.character is not None and server.bindings.voice(args.character) is not None
    if plugins.on("motion_generation"):
        server.motion.prewarm(server.motion.settings.backend if args.character is None else effective(server)["motion"]["driver"])
    if args.character is not None:
        server.state = CharacterState(store_db, lambda cid: repository.load_card(cid).get("state_profile"))
        server.state.retention = server.history_retention
        server.state.use(args.character)
    server.spatial.director.state = server.state_view
    server.spatial.stage = lambda: server.user_now.snapshot()["stage"]
    server.spatial.avatar_visible = lambda: server.avatar["visible"]
    server.spatial.keep(paths.spatial(state_dir))
