import time

from character.binding import effective
from components.store import Store as ComponentStore
from daemon.remote_services import ensurer
from infra import paths, plugins
from infra.platform import MODEL_MEMORY
from infra.service_http import ServiceError
from infra.urls import is_loopback
from motion.provider import HttpMotionProvider
from voice.providers.breeze_cpp_proc import list_devices
from voice.voice_provider import VramHandoff


class HandedOff:
    def __init__(self, client, handoff):
        self.client, self.handoff = client, handoff

    def generate(self, *args, timeout, **kwargs):
        deadline = time.monotonic() + timeout
        release = self.handoff.hold(timeout)
        try:
            left = deadline - time.monotonic()
            if left <= 0:
                raise ServiceError("timeout")
            return self.client.generate(*args, timeout=left, **kwargs)
        finally:
            release()

    def warm(self, *args, **kwargs):
        return None

    def __getattr__(self, name):
        return getattr(self.client, name)


def vram_handoff(args, generation):
    """For local motion generation beside breeze_cpp with its speech model in graphics memory (Windows); else None."""
    if not (generation and args.motion_url and is_loopback(args.motion_url) and args.motion_ssh_host is None
            and args.voice_provider == "breeze_cpp" and args.breeze_server and MODEL_MEMORY == "win_vram_gib"):
        return None
    return VramHandoff(lambda: list_devices(args.breeze_server, args.state_dir))


def start(server, args, motion_settings, mocap_settings):
    from motion.performer import Performer
    from mocap.installed import COMPONENT, Server as InstalledMocap
    from mocap.service import MocapService
    state_dir = server.state_dir
    generation = plugins.on("motion_generation")
    server.vram_handoff = vram_handoff(args, generation)
    server.motion = Performer(motion_settings, server.registry.publish_event,
                              lambda: server.characters.package(server.character), state_dir / "motion-cache",
                              offer=server.spatial.offer, stage=lambda: server.spatial.motion_stage(), trace=server._trace,
                              generation=server.spatial.generation,
                              titles=lambda: server.characters.motion_titles(server.character),
                              off=lambda: {} if server.spatial.chooser is None
                              else {key for key, on in server.spatial.chooser.switches.items() if not on},
                              client=None if server.vram_handoff is None
                              else HandedOff(HttpMotionProvider(), server.vram_handoff),
                              service_url=args.motion_url if generation else None,
                              ensurer=ensurer(args, "motion") if generation else None)
    server.spatial.asked_acting = server.motion.acting
    if generation:
        from motion.ambient import Ambient
        server.spatial.director.ambient = Ambient(server.motion, lambda: effective(server)["motion"]["driver"],
                                                  lambda: server.turn_generation,
                                                  lambda: server.user_now.snapshot()["stage"])
    server.component_store = ComponentStore(
        args.component_store or paths.local_support_dir(state_dir) / "components",
        on_end=lambda id, changed: server.feed.publish("components_changed", {"id": id, "changed": changed}))
    server.mocap = MocapService(mocap_settings,
                                lambda: server.characters.package(server.character), state_dir / "mocap-cache",
                                state_dir / "motion-cache",
                                service_url=args.mocap_url,
                                ensurer=ensurer(args, "mocap"),
                                installed=InstalledMocap(state_dir / "mocap-run", lambda: server.component_store.payload(COMPONENT))
                                if args.mocap_app else None) \
        if plugins.on("motion_capture") else None
