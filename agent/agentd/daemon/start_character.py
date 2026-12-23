"""Puts the character on the desktop: what is bound to her, her state, her place and her last window."""
from character.binding import Bindings, effective, motion_service_available
from character.character_state import CharacterState
from components.index import Index as ComponentIndex
from daemon.optional import start_optional
from infra import paths, plugins
from infra.platform import COMPONENT_PLATFORM
from voice.tuning import VoiceTuning


def start(server, args, store_db, mouth):
    state_dir, repository = server.state_dir, args.repository
    server.bindings = Bindings(state_dir, repository, lambda: server.motion.settings.backend, args.voice_provider)
    server.voice_tuning = VoiceTuning(state_dir)
    server.component_index = ComponentIndex(args.component_index, COMPONENT_PLATFORM)
    start_optional(server, "components", server.component_store.clean)
    server.character_voice_enabled = args.character is not None and server.bindings.voice(args.character) is not None
    if mouth is not None:
        mouth.refresh_system(effective(server), service_available=motion_service_available(server))
    if plugins.on("motion_generation"):
        server.motion.prewarm(server.motion.settings.backend if args.character is None else effective(server)["motion"]["driver"])
    if args.character is not None:  # without a character server.state stays None and records nothing
        server.state = CharacterState(store_db, lambda cid: repository.load_card(cid).get("state_profile"))
        server.state.retention = server.history_retention
        server.state.use(args.character)
    server.spatial.director.state = server.state_view
    server.spatial.stage = lambda: server.user_now.snapshot()["stage"]
    server.spatial.avatar_visible = lambda: server.avatar["visible"]
    server.spatial.keep(paths.spatial(state_dir))
    if mouth is not None:
        server.load_window()
