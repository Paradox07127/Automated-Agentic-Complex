"""Local motion generation shares a small graphics card with her voice."""
from contextlib import contextmanager
from pathlib import Path
import socket
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import MagicMock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from components.service import Status  # noqa: E402
from daemon import start_motion  # noqa: E402
from daemon.start_motion import HandedOff  # noqa: E402
from infra import plugins  # noqa: E402
from infra.platform import port_program  # noqa: E402
from infra.service_http import ServiceError  # noqa: E402
from voice.providers.breeze_cpp_proc import Device  # noqa: E402
from voice.providers.local_proc import READY, STOPPED, Supervisor  # noqa: E402
from voice.tuning import EMPTY  # noqa: E402
from voice.voice_provider import EngineVoice  # noqa: E402
from support import enable_plugins, speech_relay  # noqa: E402


class WarmupTest(unittest.TestCase):
    def test_a_new_engine_waits_for_visibility_but_can_be_asked_to_speak(self):
        from daemon import start_voice
        server = MagicMock(character="aster", muted=False, character_voice_enabled=True)
        server.avatar = {"visible": False}
        server.bindings.voice_provider = "breeze_cpp"
        server.bindings.voice.return_value = ("voice", "zh")
        server.voice_tuning.get.return_value = EMPTY
        engine = MagicMock(provider="breeze_cpp", wire_provider="local-breeze")
        engine.health.return_value = False, "engine_stopped"
        voice = EngineVoice(speech_relay(None, 1, engine=lambda _: engine), processes=MagicMock())
        with patch.object(start_voice, "make_provider", return_value=voice), patch("threading.Thread"):
            start_voice.use_voice(server, None, "aster")
        with patch("voice.voice_provider.synthesized", return_value={"ok": True}) as synthesize:
            voice._probe()
            synthesize.assert_not_called()
            voice.wake()
            voice.processes.start.assert_called_once()
            server.avatar = {"visible": True}
            voice._probe()
            synthesize.assert_called_once()


class Engine(Supervisor):
    def _run(self, procs, ready_at):
        self._watch(procs, ready_at, "http://engine")


