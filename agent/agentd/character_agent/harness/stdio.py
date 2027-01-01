"""Child processes that speak JSON lines, all of them on one asyncio thread of agentd."""
import asyncio
import json
import logging
import threading
from urllib.parse import urlsplit
import webbrowser

from infra.fault import slip
from infra.platform import cli_command, new_group_options, release_group, signal_group, track_group

from .transport import MAX_FRAME, record_frame

STDERR_WAIT = 2.0  # seconds: a program the ended child left behind may hold its stderr open
_loop = None
_loop_lock = threading.Lock()


def on_loop(coroutine):
    """Runs coroutine on the engines' loop, which must never wait for a caller. Returns a concurrent Future."""
    global _loop
    with _loop_lock:
        if _loop is None:
            _loop = asyncio.new_event_loop()
            threading.Thread(target=_loop.run_forever, name="engines", daemon=True).start()
    return asyncio.run_coroutine_threadsafe(coroutine, _loop)


async def open_page(url):
    """Opens the page an MCP server asks the user to visit; whether a browser took it."""
    return urlsplit(url).scheme in ("http", "https") and await asyncio.to_thread(webbrowser.open, url)


class RunnerFailure(Exception):
    pass


class RpcError(RunnerFailure):
    def __init__(self, code, error):
        super().__init__(code)
        self.error, self.detail = error, error.get("message") or ""


class ChildProtocol(asyncio.subprocess.SubprocessStreamProtocol):
    def process_exited(self):
        # Let queued reads deliver the last frames, then stop waiting for stdout inherited by a helper.
        asyncio.get_running_loop().call_soon(self._transport.get_pipe_transport(1).close)
        super().process_exited()


