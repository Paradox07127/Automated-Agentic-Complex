"""tool_bridge over infra.platform's private IPC endpoint: a unix socket on POSIX, a named pipe on Windows."""
import asyncio
import ctypes
import json
import os
from pathlib import Path
import queue
import stat
import subprocess
import sys
import threading
from types import SimpleNamespace
import unittest
from unittest.mock import patch


AGENTD = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(AGENTD))
from character_agent.harness.tool_bridge import BridgeServer, Upstream  # noqa: E402
from infra.platform import serve_ipc  # noqa: E402

TOOLS = [{"name": "fixture_read", "description": "Read a fixture", "inputSchema": {"type": "object"}}]


def endpoint_exists(endpoint):
    """A unix socket's private directory, or a named pipe listed under \\\\.\\pipe\\."""
    if sys.platform == "win32":
        return Path(endpoint).name in os.listdir("\\\\.\\pipe\\")
    return Path(endpoint).parent.is_dir()


def pipe_dacl(handle):
    advapi32 = ctypes.WinDLL("advapi32", use_last_error=True)
    dacl, descriptor, text = ctypes.c_void_p(), ctypes.c_void_p(), ctypes.c_wchar_p()
    # SE_KERNEL_OBJECT, DACL_SECURITY_INFORMATION
    advapi32.GetSecurityInfo.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_ulong, ctypes.c_void_p,
                                         ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p]
    error = advapi32.GetSecurityInfo(handle, 6, 4, None, None, ctypes.byref(dacl), None, ctypes.byref(descriptor))
    if error:
        raise ctypes.WinError(error)
    advapi32.ConvertSecurityDescriptorToStringSecurityDescriptorW.argtypes = [
        ctypes.c_void_p, ctypes.c_ulong, ctypes.c_ulong, ctypes.c_void_p, ctypes.c_void_p]
    if not advapi32.ConvertSecurityDescriptorToStringSecurityDescriptorW(descriptor, 1, 4, ctypes.byref(text), None):
        raise ctypes.WinError(ctypes.get_last_error())
    return text.value


class IpcTests(unittest.TestCase):
    def test_endpoint_is_private_and_gone_after_close(self):
        async def ignore(reader, writer):
            writer.close()

        async def main():
            server, address = await serve_ipc(ignore, "eftest-")
            try:
                self.assertTrue(endpoint_exists(address))
                if sys.platform == "win32":
                    from infra.platform.windows import _user_sid
                    self.assertTrue(address.startswith("\\\\.\\pipe\\eftest-"), address)
                    self.assertEqual(pipe_dacl(server._pipe.handle), f"D:P(A;;FA;;;{_user_sid()})")
                else:
                    self.assertLess(len(os.fsencode(address)), 104)  # the macOS unix socket path limit
                    self.assertTrue(Path(address).parent.name.startswith("eftest-"))
                    self.assertEqual(stat.S_IMODE(Path(address).parent.stat().st_mode), 0o700)
            finally:
                server.close()
            return address

        self.assertFalse(endpoint_exists(asyncio.run(main())))


class BridgeTests(unittest.TestCase):
    def test_disconnect_returns_a_queued_call_without_sending_it_after_a_blocked_write(self):
        incoming, answers = queue.Queue(), queue.Queue()
        incoming.put(b'{"ok":true,"tools":[]}')
        writing, queued, release, closed = (threading.Event() for _ in range(4))
        sent = []

        def write(data):
            if name := json.loads(data).get("name"):
                sent.append(name)
                writing.set()
                release.wait(5)

        pipe = SimpleNamespace(write=write, readline=lambda _: incoming.get(timeout=5), close=closed.set)
        with patch("character_agent.harness.tool_bridge.connect_ipc", return_value=pipe):
            client = Upstream("fixture", "fixture")

        def call(name):
            if name == "second":
                queued.set()
            answers.put((name, client.call(name, {})))

        threading.Thread(target=call, args=("first",), daemon=True).start()
        self.assertTrue(writing.wait(2))
        threading.Thread(target=call, args=("second",), daemon=True).start()
        self.assertTrue(queued.wait(2))
        incoming.put(b"")
        try:
            name, result = answers.get(timeout=2)
            self.assertEqual((name, result["isError"], closed.is_set()), ("second", True, False))
        finally:
            release.set()
        self.assertTrue(closed.wait(2))
        self.assertEqual(answers.get(timeout=2)[0], "first")
        self.assertEqual(sent, ["first"])

    def run_bridge(self, client, call=None):
        """Starts a BridgeServer, runs client(server) in a thread and returns what it returns."""
        async def answer(name, arguments):
            return {"content": [{"type": "text", "text": f"{name}:{json.dumps(arguments, ensure_ascii=False)}"}]}

        async def main():
            server = BridgeServer(TOOLS, call or answer)
            await server.start("eftest-")
            try:
                return await asyncio.wait_for(asyncio.to_thread(client, server), 20)
            finally:
                server.close()

        return asyncio.run(main())

    def test_wrong_token_is_refused_and_the_right_one_gets_the_tools(self):
        def client(server):
            with self.assertRaises(PermissionError):
                Upstream(server.address, "wrong")
            return Upstream(server.address, server.token).tools

        self.assertEqual(self.run_bridge(client), TOOLS)

    def test_stdio_mcp_process_lists_and_calls_the_runner_tools(self):
        def client(server):
            command, args = server.command()
            mcp = b"".join(json.dumps(m).encode() + b"\n" for m in (
                {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}},
                {"jsonrpc": "2.0", "id": 2, "method": "tools/list"},
                {"jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": {"name": "fixture_read",
                                                                                "arguments": {"path": "ü"}}}))
            with subprocess.Popen([command, *args], stdin=subprocess.PIPE, stdout=subprocess.PIPE) as proc:
                proc.stdin.write(mcp)
                proc.stdin.flush()
                replies = {}
                while len(replies) < 3:
                    message = json.loads(proc.stdout.readline())
                    replies[message["id"]] = message["result"]
                proc.stdin.close()
                proc.wait(10)
                return replies

        replies = self.run_bridge(client)
        self.assertEqual(replies[1]["serverInfo"]["name"], "agentic_complex")
        self.assertEqual(replies[2]["tools"], TOOLS)
        self.assertEqual(replies[3]["content"], [{"type": "text", "text": 'fixture_read:{"path": "ü"}'}])
