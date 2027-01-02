"""Collaboration on a signed-in account or the chat's engine: one engine session for the whole conversation. Never persist media."""
import logging
import re
import secrets
import threading
import time

from character_agent.harness import acp_agents, deepseek
from character_agent.harness.transport import HarnessError
from character_agent.services.semantic import failure_code
from live import stream
from live.provider import CLOUD, Preferences, OPENAI_SIDE, ProviderError, TERRA

LOG = logging.getLogger(__name__)
LIMITED = 3  # seconds before a reply the rate limit holds is asked anew: at once it is refused again, and Codex itself waits 17-43 s
CLAUDE = "claude/"  # before a Claude model in the setting; a ChatGPT one stands alone
KEY = "key/"  # before a model that an OpenAI key serves
SONNET = "sonnet"
PI_PLAN = "pi_chatgpt_plan"  # engine.account of the ChatGPT sign-in that Pi carries
ACCOUNTS = {"claude": "claude", "chatgpt": "codex"}  # account -> the engine that runs on it
ENGINES = {**ACCOUNTS, "claude_key": "claude"}  # the same of each payer that is no chat and no OpenAI key
UNUSABLE = ("auth_expired", "credentials_rejected", "access_denied", "model_unavailable", "model_images_unavailable", "model_tools_unsupported",
            "model_catalog_not_verified")
CODES = {"quota_exhausted": "quota", "rate_limited": "rate_limit", **dict.fromkeys((*UNUSABLE, "chat_unavailable"), "chat_unavailable")}


def _offered(engine, config, model):
    """Whether the account still has the model; a list that cannot be read is no reason to pass over the pick."""
    try:
        return any(row["id"] == model for row in engine.plan_models(config))
    except ValueError:
        return True


def _payer(config):
    """Who pays for a `plan_config`."""
    return "chatgpt" if config["backend"] == "codex" else "claude_key" if config["auth_source"] == "api_key" else "claude"


def usable(engine):
    return engine.capability()["state"] == "configured" and _checked(engine) is not None


def serving(engine, key, picked, wait=False):
    """(who serves the collaboration, its model) for the picked model, "" the best one there is: claude or chatgpt, a signed-in account;
    claude_key, the API key the user put Claude Code on; key, an OpenAI key, where it was picked or no account serves; chat, the chat's
    own engine, which no pick names. None when nothing does.
    engine None: no character agent runs. wait: for the first answer of the sign-in probes, so that no key is taken for an account, and for the
    list of the account's models: a pick it no longer has counts as ""."""
    account = (lambda backend: engine.plan_config(backend, wait)) if engine else lambda backend: None
    if picked.startswith(KEY):
        name = picked.removeprefix(KEY)
        return ("key", name) if name in CLOUD and key() else None
    if picked:
        config, name = account("claude" if picked.startswith(CLAUDE) else "codex"), picked.removeprefix(CLAUDE)
        if config is None:
            return None
        if not wait or _offered(engine, config, name):
            return _payer(config), name
    if config := account("claude"):
        return _payer(config), SONNET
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
        config = engine.plan_config(ENGINES[payer])
        if not config or _payer(config) != payer:
            return None
        own = {"service_tier": "priority", "model_provider": "openai"} if payer == "chatgpt" else {"_key": engine.claude_key()} if payer == "claude_key" else {}
        return {**config, "model": model, **own}, None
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
    return *(config.get(key) for key in ("backend", "auth_source", "provider", "acp_agent", "_key")), *((connection or {}).get(key) for key in ("provider", "auth_source", "base_url"))


def picture_limit(backend, model):
    """(pixels of the longer side, squares of 28 by 28 pixels or None for any number) of the largest picture that reaches the model as it
    is. A larger one is made smaller on the way, and the places the model writes for it are off."""
    side, patches = 1568, None  # small enough for the models whose limit is not known
    if backend == "claude" or "claude" in model:  # https://platform.claude.com/docs/en/build-with-claude/vision: those before 4.7 take less
        side, patches = (1568, 1568) if re.search(r"claude-(3|[a-z]+-4(?![-.][7-9]))", model) else (2576, 4784)
    elif (backend, model) == ("codex", "default") or re.match(r"gpt-(5\.[5-9]|[6-9])", model):
        side = OPENAI_SIDE
    return min(side, {"pi": 2000, "acp": 1568}.get(backend, side)), patches  # Pi itself makes one over 2000 smaller


class ChatModel:
    def __init__(self, engine, payer=None, model=None):
        """payer, model: a signed-in account of `serving` and its model; None: the chat's engine and model."""
        self.account = engine, payer, model
        self._began = _destination(_checked(engine, payer, model))
        self.name = model or engine._model(engine.config()) or engine.config()["backend"]
        self.picture_limit = picture_limit(ENGINES[payer] if payer else engine.config()["backend"], self.name)

    def talk(self, rules, preferences=Preferences()):
        return ChatTalk(*self.account, self._began, rules, preferences)


