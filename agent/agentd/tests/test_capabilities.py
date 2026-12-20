import json
from pathlib import Path
import socket
import sys
import tempfile
from types import SimpleNamespace as NS
import unittest
from unittest.mock import patch

import httpx

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from infra.secrets import MemorySecrets
from models.capabilities import collect
from models.model_backends import ModelSettings


def no_network(*_, **__):
    raise AssertionError("network call during collect")


def models(provider="anthropic", has_key=True, error=None, chatgpt=None, llm_url="http://127.0.0.1:11434/v1"):
    backends = {p: {"has_key": has_key if p == provider else False} for p in ("anthropic", "openai", "compatible", "chatgpt")}
    public = {"provider": provider, "backends": backends, "error": error,
              "chatgpt": chatgpt or {"active": None, "pending": False, "error": None, "profiles": []}}
    return NS(public=lambda: public, llm_url=llm_url)


def server(**overrides):
    fields = dict(models=models(), mouth=object(), character_agent=None, voice_speed=None,
                  speech=object(), muted=False, _speech_failed=None, _tts_last=None, voice=voice(None),
                  consent=consent({"window_text": True, "page_text": False, "screenshots": False}))
    fields.update(overrides)
    return NS(**fields)


def voice(reason, state="unknown"):
    return NS(state=lambda: NS(state=state, reason=reason))


def consent(saved, started=None):
    started = saved if started is None else started
    return NS(capabilities=lambda: dict(started), snapshot=lambda: (dict(saved), 1))


def item(snapshot, name):
    entry = snapshot["items"][name]
    return entry["state"], entry["reason"]


class CollectTest(unittest.TestCase):
    def setUp(self):
        guards = [patch.object(httpx.Client, "send", no_network), patch.object(httpx.AsyncClient, "send", no_network),
                  patch.object(socket.socket, "connect", no_network)]
        for guard in guards:
            guard.start()
            self.addCleanup(guard.stop)

    def test_voice_slow_lists_the_devices_only_when_asked_to(self):
        asks = []

        def slow(list_now=False):
            asks.append(list_now)
            return True if list_now else None
        self.assertIsNone(collect(server())["voice_slow"])
        self.assertIsNone(collect(server(voice_speed=NS(slow=slow)))["voice_slow"])
        self.assertIs(collect(server(voice_speed=NS(slow=slow)), list_devices=True)["voice_slow"], True)
        self.assertEqual(asks, [False, True])

    def test_shares_follow_saved_consent(self):
        started = {"window_text": True, "page_text": True, "screenshots": True, "typed_text": True}
        snapshot = collect(server(consent=consent({**started, "window_text": False}, started)))
        self.assertEqual(item(snapshot, "share_window_text"), ("unavailable", "off"))
        self.assertEqual(item(snapshot, "share_page_text"), ("configured", None))

    @unittest.skipIf(sys.platform == "win32", "POSIX mode bits, uid or FIFO; on Windows the state directory's DACL protects these files")
    def test_real_settings_credential_permissions(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "model-settings.json"
            path.write_text(json.dumps(
                {"provider": "anthropic", "backends": {"anthropic": {"model": "m", "base_url": "https://api.anthropic.com", "api_key": "k"}}}), encoding="utf-8")
            path.chmod(0o644)
            real_models = ModelSettings(directory, MemorySecrets())
            fake = server(models=real_models)
            snapshot = collect(fake)
            self.assertEqual(item(snapshot, "generation"), ("degraded", "credential_permissions"))
            path.chmod(0o600)
            real_models.save({"provider": "anthropic", "model": "m", "api_key": "k"})
            snapshot = collect(fake)
            self.assertEqual(item(snapshot, "generation"), ("configured", None))


if __name__ == "__main__":
    unittest.main()
