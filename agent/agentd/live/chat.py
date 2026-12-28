"""Collaboration on a signed-in account or the chat's engine, behind the Responses stream. Never persist media."""
from collections import deque
import json
import logging
import queue
import secrets
import threading
import time

from character_agent.harness import acp_agents, deepseek
from character_agent.harness.transport import HarnessError
from character_agent.services.semantic import failure_code, structured
from live import stream
from live.provider import CLOUD, ProviderError, TERRA
from live.router import CHAT_JUDGE_SECONDS, Router

LOG = logging.getLogger(__name__)
ROUTER_BUDGET = 12  # seconds; each question starts a run of the engine, where a WebSocket stands open
LIMITED = 3  # seconds before a run the rate limit holds is asked anew: at once it is refused again, and Codex itself waits 17-43 s
CLAUDE = "claude/"  # before a Claude model in the setting; a ChatGPT one stands alone
KEY = "key/"  # before a model that an OpenAI key serves
SONNET = "sonnet"
PI_PLAN = "pi_chatgpt_plan"  # engine.account of the ChatGPT sign-in that Pi carries
ACCOUNTS = {"claude": "claude", "chatgpt": "codex"}  # account -> the engine that runs on it
BARE = "\nWrite no code fences and nothing around the JSON."
AS_JSON = "\nThere is no function to call here: write the arguments of `{name}` as one JSON object. Its schema: {schema}"
UNUSABLE = ("auth_expired", "access_denied", "model_unavailable", "model_images_unavailable", "model_tools_unsupported",
            "model_catalog_not_verified")
CODES = {"quota_exhausted": "insufficient_quota", "rate_limited": "rate_limit_exceeded",
         **dict.fromkeys((*UNUSABLE, "chat_unavailable"), "chat_unavailable")}


def usable(engine):
    return engine.capability()["state"] == "configured" and _checked(engine) is not None


def serving(engine, key, picked, wait=False):
    """(who serves the collaboration, its model) for the picked model, "" the best one there is: claude or chatgpt, a signed-in account; key, an
    OpenAI key, where it was picked or no account serves; chat, the chat's own engine, which no pick names. None when nothing does.
    engine None: no character agent runs. wait: for the first answer of the sign-in probes, so that no key is taken for an account."""
    account = (lambda backend: engine.plan_config(backend, wait)) if engine else lambda backend: None
    if picked.startswith(KEY):
        name = picked.removeprefix(KEY)
        return ("key", name) if name in CLOUD and key() else None
    if picked.startswith(CLAUDE):
        return ("claude", picked.removeprefix(CLAUDE)) if account("claude") else None
    if picked:
        return ("chatgpt", picked) if account("codex") else None
    if account("claude"):
        return "claude", SONNET
    if account("codex"):
        return "chatgpt", TERRA
    chat = engine and usable(engine)
    if chat and engine.account(engine.config())[1] == PI_PLAN:
        return "chat", None
    if key():
        return "key", TERRA
    return ("chat", None) if chat else None


def _checked(engine, payer=None, model=None):
    """(the engine's config, the connection it uses now), None when its model takes no pictures or runs with its own tools on.
    payer and model: of a session that began on a signed-in account; None too once that account is signed out."""
    if payer:
        config = engine.plan_config(ACCOUNTS[payer])
        return config and ({**config, "model": model, **({"service_tier": "priority", "model_provider": "openai"} if payer == "chatgpt" else {})}, None)
    config, connection = engine.config(), None
    if config["backend"] == "acp":
        serves = acp_agents.lockable(config["acp_agent"]) and config["acp_agent"] != deepseek.AGENT_ID
    elif config["backend"] == "pi":
        try:
            connection = engine._pi_connection(config)
        except ValueError:
            return None
        serves = connection.get("supports_images", connection["provider"] != "deepseek")
    else:
        serves = True
    return (config, connection) if serves else None


def _destination(checked):
    """Who gets what a run is sent."""
    if checked is None:
        return None
    config, connection = checked
    return *(config.get(key) for key in ("backend", "auth_source", "provider", "acp_agent")), *((connection or {}).get(key) for key in ("provider", "auth_source", "base_url"))