class ChatTalk:
    """The conversation as one session of the engine, which stays open and so reads each picture and word once."""

    keeps_cut = True  # as stream.KeyTalk

    def __init__(self, engine, payer, model, began, rules, preferences):
        self._preferences = preferences
        self._engine, self._account, self._began, self._rules = engine, (payer, model), began, rules
        self._session = None
        self._used = False  # the session holds a part of the conversation
        self._closed = False
        self._lock = threading.Lock()
        try:
            self._open()
        except (ValueError, HarnessError, OSError):
            raise ProviderError("chat_unavailable") from None
        self._warming = threading.Thread(target=self._warm, args=(self._session,), name="live-warm", daemon=True)
        self._warming.start()

    def _config(self):
        checked = _checked(self._engine, *self._account)
        if checked is None or _destination(checked) != self._began:  # what was said and shown goes to no other account
            raise ValueError("chat_unavailable")
        return checked[0]

    def _open(self):
        config = self._config()
        session = self._engine._session_factory([], {**config, "effort": self._preferences.effort}, actor_id="live-" + secrets.token_hex(8), native_tools=False)
        with self._lock:
            if self._closed:
                raise ValueError("chat_unavailable")
            self._session, self._used = session, False
        return session

    def _warm(self, session):
        """The engine starts and reads its instructions before the first request."""
        try:
            session.takes_pictures(self._rules, lambda: self._closed)
        except (ValueError, HarnessError, OSError):
            LOG.info("collaboration's engine not started ahead")  # the first request tries again and says why

    def settle(self):
        return False  # a reply that is cut has its bill by the end of `reply`

    def recheck(self):
        """The reply under way asks now whether it is still wanted."""
        if session := self._session:
            session.recheck()

    def reset(self):
        with self._lock:
            session, self._session = self._session, None
        if session:
            threading.Thread(target=session.close, name="live-close", daemon=True).start()

    def close(self):
        self._closed = True
        self.reset()

    def reply(self, text, jpeg, cancelled, billed):
        until = time.monotonic() + (self._preferences.response_seconds or float("inf"))
        while True:
            held = False
            for delta in self._run(text, jpeg, cancelled, billed, until):
                if delta is None:
                    held = True
                    break
                yield delta
            if not held:
                return
            LOG.info("collaboration held by the rate limit, asking anew")
            fresh = self._used
            self.reset()
            again = time.monotonic() + LIMITED
            while time.monotonic() < again:
                if cancelled():
                    break
                time.sleep(stream.POLL)
            if fresh:
                raise ProviderError("forgotten")
            if cancelled():
                billed({})
                return

    def _run(self, text, jpeg, cancelled, billed, until):
        """None once the rate limit holds the reply back before its first words, while there is time to ask anew."""
        started, result, code, said, ran, held, item, whole = time.monotonic(), {}, None, False, False, False, None, False
        try:
            while self._warming.is_alive() and not cancelled() and time.monotonic() < until:  # one at a time may use the session
                self._warming.join(stream.POLL)
            if cancelled():
                return
            config = self._config()
            session = self._session or self._open()
            if self._warming.is_alive():
                raise HarnessError("run_timeout")
            began = session.session_id
            if self._used and not session.running:  # it closed while nobody spoke
                self.reset()
                raise ProviderError("forgotten")
            ran, used, self._used = True, self._used, True
            for event in session.stream(text, system_prompt=self._rules, cancelled=cancelled, run_id="live-" + secrets.token_hex(8),
                                        images=[{"mimeType": "image/jpeg", "data": jpeg}] if jpeg else (), timeout=max(0, until - time.monotonic()) if self._preferences.response_seconds else None):
                kind = event["type"]
                if kind == "ready" and not event.get("prompt_images", True):
                    raise ValueError("model_images_unavailable")
                if kind == "ready" and used and event["session_id"] != began:  # a new engine, not yet asked
                    ran = False
                    raise ProviderError("forgotten")
                if kind == "text_delta" and event["text"]:
                    if said and event["item_id"] != item:
                        # After a comment the answer follows. A message that broke off is written again under another id; ACP tells no message's end.
                        yield "\n" if whole or config["backend"] == "acp" else stream.RESTART
                    said, item, whole = True, event["item_id"], False
                    yield event["text"]
                elif kind == "item" and said and event["item_id"] == item:
                    whole = event["status"] == "completed"
                    if event["status"] == "started":  # Pi asked again after a failure
                        yield stream.RESTART
                elif kind == "limited" and not said and until - time.monotonic() > 2 * LIMITED:
                    self._used, ran, held = used, False, not used
                    yield None
                    return
                elif kind == "result":
                    result = event
            if cancelled():
                return
            if not result.get("success"):
                code = failure_code(result, result.get("error") or "incomplete")
            elif not said and result.get("text"):
                yield result["text"]
        except HarnessError as error:
            code = "response_timeout" if error.code == "run_timeout" else failure_code({"failure": error.failure}, error.code)
        except (ValueError, OSError) as error:
            code = str(error) if str(error) in CODES else type(error).__name__
        finally:
            status = "cancelled" if cancelled() else "failed" if code else "completed"
            if ran:
                self._engine.meter("live_voice", config, result.get("model") or self._engine._model(config), status,
                                   result.get("usage"), result.get("cost_usd"), round((time.monotonic() - started) * 1000))
            if not held:  # else the same request goes out once more
                billed(_usage(result.get("usage")))
        if code and not self._closed and not cancelled():
            if code == "auth_expired":
                self._engine.check_login()
            LOG.info("collaboration's reply failed: %s", code)
            raise ProviderError(CODES.get(code, code if code == "response_timeout" else "response_failed"))


def _usage(usage):
    """The engine's counts, whose input leaves the cached tokens out, as Responses gives them."""
    if not usage:
        return {}
    cached = usage.get("cache_read_input_tokens") or 0
    return {"input_tokens": (usage.get("input_tokens") or 0) + (usage.get("cache_creation_input_tokens") or 0) + cached,
            "output_tokens": usage.get("output_tokens") or 0, "input_tokens_details": {"cached_tokens": cached}}
