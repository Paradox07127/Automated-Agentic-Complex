"""What a Codex run leaves on disk."""
import asyncio
import json
from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import AsyncMock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from character_agent.harness import codex_runner

WIRE = {"auth_mode": "api_key", "api_key": "", "base_url": "https://api.openai.com/v1", "tool_timeout": 210.0}


class CodexLogDatabaseTests(unittest.IsolatedAsyncioTestCase):
    DATABASE = ("logs_2.sqlite", "logs_2.sqlite-wal", "logs_2.sqlite-shm")

    async def test_log_database_lives_only_as_long_as_the_runner_process(self):
        subject = codex_runner.CodexRunner()
        with tempfile.TemporaryDirectory() as directory:
            logs = Path(directory) / "logs"
            logs.mkdir()
            for name in self.DATABASE + ("keep.txt",):
                (logs / name).write_text("turn content", encoding="utf-8")
            seen = {}

            async def start():
                seen["at_launch"] = sorted(path.name for path in logs.iterdir())
                (logs / "logs_2.sqlite").write_text("tool result", encoding="utf-8")

            async def disconnect():
                seen["at_exit"] = (logs / "logs_2.sqlite").exists()

            client = SimpleNamespace(start=AsyncMock(side_effect=start), write=AsyncMock(),
                                     disconnect=AsyncMock(side_effect=disconnect), proc=SimpleNamespace(pid=4343),
                                     request=AsyncMock(side_effect=lambda method, params: {
                                         "initialize": {}, "config/read": {"config": {}},
                                         "thread/start": {"thread": {"id": "thread-1"}}}[method]))
            subject.read = lambda loop: None
            subject.queue.put_nowait({"type": "init", "tools": [], "system_prompt": "", "config": {
                "state_dir": directory, "model": "gpt-6.1-sol", "cli_path": sys.executable, **WIRE}})
            subject.queue.put_nowait({"type": "close"})
            stdout = SimpleNamespace(buffer=SimpleNamespace(write=lambda raw: None, flush=lambda: None))
            with patch.object(codex_runner.sys, "stdout", stdout), \
                    patch.object(codex_runner, "AppServer", return_value=client), \
                    patch.object(subject, "_command", AsyncMock(side_effect=["codex-cli 0.166.0",
                        json.dumps({"models": [{"slug": "gpt-6.1-sol"}]}), "[]"])):
                await asyncio.wait_for(subject.main(), 5)
            self.assertEqual(seen["at_launch"], ["keep.txt"])
            self.assertTrue(seen["at_exit"])
            self.assertEqual(sorted(path.name for path in logs.iterdir()), ["keep.txt"])
