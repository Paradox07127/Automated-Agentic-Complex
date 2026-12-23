import threading

from character.binding import effective
from components.store import Store as ComponentStore
from daemon.remote_services import ensurer
from infra import paths, plugins
from infra.platform import MODEL_MEMORY
from infra.service_http import ServiceError
from infra.urls import is_loopback
from motion.provider import HttpMotionProvider
from voice.providers.breeze_cpp_proc import list_devices, run_device

HANDOFF_GIB = 8.5  # a graphics card of at most this much memory holds Breeze or local motion generation, not both


class HandedOff:
    """The client of local motion generation where Breeze may run on the same graphics card. On a card too small for both
    it generates nothing while she speaks, and holds her voice's model unloaded while it generates."""

    def __init__(self, client, server, devices):
        self.client, self.server, self.devices = client, server, devices
        self.holds = 0
        self._lock = threading.Lock()
        self._small = None  # whether the card is too small, once read

    def generate(self, *args, **kwargs):
        processes = getattr(self.server.voice, "processes", None)
        if processes is None or self.server.voice_kind != "breeze_cpp" or not self._card_small():
            return self.client.generate(*args, **kwargs)
        if self.server.speaking():
            raise ServiceError("busy")
        self._hold(1)
        try:
            processes.stop()
            return self.client.generate(*args, **kwargs)
        finally:
            self._hold(-1)

    def _hold(self, change):
        with self._lock:
            self.holds += change

    def _card_small(self):
        """A listing that failed counts as small, unloading being the safe side, and is read again the next time."""
        if self._small is None:
            try:
                devices = self.devices()
            except OSError:  # breeze-server cannot be started
                devices = []
            if not devices:
                return True
            card = run_device(devices)
            self._small = card is not None and card.total_gib <= HANDOFF_GIB
        return self._small

    def warm(self, *args, **kwargs):
        return None

    def __getattr__(self, name):
        return getattr(self.client, name)


def vram_handoff(server, args, generation):
    """For local motion generation beside breeze_cpp with its speech model in graphics memory (Windows); else None."""
    if not (generation and args.motion_url and is_loopback(args.motion_url) and args.motion_ssh_host is None
            and args.voice_provider == "breeze_cpp" and args.breeze_server and MODEL_MEMORY == "win_vram_gib"):
        return None
    return HandedOff(HttpMotionProvider(), server, lambda: list_devices(args.breeze_server, args.state_dir))


def start(server, args, motion_settings, mocap_settings):
    from motion.performer import Performer
    from mocap.installed import COMPONENT, Server as InstalledMocap
    from mocap.service import MocapService
    state_dir = server.state_dir
    generation = plugins.on("motion_generation")
    server.vram_handoff = vram_handoff(server, args, generation)
    server.motion = Performer(motion_settings, server.registry.publish_event,
                              lambda: server.characters.package(server.character), state_dir / "motion-cache",
                              offer=server.spatial.offer, stage=lambda: server.spatial.motion_stage(), trace=server._trace,
                              generation=server.spatial.generation,
                              client=server.vram_handoff,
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
        on_end=lambda id, changed, running: server.feed.publish("components_changed",
                                                                {"id": id, "changed": changed, "running": running}))
    server.mocap = MocapService(mocap_settings,
                                lambda: server.characters.package(server.character), state_dir / "mocap-cache",
                                state_dir / "motion-cache",
                                service_url=args.mocap_url,
                                ensurer=ensurer(args, "mocap"),
                                installed=InstalledMocap(state_dir / "mocap-run", lambda: server.component_store.payload(COMPONENT))
                                if args.mocap_app else None) \
        if plugins.on("motion_capture") else None
