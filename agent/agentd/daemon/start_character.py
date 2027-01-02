from character.binding import Bindings, temper
from components.index import Index as ComponentIndex, bundled_versions, packaged_components, provided
from daemon.optional import start_optional
from infra import paths, plugins
from infra.platform import COMPONENT_PLATFORM
from motion import weights
from voice.tuning import VoiceTuning


def start(server, args):
    state_dir, repository = server.state_dir, args.repository
    server.bindings = Bindings(state_dir, repository, lambda: server.motion.settings.backend, args.voice_provider, args.voice_url)
    server.mood.switch(args.mood_changes)
    if args.character is not None:
        server.mood.take_temper(args.character, temper(server, args.character))
    server.voice_tuning = VoiceTuning(state_dir)
    server.component_index = ComponentIndex(args.component_index, COMPONENT_PLATFORM, provides=provided(packaged_components()),
                                            own=weights.entries(COMPONENT_PLATFORM))
    start_optional(server, "components", lambda: server.component_store.clean(bundled=bundled_versions(packaged_components())))
    server.character_voice_enabled = args.character is not None and server.bindings.voice(args.character) is not None
    if plugins.on("motion_generation"):
        server.on_switch["motion_generation"](True)
    server.spatial.stage = lambda: server.user_now.snapshot()["stage"]
    server.spatial.avatar_visible = lambda: server.avatar["visible"]
    server.spatial.met, server.spatial.meet = server.memory.met, server.memory.meet
    server.spatial.keep(paths.spatial(state_dir))