class StdioChild:
    UNAVAILABLE = EXITED = INVALID = TOO_LARGE = TIMEOUT = None

    def __init__(self, argv, env, cwd, on_exit=lambda failure: None, *, stderr_tail=0,
                 line_limit=MAX_FRAME):
        """stderr_tail: bytes kept of the end of its stderr. line_limit: bytes of one line of its output."""
        self.argv, self.env, self.cwd, self.on_exit = argv, env, cwd, on_exit
        self.stderr_tail, self.line_limit = stderr_tail, line_limit
        self.proc = None
        self.pending = {}
        self.next_id = 0
        self.reader = self.stderr_reader = None
        self.stderr = bytearray()
        self.closed = None
        self.released = False
        self.handlers = set()
        self.write_lock, self.ending = asyncio.Lock(), asyncio.Lock()

    async def start(self):
        pipe, loop = asyncio.subprocess.PIPE, asyncio.get_running_loop()
        protocol = ChildProtocol(limit=self.line_limit, loop=loop)
        try:
            # create_subprocess_exec would quote again the finished line cli_command gives for a .cmd program on Windows.
            transport = await loop._make_subprocess_transport(protocol, cli_command(self.argv), False, pipe, pipe,
                pipe if self.stderr_tail else asyncio.subprocess.DEVNULL, 0, cwd=self.cwd, env=self.env, **new_group_options())
        except OSError as error:
            raise RunnerFailure(self.UNAVAILABLE) from error
        self.proc = asyncio.subprocess.Process(transport, protocol, loop)
        track_group(self.proc)
        self.reader = asyncio.create_task(self.read())
        if self.stderr_tail:
            self.stderr_reader = asyncio.create_task(self.read_stderr())

    async def read_stderr(self):
        while chunk := await self.proc.stderr.read(4096):
            self.stderr += chunk
            del self.stderr[:-self.stderr_tail]

    async def write(self, message):
        if self.closed:
            raise RunnerFailure(self.closed)
        raw = json.dumps(message, ensure_ascii=False, allow_nan=False).encode("utf-8", "backslashreplace") + b"\n"
        if len(raw) > MAX_FRAME:
            raise RunnerFailure(self.TOO_LARGE)
        async with self.write_lock:
            record_frame("out", self, self.proc, message)
            try:
                self.proc.stdin.write(raw)
                await self.proc.stdin.drain()
            except (BrokenPipeError, ConnectionResetError):
                raise RunnerFailure(self.EXITED) from None

    async def ask(self, key, message, timeout):
        future = self.pending[key] = asyncio.get_running_loop().create_future()
        try:
            async with asyncio.timeout(timeout):
                await self.write(message)
                return await future
        except asyncio.TimeoutError:
            raise RunnerFailure(self.TIMEOUT) from None
        finally:
            self.pending.pop(key, None)

    def serve(self, coroutine):
        """Answers a request of the child beside what it goes on to say."""
        task = asyncio.create_task(coroutine)
        self.handlers.add(task)
        task.add_done_callback(self.handlers.discard)
        return task

    async def read(self):
        failure = self.EXITED
        try:
            while raw := await self.proc.stdout.readline():
                try:
                    message = json.loads(raw)
                except ValueError:
                    continue
                if not isinstance(message, dict):
                    continue
                record_frame("in", self, self.proc, message)
                self.dispatch(message)
        except Exception as error:  # an engine that breaks the protocol ends its own session, never the loop
            logging.getLogger(__name__).info("engine message not read: %s", type(error).__name__, extra=slip(error))
            failure = self.INVALID
        finally:
            self.closed = self.closed or failure
            for future in self.pending.values():
                if not future.done():
                    future.set_exception(RunnerFailure(failure))
            self.on_exit(failure)

    def signal(self, force=False):
        try:
            signal_group(self.proc, force)
        except (ProcessLookupError, PermissionError):  # Darwin's EPERM: only exiting members are left
            pass

    async def exited(self, seconds):
        """proc.wait() also waits for the pipes, which a descendant may hold open, so the exit is read from returncode."""
        deadline = asyncio.get_running_loop().time() + seconds
        while self.proc.returncode is None and asyncio.get_running_loop().time() < deadline:
            await asyncio.sleep(.05)
        return self.proc.returncode is not None

    async def disconnect(self, patience=1, grace=2):
        """patience, grace: seconds it has to end by itself, then after a signal, before its whole tree is killed."""
        async with self.ending:
            if self.proc is None or self.released:
                return
            for task in list(self.handlers):
                task.cancel()
            self.proc.stdin.close()
            if not (patience and await self.exited(patience)):
                self.signal()
                if not await self.exited(grace):
                    self.signal(force=True)
                    await self.exited(2)
            # What the child started, such as its MCP servers, may outlive it.
            self.signal(force=True)
            release_group(self.proc)
            self.released = True
            if self.stderr_reader:
                await asyncio.wait({self.stderr_reader}, timeout=STDERR_WAIT)
                self.stderr_reader.cancel()
            self.proc._transport.close()
            self.reader.cancel()


async def refuse(*_request):
    raise RunnerFailure("not_answered")


class JsonRpcChild(StdioChild):
    REFUSAL = REJECTED = None

    def __init__(self, argv, env, cwd, on_request, on_notification, *args, **options):
        super().__init__(argv, env, cwd, *args, **options)
        self.on_request, self.on_notification = on_request, on_notification

    def error_code(self, _error):
        return self.REJECTED

    async def request(self, method, params, timeout=30):
        self.next_id += 1
        return await self.ask(self.next_id, {"id": self.next_id, "method": method, "params": params}, timeout)

    def dispatch(self, message):
        if "method" in message and "id" in message:
            self.serve(self.answer(message))
        elif "method" in message:
            self.on_notification(message["method"], message.get("params") or {})
        elif (future := self.pending.get(message.get("id"))) and not future.done():
            if "error" in message:
                future.set_exception(RpcError(self.error_code(message["error"]), message["error"]))
            else:
                future.set_result(message.get("result") or {})

    async def answer(self, message):
        try:
            result = await self.on_request(message["method"], message.get("params") or {})
            await self.write({"id": message["id"], "result": result})
        except Exception as error:
            logging.getLogger(__name__).info("request not answered: %s", type(error).__name__, extra=slip(error))
            try:
                await self.write({"id": message["id"], "error": {"code": -32601, "message": self.REFUSAL}})
            except RunnerFailure:
                pass