class HandedOffTest(unittest.TestCase):
    def setUp(self):
        enable_plugins(self, "motion_generation")

    def voice(self, server):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        engine = Engine(Path(directory.name), Status(STOPPED, None, None, None, None, None), lambda: None)
        engine.held = lambda: server.motion_holds > 0
        self.addCleanup(engine.close)
        return SimpleNamespace(processes=engine)

    def test_a_line_that_begins_as_a_motion_ends_has_the_stopped_engine_started_again(self):
        server = SimpleNamespace(motion_holds=0)
        engine = self.voice(server).processes
        engine.start()
        self.assertIsNotNone(engine.wait_for(lambda s: s.state == "ready", 5))
        with engine._cond:  # the watcher has not looked yet
            for server.motion_holds in (1, 0):
                engine.recheck()
            engine.stream(1)
        self.assertIsNotNone(engine.wait_for(lambda s: s.state == "ready", 5))
        engine.stream(-1)

    def test_no_motion_is_generated_while_she_speaks_and_her_voice_waits_for_one_that_is(self):
        calls, speaking = [], True

        @contextmanager
        def pause():
            calls.append("unload")
            yield
        recheck = lambda: calls.append("go on")  # noqa: E731
        server = SimpleNamespace(voice=SimpleNamespace(processes=SimpleNamespace(pause=pause, recheck=recheck)),
                                 voice_kind="breeze_cpp", speaking=lambda: speaking, motion_holds=0)
        client = SimpleNamespace(generate=lambda: calls.append("generate"))
        handed = HandedOff(client, server, lambda: [Device("GPU", "Vulkan0", "RTX 3070", 7.0, 8.0)])
        with self.assertRaisesRegex(ServiceError, "busy"):
            handed.generate()
        self.assertEqual(calls, [])
        speaking = False
        handed.generate()
        self.assertEqual(calls, ["unload", "generate", "go on"])
        calls.clear()
        speaking = handed.tunnelled = lambda: True
        handed.generate()
        self.assertEqual(calls, ["generate"], "a service on another computer needs no room here")

    def test_the_service_the_app_installed_shares_the_card_as_one_at_an_address_of_this_computer_does(self):
        args = dict(breeze_server="breeze-server", state_dir="state")
        with patch.object(start_motion, "MODEL_MEMORY", "win_vram_gib"):
            for app, url, shares in ((True, None, True), (False, "http://127.0.0.1:9", True), (False, "https://far.example", False)):
                client = start_motion.vram_handoff(None, SimpleNamespace(motion_app=app, motion_url=url, **args), "client")
                self.assertEqual(isinstance(client, HandedOff), shares, (app, url))

    def test_the_motion_model_is_loaded_ahead_only_while_her_engine_leaves_the_card_free(self):
        loaded = []
        server = SimpleNamespace(bindings=SimpleNamespace(voice_provider="breeze_cpp"))
        handed = HandedOff(SimpleNamespace(warm=loaded.append), server, list)
        self.assertFalse(handed.warms())
        handed.warm("while Breeze speaks")
        server.bindings.voice_provider = "openai_speech"
        self.assertTrue(handed.warms())
        handed.warm("after another engine took over")
        self.assertEqual(loaded, ["after another engine took over"])

    def test_a_voice_rebuilt_while_a_motion_is_made_waits_for_it_too(self):
        engine = lambda: self.voice(server)  # noqa: E731
        server = SimpleNamespace(voice=None, voice_kind="breeze_cpp", speaking=lambda: False, motion_holds=0)
        server.voice = engine()

        def generate():
            old, server.voice = server.voice, engine()
            old.processes.close()
            server.voice.processes.start()
            return server.voice.processes.wait_for(lambda status: status.state != STOPPED, 0.2)
        handed = HandedOff(SimpleNamespace(generate=generate), server,
                           lambda: [Device("GPU", "Vulkan0", "RTX 3070", 7.0, 8.0)])
        self.assertIsNone(handed.generate())
        self.assertIsNotNone(server.voice.processes.wait_for(lambda status: status.state == READY, 5))

    def test_her_voice_leaves_the_card_only_for_a_motion_asked_while_the_feature_is_on(self):
        speaking, made = False, []
        server = SimpleNamespace(voice=None, voice_kind="breeze_cpp", speaking=lambda: speaking, motion_holds=0)
        server.voice = self.voice(server)
        engine = server.voice.processes
        in_state = lambda state: engine.wait_for(lambda status: status.state == state, 5)  # noqa: E731

        def generate():
            made.append(engine.status().state)
            plugins.resolved["motion_generation"] = False  # the user switches it off meanwhile
            engine.start()
            self.assertIsNone(engine.wait_for(lambda status: status.state != STOPPED, 0.1), "the card is still taken")
        handed = HandedOff(SimpleNamespace(generate=generate), server,
                           lambda: [Device("GPU", "Vulkan0", "RTX 3070", 7.0, 8.0)])
        engine.start()
        self.assertIsNotNone(in_state(READY))
        speaking = True
        with self.assertRaisesRegex(ServiceError, "busy"):
            handed.generate()
        speaking = False
        handed.generate()
        self.assertIsNotNone(in_state(READY), "her line that came meanwhile")
        thread = engine._thread
        with self.assertRaisesRegex(ServiceError, "plugin_off"):
            handed.generate()
        self.assertIs(engine._thread, thread, "nothing was made, so her voice stays loaded")
        plugins.resolved["motion_generation"] = True
        handed.generate()
        self.assertEqual(made, [STOPPED, STOPPED])

    @unittest.skipUnless(sys.platform == "win32", "only Windows shares a graphics card")
    def test_the_program_behind_a_port_of_this_computer_is_read(self):
        with socket.create_server(("127.0.0.1", 0)) as listener:
            port = listener.getsockname()[1]
            self.assertEqual(port_program(port), Path(sys.executable).name.lower())
        self.assertIsNone(port_program(port))