class ChatModel:
    def __init__(self, engine, payer=None, model=None):
        """payer, model: a signed-in account of `serving` and its model; None: the chat's engine and model."""
        self.account = engine, payer, model
        self._began = _destination(_checked(engine, payer, model))
        self.name = model or engine._model(engine.config()) or engine.config()["backend"]
        # Long side in pixels, None: the shell's. Claude scales a larger picture down, and her coordinates would miss.
        self.frame_side = None if payer == "chatgpt" else 1568

    def connect(self, reply=None):
        return Connection(*self.account, self._began, reply)

    def router(self):
        return Router("", connect=lambda key: self.connect(), budget=ROUTER_BUDGET)


class Connection:
    """One worker per busy lane. Only its latest completed response remains available to fork."""

    def __init__(self, engine, payer, model, began, reply):
        self._engine, self._account, self._began = engine, (payer, model), began
        self._reply = reply
        self._events = queue.SimpleQueue()
        self._lock = threading.Lock()
        self._lanes, self._contexts, self._last = {}, {}, {}
        self._spare = None
        self._warming = threading.Lock()
        self._closed = threading.Event()
        try:
            self._prepare()
        except (ValueError, HarnessError, OSError):
            raise ProviderError("chat_unavailable") from None

    def _emit(self, kind, lane, **fields):
        self._events.put(json.dumps({"type": kind, "stream_id": lane, **fields}, ensure_ascii=False))

    def send(self, message):
        request = json.loads(message)
        lane = request.get("stream_id", "main")
        with self._lock:
            if self._closed.is_set():
                raise ConnectionError
            if lane in self._lanes:
                self._lanes[lane].append(request)
                return
            self._lanes[lane] = deque([request])
        threading.Thread(target=self._serve, args=(lane,), name="live-chat", daemon=True).start()

    def _serve(self, lane):
        while True:
            with self._lock:
                if self._closed.is_set():
                    return
                if not self._lanes[lane]:
                    del self._lanes[lane]
                    return
                request = self._lanes[lane].popleft()
                reply = self._reply(lane) if self._reply else None
                parent = request.get("previous_response_id")
                if parent and parent not in self._contexts:
                    self._emit("error", lane, error={"code": "previous_response_not_found"})
                    continue
                history, picture = self._contexts.get(parent, ([], None))
            ident = "live-" + secrets.token_hex(8)
            self._emit("response.created", lane, response={"id": ident})
            self._emit("response.in_progress", lane, response={"id": ident})
            content = [part for item in request["input"] for part in item["content"]]
            prompt = "\n".join(part["text"] for part in content if part["type"] == "input_text")
            for part in content:
                if part["type"] == "input_image":
                    picture = part["image_url"].partition(",")[2]
            turn = [{"role": "user", "content": prompt}] if prompt else []
            generate = request.get("generate", True)
            if generate:
                until = time.monotonic() + stream.RESPONSE_LIMIT
                while True:
                    response, answer = self._run(lane, ident, request, history, prompt, picture, reply, until)
                    if response["status"] != "limited":
                        break
                    again = time.monotonic() + LIMITED
                    while time.monotonic() < again and not (reply and reply.dropped is not None) and not self._closed.wait(.05):
                        pass
                turn.append({"role": "assistant", "content": answer})
            else:
                response = {"status": "completed", "usage": {"input_tokens": 0, "output_tokens": 0}}
            with self._lock:
                if self._closed.is_set():
                    return
                if response["status"] == "completed" and reply and not reply.transient:
                    old = self._last.get(lane)
                    if old:
                        del self._contexts[old]
                    self._last[lane] = ident
                    self._contexts[ident] = ([*history, turn] if turn else history, picture)
                self._emit("response." + response["status"], lane, response={"id": ident, **response})
                if self._lanes[lane]:
                    continue
                del self._lanes[lane]
                break
        if generate:
            try:
                self._prepare()
            except (ValueError, HarnessError, OSError):
                LOG.info("no chat session started ahead")  # the next request tries again and says why

    def recv(self, timeout=None):
        try:
            message = self._events.get(timeout=timeout)
        except queue.Empty:
            raise TimeoutError from None
        if message is None:
            raise ConnectionError
        return message

    def close(self):
        with self._lock:
            self._closed.set()
            self._lanes.clear()
            self._contexts.clear()
            self._last.clear()
            spare, self._spare = self._spare, None
        if spare:
            spare[1].close()
        self._events.put(None)

    def _session(self, checked):
        if checked is None or _destination(checked) != self._began:  # what was said and shown goes to no other account
            raise ValueError("chat_unavailable")
        config = checked[0]
        return self._engine._session_factory([], {**config, "effort": "low"}, actor_id="live-" + secrets.token_hex(8),
                                             native_tools=False)

    def _prepare(self):
        if not self._warming.acquire(blocking=False):
            return
        session = None
        try:
            with self._lock:
                if self._closed.is_set() or self._spare:
                    return
            checked = _checked(self._engine, *self._account)
            session = self._session(checked)
            session.prewarm()
            with self._lock:
                if not self._closed.is_set():
                    self._spare = checked, session
                    session = None
        finally:
            self._warming.release()
            if session is not None:
                session.close()

    def _take(self):
        checked = _checked(self._engine, *self._account)
        with self._lock:
            spare, self._spare = self._spare, None
        if spare and spare[0] == checked:
            return checked[0], spare[1]
        if spare:
            spare[1].close()
        session = self._session(checked)
        return checked[0], session

    def _run(self, lane, ident, request, history, prompt, picture, reply, until):
        """until: when the whole answer is due. A run the rate limit holds before its first words ends as "limited" while there is time to ask anew."""
        started, config, session, result, code = time.monotonic(), None, None, {}, None
        system = request["instructions"]
        function = next(iter(request.get("tools", ())), None)
        if function:
            system += AS_JSON.format(name=function["name"], schema=json.dumps(function["parameters"], ensure_ascii=False))
        system += BARE
        written, pending, limited = [], "", False

        def cancelled():
            return self._closed.is_set() or reply is not None and reply.dropped is not None

        def write(lines):
            for line in lines:
                if not line.lstrip().startswith("```"):
                    written.append(line)
                    if function is None:
                        self._emit("response.output_text.delta", lane, response_id=ident, delta=line)

        try:
            config, session = self._take()
            timeout = CHAT_JUDGE_SECONDS if function and function["name"] == "judge" else until - time.monotonic()
            for event in session.stream(prompt, system_prompt=system, history=history, cancelled=cancelled, run_id=ident,
                                        images=[{"mimeType": "image/jpeg", "data": picture}] if picture else (), timeout=timeout):
                kind = event["type"]
                if kind == "ready" and picture and not event.get("prompt_images", True):
                    raise ValueError("model_images_unavailable")
                if kind == "text_delta":
                    *lines, pending = (pending + event["text"]).splitlines(keepends=True) or [""]
                    if pending.endswith("\n"):
                        lines, pending = [*lines, pending], ""
                    write(lines)
                elif kind == "limited" and not written and not pending and until - time.monotonic() > 2 * LIMITED:
                    limited = True
                    break
                elif kind == "result":
                    result = event
            if limited:
                code = "rate_limited"
            elif not result.get("success"):
                code = failure_code(result, result.get("error") or "incomplete")
            else:
                write([pending] if written or pending else (result.get("text") or "").splitlines(keepends=True))
        except HarnessError as error:
            code = failure_code({"failure": error.failure}, error.code)
        except (ValueError, OSError) as error:
            code = str(error) if str(error) in CODES else "chat_unavailable" if session is None else type(error).__name__
        status = "cancelled" if cancelled() else "failed" if code else "completed"
        output = []
        if function and status == "completed":
            try:
                output = [{"type": "function_call", "name": function["name"], "arguments": json.dumps(structured("".join(written)))}]
            except ValueError:
                status, code = "failed", "invalid_json"
        if session is not None:
            session.close()
            if code == "auth_expired":
                self._engine.check_login()
            self._engine.meter("live_voice", config, result.get("model") or self._engine._model(config), status,
                               result.get("usage"), result.get("cost_usd"), round((time.monotonic() - started) * 1000))
        if limited and status == "failed":
            LOG.info("chat model held by its rate limit in collaboration, asking anew")
            return {"status": "limited"}, ""
        if status == "failed":
            code = CODES.get(code, "response_failed")
            LOG.info("chat model reply failed in collaboration: %s", code)
        return {"status": status, "output": output, "usage": _usage(result.get("usage")),
                "error": {"code": code} if status == "failed" else None}, "".join(written)


def _usage(usage):
    """The engine's counts, whose input leaves the cached tokens out, as Responses gives them."""
    if not usage:
        return {}
    cached = usage.get("cache_read_input_tokens") or 0
    return {"input_tokens": (usage.get("input_tokens") or 0) + (usage.get("cache_creation_input_tokens") or 0) + cached,
            "output_tokens": usage.get("output_tokens") or 0, "input_tokens_details": {"cached_tokens": cached}}
