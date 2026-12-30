import shutil
import threading
from urllib.parse import urlsplit

from components.store import Store as ComponentStore
from infra import paths, plugins
from infra.platform import MODEL_MEMORY, port_program
from infra.service_http import ServiceError
from infra.urls import is_loopback
from motion.installed import COMPONENT as MOTION, InstalledProvider, OLDEST as OLDEST_MOTION, Server as InstalledMotion
from motion.provider import HttpMotionProvider
from observation.privacy import saved_value
from voice.providers.breeze_cpp_proc import list_devices, run_device

# A graphics card of at most this much memory holds Breeze or local motion generation, not both; by motion model, of which HY-Motion
# at most holds 5 GiB more than ARDY.
HANDOFF_GIB = {"ardy": 8.5, "hymotion-lite": 12.5, "hymotion": 13.5}
TUNNELS = {"ssh.exe", "plink.exe", "putty.exe"}  # what answers here for a service on another computer


class HandedOff:
    """The client of local motion generation where Breeze may run on the same graphics card. On a card too small for both
    it generates nothing while she speaks, and holds her voice's model unloaded while it generates."""

    def __init__(self, client, server, devices, tunnelled=lambda: False, model=lambda: "ardy"):
        """model(): the motion model that runs; tunnelled(): whether the service runs on another computer, behind a port forwarded to this one."""
        self.client, self.server, self.devices, self.tunnelled = client, server, devices, tunnelled
        self.model = model
        self._card_gib = None  # the card's memory once read, 0 without a card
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
        if self._card_gib is None:
            try:
                devices = self.devices()
            except OSError:  # breeze-server cannot be started
                devices = []
            if not devices:
                return True
            card = run_device(devices)
            self._card_gib = 0 if card is None else card.total_gib
        return 0 < self._card_gib <= HANDOFF_GIB[self.model()]

    def warms(self):
        return self.server.bindings.voice_provider != "breeze_cpp"

    def warm(self, *args, **kwargs):
        return self.client.warm(*args, **kwargs) if self.warms() else None

    def __getattr__(self, name):
        return getattr(self.client, name)


def vram_handoff(server, args, client):
    """client, handed off for local motion generation where Breeze's speech model takes graphics memory (Windows)."""
    if not ((args.motion_app or args.motion_url and is_loopback(args.motion_url)) and args.breeze_server
            and MODEL_MEMORY == "win_vram_gib"):
        return client
    devices = lambda: list_devices(args.breeze_server, args.state_dir)  # noqa: E731
    if args.motion_app:
        return HandedOff(client, server, devices, model=lambda: server.motion.settings.model)
    port = urlsplit(args.motion_url).port or 80
    return HandedOff(client, server, devices, lambda: port_program(port) in TUNNELS)


def start(server, args, motion_settings, mocap_settings):
    from motion.performer import Performer
    from mocap.installed import COMPONENT as MOCAP, OLDEST as OLDEST_MOCAP, Server as InstalledMocap
    from mocap.service import MocapService
    state_dir = server.state_dir
    motion_settings.follow(vars(args))
    installed = InstalledMotion(state_dir / paths.MOTION_RUN, lambda: server.component_store.payload(MOTION, OLDEST_MOTION),
                                model=lambda: motion_settings.model, weights=lambda id: server.component_store.payload(id),
                                warms=lambda: server.motion.client.warms()) \
        if args.motion_app else None
    server.motion = Performer(motion_settings, server.registry.publish_event,
                              lambda: server.characters.body(server.character), paths.rig_cache(state_dir),
                              offer=server.spatial.offer, stage=lambda: server.spatial.motion_stage(), trace=server._trace,
                              generation=server.spatial.generation,
                              titles=lambda: server.characters.motion_titles(server.character),
                              off=lambda: {} if server.spatial.chooser is None
                              else {key for key, on in server.spatial.chooser.switches.items() if not on},
                              durations=lambda: server.spatial.chooser.pack.durations if server.spatial.chooser else {},
                              tabled=server.characters.tabled_motions, installed=installed, changed=server.presence_feed.poke,
                              client=vram_handoff(server, args, HttpMotionProvider() if installed is None
                                                  else InstalledProvider(installed)))
    server.spatial.asked_acting = server.motion.acting
    if server.spatial.chooser is not None:
        server.spatial.chooser.walks = server.motion.walks(server.characters.body(server.character))
    server.spatial.director.favourite = server.motion.play_favourite

    def generate(on):
        server.motion.serve(None if not on else args.motion_url if installed is None else MOTION)
        if installed is not None:
            installed.recheck()
    server.on_switch["motion_generation"] = generate

    def component_ended(id, changed):
        server.feed.publish("components_changed", {"id": id, "changed": changed})
        engine = server.mocap.installed
        if id == MOCAP and changed and engine is not None and engine.payload() is not None:
            engine.start()  # the system compiles a new copy's models once, for half a minute on a Mac: not while the user waits
    server.component_store = ComponentStore(
        args.component_store or paths.local_support_dir(state_dir) / "components",
        on_end=component_ended,
        hf_source=lambda: saved_value(args.privacy_config, "voice_model_source"))
    for old in paths.OLD_MOTION_CACHES:  # an earlier version's, the second with clips of the user's videos
        shutil.rmtree(state_dir / old, ignore_errors=True)

    def follow_video(on):
        server.spatial.follow(on)
        server.presence_feed.poke()
    server.mocap = MocapService(mocap_settings,
                                lambda: server.characters.body(server.character), server.motion,
                                paths.rig_cache(state_dir),
                                service_url=args.mocap_url,
                                installed=InstalledMocap(state_dir / paths.MOCAP_RUN, lambda: server.component_store.payload(MOCAP, OLDEST_MOCAP))
                                if args.mocap_app else None,
                                hold=follow_video, changed=server.presence_feed.poke)

    def follow(on):
        if server.mocap.installed is not None:
            server.mocap.installed.recheck()
    server.on_switch["motion_capture"] = follow
