import shutil
import threading
from urllib.parse import urlsplit

from character.binding import effective
from components.store import Store as ComponentStore
from infra import paths, plugins
from infra.platform import MODEL_MEMORY, port_program
from infra.service_http import ServiceError
from infra.urls import is_loopback
from motion.provider import HttpMotionProvider
from voice.providers.breeze_cpp_proc import list_devices, run_device

HANDOFF_GIB = 8.5  # a graphics card of at most this much memory holds Breeze or local motion generation, not both
TUNNELS = {"ssh.exe", "plink.exe", "putty.exe"}  # what answers here for a service on another computer


class HandedOff:
    """The client of local motion generation where Breeze may run on the same graphics card. On a card too small for both
    it generates nothing while she speaks, and holds her voice's model unloaded while it generates."""

    def __init__(self, client, server, devices, tunnelled=lambda: False):
        """tunnelled(): whether the service runs on another computer, behind a port forwarded to this one."""
        self.client, self.server, self.devices, self.tunnelled = client, server, devices, tunnelled
        self._small = None  # whether the card is too small, once read
        self._lock = threading.Lock()  # over server.motion_holds

    def generate(self, *args, **kwargs):
        processes = getattr(self.server.voice, "processes", None)
        if processes is None or self.server.voice_kind != "breeze_cpp" or not plugins.on("motion_generation") \
                or self.tunnelled() or not self._card_small():
            return self._ask(*args, **kwargs)
        if self.server.speaking():
            raise ServiceError("busy")
        self._hold(1)
        try:
            with self.server.voice.processes.pause():
                return self._ask(*args, **kwargs)
        finally:
            self._hold(-1)
            processes = getattr(self.server.voice, "processes", None)  # another one's when her voice was rebuilt
            if processes is not None:
                processes.recheck()

    def _ask(self, *args, **kwargs):
        if not plugins.on("motion_generation"):  # switched off, maybe while her voice let the card go
            raise ServiceError("plugin_off")
        return self.client.generate(*args, **kwargs)

    def _hold(self, change):
        with self._lock:
            self.server.motion_holds += change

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


def vram_handoff(server, args):
    """For local motion generation beside breeze_cpp with its speech model in graphics memory (Windows); else None."""
    if not (args.motion_url and is_loopback(args.motion_url) and args.voice_provider == "breeze_cpp"
            and args.breeze_server and MODEL_MEMORY == "win_vram_gib"):
        return None
    port = urlsplit(args.motion_url).port or 80
    return HandedOff(HttpMotionProvider(), server, lambda: list_devices(args.breeze_server, args.state_dir),
                     lambda: port_program(port) in TUNNELS)


def start(server, args, motion_settings, mocap_settings):
    from motion.performer import Performer
    from mocap.installed import COMPONENT, Server as InstalledMocap
    from mocap.service import MocapService
    state_dir = server.state_dir
    server.motion = Performer(motion_settings, server.registry.publish_event,
                              lambda: server.characters.package(server.character), state_dir / "motion-cache",
                              offer=server.spatial.offer, stage=lambda: server.spatial.motion_stage(), trace=server._trace,
                              generation=server.spatial.generation,
                              titles=lambda: server.characters.motion_titles(server.character),
                              off=lambda: {} if server.spatial.chooser is None
                              else {key for key, on in server.spatial.chooser.switches.items() if not on},
                              durations=lambda: server.spatial.chooser.pack.durations if server.spatial.chooser else {},
                              tabled=server.characters.tabled_motions, client=vram_handoff(server, args))
    server.spatial.asked_acting = server.motion.acting
    if server.spatial.chooser is not None:
        server.spatial.chooser.walks = server.motion.walks(server.characters.package(server.character))
    from motion.ambient import Ambient
    ambient = Ambient(server.motion, lambda: effective(server)["motion"]["driver"], lambda: server.turn_generation,
                      lambda: server.user_now.snapshot()["stage"])

    def rest():
        on = plugins.on("motion_generation") or plugins.on("motion_capture")
        server.spatial.director.ambient = ambient if on else None
    rest()

    def generate(on):
        server.motion.serve(args.motion_url if on else None)
        rest()
        if on:
            server.motion.prewarm(server.motion.settings.backend if server.character is None
                                  else effective(server)["motion"]["driver"])
    server.on_switch["motion_generation"] = generate
    server.component_store = ComponentStore(
        args.component_store or paths.local_support_dir(state_dir) / "components",
        on_end=lambda id, changed: server.feed.publish("components_changed", {"id": id, "changed": changed}))
    shutil.rmtree(state_dir / "mocap-cache", ignore_errors=True)  # an earlier version kept clips of the user's videos there
    server.mocap = MocapService(mocap_settings,
                                lambda: server.characters.package(server.character), server.motion,
                                state_dir / "motion-cache",
                                service_url=args.mocap_url,
                                installed=InstalledMocap(state_dir / "mocap-run", lambda: server.component_store.payload(COMPONENT))
                                if args.mocap_app else None)

    def follow(on):
        rest()
        if server.mocap.installed is not None:
            server.mocap.installed.recheck()
    server.on_switch["motion_capture"] = follow
