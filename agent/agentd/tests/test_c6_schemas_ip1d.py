"""The real reply of each character, voice, speech, avatar and look route with a response schema fits it, on test_c6_fixtures'
seed or on the server each route's own tests set up. GET /characters/<id>/motion-groups is checked in test_motion_groups."""
from pathlib import Path
import subprocess
import sys
from types import SimpleNamespace
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import test_c6_fixtures as c6  # noqa: E402  (modules, so their tests are not collected again here)
import test_breeze_models as breeze_models  # noqa: E402
import test_capture as capture  # noqa: E402
import test_character_binding as binding  # noqa: E402
import test_playback_server as playback  # noqa: E402
import test_voice_base_gate as base_gate  # noqa: E402
import test_voice_diag as voice_diag  # noqa: E402
import test_voice_refs as voice_refs  # noqa: E402
import test_voice_test as voice_test  # noqa: E402
import test_voice_tuning as voice_tuning  # noqa: E402
from character_agent.harness import acp_agents, model_list  # noqa: E402
from infra.schema import problems  # noqa: E402

GSV_API = {"gpt_weights": "voice_a.ckpt", "sovits_weights": "voice_a.pth", "ref_audio_path": "ref.wav",
           "prompt_text": "你好", "prompt_lang": "zh"}


def borrowed(test, case):
    """An instance of another module's test case, set up as its own tests are, for its server and request helper."""
    other = case()
    other.setUp()
    test.addCleanup(other.doCleanups)
    test.addCleanup(other.tearDown)
    return other


class Case(unittest.TestCase):
    def fits(self, name, reply, status=200):
        """reply's body after checking (status, body) is status and the body fits schema name."""
        code, real = reply
        self.assertEqual(code, status, real)
        self.assertEqual([f"{path or '$'}: {what}" for path, what in problems(c6.schema(name), real)], [], name)
        return real


class SeededRoutesTest(Case):
    def setUp(self):
        self.seeded = borrowed(self, c6.C6SchemaTest)
        self.server = self.seeded.server

    def send(self, method, path, body=None):
        return self.seeded.send(method, path, c6.UI, body)

    def test_character_switch_routes(self):
        self.fits("character-set.json", self.send("POST", "/character", {"id": self.server.character}))
        prepared = self.fits("character-prepare.json", self.send("POST", "/character/prepare", {"id": "aster"}))
        self.fits("character-commit.json", self.send("POST", "/character/commit", {"switch_id": prepared["switch_id"]}))
        prepared = self.fits("character-prepare.json", self.send("POST", "/character/prepare", {"id": "cedar"}))
        self.fits("character-abort.json", self.send("POST", "/character/abort", {"switch_id": prepared["switch_id"]}))

    def test_character_state_routes(self):
        self.fits("character-state-switch.json", self.send("PUT", "/character/state/switch", {"affects_behavior": False}))
        self.fits("character-state.json", self.send("DELETE", "/character/state", {"character_id": self.server.character}))
        self.fits("character-state-forgotten.json", self.send("DELETE", f"/characters/{self.server.character}/state"))

    def test_avatar_greeting_and_looks_routes(self):
        self.fits("avatar-visibility.json", self.send("PUT", "/avatar/visibility", {"visible": False, "reason": "user_hide"}))
        self.fits("character-greeting.json", self.send("POST", "/character/greeting", {}), status=202)
        self.fits("avatar-looks-receipts.json", self.send("POST", "/avatar/looks/receipts", {
            "request_id": "5f2a9c01d3e4b678", "ok": True, "appearance": "mod_a", "values": {"coat": 1}}))

    def test_runtime_login_kernel_and_voice_reset_routes(self):
        self.fits("character-runtime.json", self.send("PUT", "/character/runtime", {"history_retention": "7d"}))
        self.fits("character-login.json", self.send("POST", "/character/login/cancel", {}))
        self.fits("voice-reset.json", self.send("POST", "/voice/reset"))
        listed = [model_list.row("gpt-5.2", "GPT-5.2", ["low", "medium", "high"], "medium", True)]
        with patch.object(model_list, "listing", return_value=listed):
            self.fits("character-models.json", self.send("GET", "/character/models?kernel=codex"))

    def test_acp_install_route(self):
        command = ["npm", "install", "-g", "@qwen-code/qwen-code@0.28.0"]
        ran = SimpleNamespace(run=lambda *a, **k: subprocess.CompletedProcess(command, 0, b"added 1 package\n"),
                              DEVNULL=subprocess.DEVNULL, PIPE=subprocess.PIPE, STDOUT=subprocess.STDOUT,
                              TimeoutExpired=subprocess.TimeoutExpired)
        with patch.object(acp_agents, "install_command", return_value=command), patch.object(acp_agents, "subprocess", ran):
            self.fits("character-acp-install.json", self.send("POST", "/character/acp/install", {"agent_id": "qwen-code"}))


