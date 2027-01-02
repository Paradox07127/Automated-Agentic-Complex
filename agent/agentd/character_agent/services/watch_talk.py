"""The conversation with the background model in which she watches a window with the user (character.viewer): one session kept over many looks."""
import hashlib
import secrets
import threading
import time

from character_agent.harness.registry import HARNESSES, key_access
from character_agent.harness.transport import HarnessError
from character_agent.services.semantic import failure_code
from infra.secrets import ModelError

PURPOSE = "watch"
LOOKS = 20  # looks after which the conversation begins anew from what she noted, so that its history stays short
TIMEOUT = 60.0  # seconds


class WatchTalk:
    """engine: the character agent's Engine; usage: agentd's UsageMeter."""

    def __init__(self, engine, usage):
        self._engine, self._usage, self._over = engine, usage, threading.Event()
        self._session = self._route = self._rules = None
        self._config = None  # the session's own: a Pi session writes the account it is counted under into it
        self._looks = 0
        self.takes_pictures = True  # until a model has said otherwise

    def answer(self, rules, recap, news, jpeg):
        """The model's words. rules(pictures) -> its instructions, news(pictures) -> what is new, for a model that takes pictures or not; recap() -> what
        a new conversation begins with. ValueError with the code of a failure; after any failure the next answer begins a new conversation."""
        def opened(config):
            route = self._leads(config)
            current = rules(self.takes_pictures)
            if self._session is None or self._route != route or self._rules != current or self._looks >= LOOKS or not self._session.running:
                self._hang_up()
                self._route, self._looks = route, 0
                self._config = {**config, "effort": "low"}
                session = self._session = self._engine._session_factory([], self._config, actor_id="watch-" + secrets.token_hex(8), native_tools=False)
                # With the rules it most likely runs by: other ones in stream() start the engine a second time.
                self.takes_pictures = session.takes_pictures(current, self._over.is_set)
                self._rules = rules(self.takes_pictures)
                told = recap() + news(self.takes_pictures)
            else:
                session, told = self._session, news(self.takes_pictures)
            return session, told, [{"mimeType": "image/jpeg", "data": jpeg}] if jpeg and self.takes_pictures else ()
        text = self._run(opened)
        self._looks += 1
        return text

    def full(self):
        """Whether the next answer begins a new conversation, so that this one is to be summed up."""
        return self._session is not None and self._looks >= LOOKS

    def sum_up(self, request):
        """The model's words about the whole conversation, which ends with them. Fails as answer() does, and when the connection is another one by now."""
        def opened(config):
            if self._leads(config) != self._route:
                raise ValueError("connection_changed")
            return self._session, request, ()
        try:
            return self._run(opened)
        finally:
            self._hang_up()

    def _leads(self, config):
        """The settings with the model and the API connection they stand for now: a conversation goes on only with the same."""
        return config, self._engine._model(config), self._connection(config)

    def _connection(self, config):
        backend = config["backend"]
        if backend == "pi":
            return self._engine._pi_connection(config)
        if backend in ("codex", "claude") and config.get("auth_source") == "api_key":
            key, host = key_access(self._engine, HARNESSES[backend].provider)
            return host, hashlib.sha256(key.encode()).digest()
        return None

    def _run(self, opened):
        """opened(config) -> (session, what it is told, images)."""
        try:
            return self._stream(opened)
        except Exception as error:
            self._hang_up()
            if isinstance(error, HarnessError):
                raise ValueError(failure_code({"failure": error.failure}, error.code)) from None
            if isinstance(error, ModelError):
                raise ValueError(str(error)) from None
            raise

    def _stream(self, opened):
        engine = self._engine
        config = engine.config(background=True)
        if refused := engine.route_error(config) or self._usage.start(PURPOSE):
            raise ValueError(refused)
        started, result, said, ran = time.monotonic(), {}, [], False
        try:
            session, told, images = opened(config)
            for event in session.stream(told, system_prompt=self._rules, cancelled=self._over.is_set, run_id="watch-" + secrets.token_hex(8),
                                        images=images, timeout=TIMEOUT):
                ran = True
                if event["type"] == "text_delta":
                    said.append(event["text"])
                elif event["type"] == "result":
                    result = event
            if not result.get("success"):
                raise ValueError(failure_code(result, result.get("error") or "incomplete"))
            return result.get("text") or "".join(said)
        finally:
            try:
                if ran:
                    engine.meter(PURPOSE, self._config, result.get("model") or engine._model(self._config), "completed" if result.get("success") else "failed",
                                 result.get("usage"), result.get("cost_usd"), round((time.monotonic() - started) * 1000))
            finally:
                self._usage.done(PURPOSE)
                if self._over.is_set():
                    self._hang_up()

    def _hang_up(self):
        session, self._session = self._session, None
        if session is not None:
            session.close()

    def close(self):
        """An answer under way ends, and closes what it opened."""
        self._over.set()
        self._hang_up()
