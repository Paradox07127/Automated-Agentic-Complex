"""The local voice stops its processes while muted, and a video-memory hand-off gives the voice back by itself."""
from argparse import Namespace
from pathlib import Path
import shutil
import sys
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import support  # noqa: E402
from voice import voice_provider  # noqa: E402
from voice.base_model import State  # noqa: E402
from voice.providers.breeze_cpp_proc import Device  # noqa: E402
from voice.providers.gsv_cpp import GsvCppEngine  # noqa: E402
from voice.voice_provider import make_provider  # noqa: E402


class Processes:
    """A GsvCppProcesses double that counts start() and stop(), close() as a stop."""
    IDLE_S = 600.0

    def __init__(self, *args, **kwargs):
        self.starts = self.stops = 0
        self.stopping = lambda: None  # runs while a stop() is under way

    def start(self):
        self.starts += 1

    def stop(self):
        self.stopping()
        self.stops += 1

    close = stop

    def status(self):
        return Namespace(state="ready" if self.starts > self.stops else "stopped")


class LocalVoiceTest(unittest.TestCase):
    def test_a_muted_voice_runs_no_processes_until_it_is_unmuted(self):
        tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, tmp, True)
        base = Namespace(root=tmp / "base", state=lambda: State("ready"))
        args = Namespace(tts_url=None, gsv_server="/opt/gsv_server", gsv_sidecar_python="/opt/python3",
                         gsv_sidecar_script="/opt/text_sidecar.py", state_dir=str(tmp / "state"), gsv_variant="v5turbo")
        bindings = Namespace(voice_provider="gsv_cpp", voice=lambda c: ("voice_a", "zh"), package=lambda c: c,
                             repository=Namespace(catalog=tmp / "library" / "current.json",
                                                  package=lambda c: Namespace(voice_references={"zh": [{}]})))
        warm = self.enterContext(mock.patch.object(GsvCppEngine, "warm"))
        with mock.patch.object(voice_provider, "BaseModel", lambda root, manifest, hf_source: base), \
                mock.patch.object(voice_provider, "GsvCppProcesses", Processes):
            voice = make_provider(args, bindings, "aster", 7, None, muted=True)
        self.addCleanup(voice.close)
        self.assertEqual((voice.processes.starts, warm.called), (0, False))
        voice.set_muted(False)
        support.until(self, lambda: voice.processes.starts == 1)
        voice.set_muted(True)
        support.until(self, lambda: voice.processes.stops == 1)
        voice.set_muted(False)
        support.until(self, lambda: voice.processes.starts == 2)


    def test_a_preview_while_muted_leaves_no_process_running(self):
        processes = Processes()
        processes.IDLE_S = 0.02
        engine = Namespace(wire_provider="local-breeze")
        voice = voice_provider.EngineVoice(Namespace(engine=engine, cancel=mock.Mock()), processes=processes, muted=True)
        self.addCleanup(voice.close)

        def stream():
            engine.on_activity(True)
            processes.start()

        stream()
        processes.stopping = lambda: (setattr(processes, "stopping", lambda: None), stream())
        engine.on_activity(False)
        # The second line came during the stop, so it is given a process again.
        support.until(self, lambda: (processes.starts, processes.stops) == (3, 1))
        engine.on_activity(False)
        support.until(self, lambda: processes.stops == 2)


class VramHandoffTest(unittest.TestCase):
    def test_a_hold_ends_by_itself_after_its_limit(self):
        voice = Namespace(unload=mock.Mock(return_value=True), load=mock.Mock())
        handoff = voice_provider.VramHandoff(lambda: voice, lambda: [Device("GPU", "Vulkan0", "RTX 3070", 7.0, 8.0)],
                                             lambda: True)
        handoff.hold(0.05)
        support.until(self, lambda: voice.load.called)
        self.assertFalse(handoff.unloaded())


if __name__ == "__main__":
    unittest.main()
