#!/usr/bin/env python3
"""A connection's first line must carry the per-process token."""
import argparse
import asyncio
from contextlib import suppress
import hmac
import json
import logging
import os
from pathlib import Path
import secrets
import sys
import threading

if __package__ in (None, ""):
    sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from infra.fault import slip
from infra.mcp_stdio import Later, serve_stdio
from infra.platform import connect_ipc, serve_ipc

BRIDGE = Path(__file__).resolve()
MAX_FRAME = 40 * 1024 * 1024


def error_result(text):
    return {"isError": True, "content": [{"type": "text", "text": text}]}


class BridgeServer:
    def __init__(self, tools, call):
        self.tools, self.call = tools, call
        self.token = secrets.token_hex(32)
        self.server = self.address = None

    async def start(self, prefix):
        self.server, self.address = await serve_ipc(self.connection, prefix, limit=MAX_FRAME)

    def command(self):
        return sys.executable, ["-I", "-B", "-X", "utf8", str(BRIDGE), "--endpoint", self.address, "--token", self.token]

    def close(self):
        if self.server:
            self.server.close()

    async def connection(self, reader, writer):
        lock = asyncio.Lock()
        tasks = set()

        async def reply(message):
            async with lock:
                writer.write(json.dumps(message, ensure_ascii=False, allow_nan=False).encode() + b"\n")
                await writer.drain()

        async def call(request):
            try:
                await reply({"id": request["id"], "result": await self.call(request["name"], request["arguments"])})
            except Exception as error:
                logging.getLogger(__name__).info("tool call failed: %s", type(error).__name__, extra=slip(error))
                try:
                    await reply({"id": request["id"], "result": error_result("tool_failed")})
                except Exception:
                    # Without a reply the bridge's call would wait forever; the closed connection ends it.
                    writer.close()

        try:
            hello = json.loads(await reader.readline())
            token = hello.get("token") if isinstance(hello, dict) else None
            if not isinstance(token, str) or not hmac.compare_digest(token.encode(), self.token.encode()):
                await reply({"ok": False})
                return
            await reply({"ok": True, "tools": self.tools})
            while line := await reader.readline():
                task = asyncio.create_task(call(json.loads(line)))
                tasks.add(task)
                task.add_done_callback(tasks.discard)
        except (ValueError, OSError):
            pass
        finally:
            for task in list(tasks):
                task.cancel()
            writer.close()


class Upstream:

    def __init__(self, address, token):
        self.connection = connect_ipc(address)
        self.lock = threading.Condition()
        self.waiting = {}
        self.next_id = 0
        self.closed = self.writing = False
        try:
            self.send({"token": token})
            reply = json.loads(self.connection.readline(MAX_FRAME + 1))
            if reply["ok"] is not True:
                raise PermissionError("token rejected")
            self.tools = reply["tools"]
            threading.Thread(target=self.read, daemon=True).start()
        except BaseException:
            self._close()
            raise

    def send(self, message):
        raw = json.dumps(message, ensure_ascii=False, allow_nan=False).encode() + b"\n"
        with self.lock:
            self.lock.wait_for(lambda: self.closed or not self.writing)
            if self.closed:
                raise BrokenPipeError
            self.writing = True
        try:
            self.connection.write(raw)
        finally:
            with self.lock:
                self.writing = False
                self.lock.notify()

    def _close(self):
        with self.lock:
            if self.closed:
                return
            self.closed = True
            self.lock.notify_all()
            for event, _ in self.waiting.values():
                event.set()
            # Wake pending calls first. A Windows pipe handle must outlive its outstanding write.
            self.lock.wait_for(lambda: not self.writing)
        with suppress(OSError):  # A close error must not replace the failure that ended the connection.
            self.connection.close()

    def read(self):
        try:
            while line := self.connection.readline(MAX_FRAME + 1):
                message = json.loads(line)
                with self.lock:
                    slot = self.waiting.get(message["id"])
                if slot:
                    slot[1].append(message["result"])
                    slot[0].set()
        except (OSError, ValueError):
            pass
        finally:
            self._close()

    def call(self, name, arguments):
        event, box = threading.Event(), []
        with self.lock:
            if self.closed:
                return error_result("agentic_complex_runner_unavailable")
            self.next_id += 1
            call_id = self.next_id
            self.waiting[call_id] = (event, box)
        try:
            self.send({"id": call_id, "name": name, "arguments": arguments})
            event.wait()
        except OSError:
            pass
        finally:
            with self.lock:
                self.waiting.pop(call_id, None)
        return box[0] if box else error_result("agentic_complex_runner_unavailable")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--endpoint", required=True)
    parser.add_argument("--token", required=True)
    args = parser.parse_args()
    # The agent starts this in the runner's workspace; as a working directory it would keep Windows from removing it.
    os.chdir(BRIDGE.parent)
    try:
        upstream = Upstream(args.endpoint, args.token)
    except (OSError, ValueError) as error:
        sys.exit(f"MCP bridge refused: {error}")

    serve_stdio(sys.stdin.buffer, sys.stdout, "agentic_complex", upstream.tools,
                lambda name, arguments: Later(lambda: upstream.call(name, arguments)), MAX_FRAME)


if __name__ == "__main__":
    main()