class VoiceTuningRoutesTest(Case):
    def test_voice_and_breeze_routes(self):
        tuned = borrowed(self, voice_tuning.RouteCase)
        self.fits("character-voice-saved.json", tuned.request("PUT", "/characters/aster/voice",
                                                              {"tuning": voice_tuning.FULL, "gsv_api": GSV_API}))
        self.fits("character-voice.json", tuned.request("GET", "/characters/aster/voice"))
        self.fits("character-voice-breeze-saved.json", tuned.request("PUT", "/characters/aster/voice/breeze",
                                                                     {"tuning": voice_tuning.BREEZE}))
        self.fits("character-voice-breeze.json", tuned.request("GET", "/characters/aster/voice/breeze"))


class VoiceReferenceRoutesTest(Case):
    def test_list_add_and_delete(self):
        refs = borrowed(self, voice_refs.RoutesTest)
        self.fits("voice-references.json", refs.request("GET", "/characters/fixture/voice/references?language=zh"))
        clip = refs.clip("mine.wav", voice_refs.pcm16(voice_refs.samples(3, 24000), 24000))
        added = self.fits("voice-reference.json", refs.request(
            "POST", "/characters/fixture/voice/references", {"path": str(clip), "text": "用户的一段", "language": "zh"}),
            status=201)
        self.fits("voice-references.json", refs.request("GET", "/characters/fixture/voice/references?language=zh"))
        self.fits("character-voice-breeze-saved.json",
                  refs.request("DELETE", f"/characters/fixture/voice/references/{added['id']}"))


class VoiceModelRoutesTest(Case):
    def test_library_routes(self):
        library = borrowed(self, breeze_models.VoiceModelsRoutesTest)
        models = library.server.breeze_models
        self.fits("voice-models.json", library.request("GET", "/voice/models"))
        self.fits("voice-models.json", library.request("POST", "/voice/models/download", {"id": "q8_0"}))
        library.finish(models)
        self.fits("voice-models.json", library.request("POST", "/voice/models/cancel"))
        self.fits("voice-models-import.json", library.request(
            "POST", "/voice/models/import", {"path": str(library.gguf("a.gguf", breeze_models.DATA))}), status=202)
        library.finish(models)
        self.fits("voice-models.json", library.request("POST", "/voice/models/activate", {"id": "q8_0"}))
        self.fits("voice-models.json", library.request("DELETE", "/voice/models/q8_0"))


class VoiceBaseRoutesTest(Case):
    def test_base_routes(self):
        base = borrowed(self, base_gate.ServerBaseManageTest)
        self.fits("voice-base.json", base.request("GET", "/voice/base"))
        self.fits("voice-base.json", base.request("POST", "/voice/base/retry"))
        self.fits("voice-base.json", base.request("POST", "/voice/base/cancel"))
        self.fits("voice-base.json", base.request("POST", "/voice/base/import", {"folder": base.tmp.name}))
        self.fits("voice-base.json", base.request("DELETE", "/voice/base/old/v0"))
        self.fits("voice-base.json", base.request("DELETE", "/voice/base"))


class BindingRoutesTest(Case):
    def test_read_and_save(self):
        bound = borrowed(self, binding.BindingRoutesTest)
        self.fits("character-binding.json", bound.request("GET", "/characters/aster/binding"))
        self.fits("character-binding.json", bound.request("PUT", "/characters/aster/binding", {
            "motion": {"driver": "generated"}, "persona": {"overrides": {"identity": "测试用的画师。", "tone_rules": ["短句"]}}}))


class SpeechRoutesTest(Case):
    def test_playback_receipt_and_cancel(self):
        spoken = borrowed(self, playback.PlaybackCase)
        speech_id = spoken.spoken_line()
        self.fits("speech-playback.json", spoken.receipt(speech_id, "started"))
        self.fits("ok.json", spoken.request("POST", "/speech/cancel", {"reason": "client_cancel", "speech_id": speech_id}),
                  status=202)


class VoiceTestAndTokenRoutesTest(Case):
    def test_voice_test(self):
        typed = borrowed(self, voice_test.TypedTokenRouteTest)
        self.fits("voice-test-result.json", typed.request({}))

    @unittest.skipIf(sys.platform == "win32", "TtsCredential sets POSIX mode bits, as test_voice_diag's token tests skip")
    def test_voice_token(self):
        settings = borrowed(self, voice_diag.VoiceSettingsTest)
        self.fits("ok.json", settings.request("/voice/token", {"token": "api-token", "service": "tts_api"}))


class LookRouteTest(Case):
    def test_look_requests_the_focus_window(self):
        looking = borrowed(self, capture.CaptureServerTest)
        looking.start(share=True)
        looking.focus_code()
        requested = self.fits("look-capture.json", looking.post("/look", {}), status=202)
        self.assertTrue(looking.server.capture.cancel(requested["request_id"], "test_finished"))


if __name__ == "__main__":
    unittest.main()
