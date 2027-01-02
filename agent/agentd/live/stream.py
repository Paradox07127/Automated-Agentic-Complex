"""One conversation with the model that sees the screen, from the start of the collaboration to its end. Never persist media."""
from collections import deque
from dataclasses import dataclass, field
import json
import logging
import threading
import time

from character.guide import MARKS
from infra.platform import SHORTCUT_MODIFIER
from live.commands import GAME_TEXT, INSTRUCTIONS, MARKED, PAGE_TEXT, Lines
from live.provider import Ended, FATAL, ProviderError, ReplyEnd

URL = "wss://api.openai.com/v1/responses"
_WIRE_LOG = logging.Logger("live.socket", level=logging.WARNING)
CONTEXT_LIMIT = 60_000  # input tokens, 12 of the largest pictures: then the conversation starts anew from what was said and done
RECAP = 6000  # characters of that
PART = 1500  # characters of one message in it: its beginning and its end
LANES = tuple(f"live-{n}" for n in range(32))  # names per connection
TERMINAL = ("response.completed", "response.incomplete", "response.failed", "response.cancelled")
DRAIN_SECONDS = 35  # how long to collect outstanding bills between requests
POLL = .05  # seconds between two looks whether the reply is still wanted
FAILURES = 3  # failed replies in a row that end the session
RESTART = object()  # among the text of a reply: it begins anew, in other words
REPEATABLE = MARKED | {"erase", "search", "display"}  # commands that may come twice


def connect(key):
    from websockets.sync import client
    from websockets.exceptions import InvalidStatus
    try:
        return client.connect(URL, additional_headers={"Authorization": "Bearer " + key},
                              open_timeout=8, close_timeout=1, logger=_WIRE_LOG, compression=None, max_size=4 * 1024 * 1024)
    except InvalidStatus as exc:
        raise ProviderError({401: "invalid_key", 403: "model_denied", 429: "rate_limit"}.get(
            exc.response.status_code, "connection_failed")) from None
    except Exception:
        raise ProviderError("connection_failed") from None


DID = "What the user did just now, oldest first (data): "  # begins a line of a prompt, not told again once they say not to look


@dataclass(frozen=True)
class Picture:
    jpeg: str = field(repr=False)
    seq: int
    width: int
    height: int


class KeyTalk:
    """The conversation on an OpenAI key: one WebSocket, on which each reply continues the last whole one."""

    keeps_cut = False  # whether a reply that was cut, and what it answers, stay in the conversation

    def __init__(self, key, model, rules, preferences):
        self._preferences = preferences
        self._model, self._rules = model, rules
        self._head = None
        self._draining = {}  # lane of a reply nobody waits for any more: its billed, in the order they were asked
        self._lanes = {}  # response id: its lane, for the events that name only the response
        self._unnamed = 0  # errors that ended one of _draining without saying which
        self._ws = connect(key)

    def reset(self):
        self._head = None

    def recheck(self):
        pass  # reply() looks every POLL seconds

    def close(self):
        self._ws.close()

    def reply(self, text, jpeg, cancelled, billed):
        """The text of the answer as it comes, in ChatTalk RESTART where it begins anew. billed(usage) for this reply, and for a
        cancelled one once its bill is here."""
        from websockets.exceptions import ConnectionClosed
        lane = next((name for name in LANES if name not in self._draining), None)
        if lane is None:
            raise ProviderError("connection_lost")
        content = [{"type": "input_image", "detail": "original", "image_url": "data:image/jpeg;base64," + jpeg}] if jpeg else []
        request = {"type": "response.create", "model": self._model, "instructions": self._rules, "stream_id": lane, "store": False,
                   "input": [{"type": "message", "role": "user", "content": [*content, {"type": "input_text", "text": text}]}],
                   **({"reasoning": {"effort": self._preferences.effort}} if self._preferences.effort else {}),
                   "service_tier": "priority",
                   **({"previous_response_id": self._head} if self._head else {})}
        until = time.monotonic() + (self._preferences.response_seconds or float("inf"))
        try:
            self._ws.send(json.dumps(request, ensure_ascii=False, separators=(",", ":")))
            while True:
                if cancelled() or time.monotonic() > until:
                    self._draining[lane] = billed
                    if not cancelled():
                        raise ProviderError("response_timeout")
                    return
                event = self._event(lane, billed)
                if event is None:
                    continue
                kind, result = event["type"], event.get("response") or {}
                ended = kind in TERMINAL or kind == "error"
                if kind == "response.output_text.delta":
                    yield event["delta"]
                elif ended:
                    if kind == "response.incomplete":
                        raise ProviderError("response_incomplete")
                    if kind != "response.completed":
                        failed = event if kind == "error" else result
                        raise ProviderError({"invalid_api_key": "invalid_key", "model_not_found": "model_denied", "rate_limit_exceeded": "rate_limit",
                                             "insufficient_quota": "quota", "previous_response_not_found": "forgotten"}.get(
                                                 (failed.get("error") or failed).get("code"), "response_failed"))
                    if not cancelled():
                        self._head = result["id"]
                    return
        except (ConnectionClosed, OSError):
            raise ProviderError("connection_lost") from None

    def _event(self, lane=None, billed=None):
        """The next event of the reply on lane, None when none came or it is another reply's. The one that ends a reply bills it."""
        try:
            event = json.loads(self._ws.recv(timeout=POLL))
        except TimeoutError:
            return None
        kind, result = event["type"], event.get("response") or {}
        ident = event.get("response_id") or result.get("id")
        of = event.get("stream_id") or result.get("stream_id") or self._lanes.get(ident)
        if not of:  # a reply not heard of before is the oldest asked for
            of = next((name for name in self._draining if ident and name not in self._lanes.values()), lane)
        if ident:
            self._lanes[ident] = of
        if kind in TERMINAL or kind == "error":
            self._lanes.pop(ident, None)
            bill = billed if of == lane else self._draining.pop(of, billed)
            if bill:
                bill(result.get("usage") or {})
            self._unnamed += kind == "error" and not of and not ident
            if self._unnamed >= len(self._draining):  # every one that is left ended with such an error
                for bill in self._draining.values():
                    bill({})
                self._draining, self._unnamed = {}, 0
        return event if of == lane else None

    def settle(self):
        """While nothing is asked: takes in what comes of the replies nobody waits for. Whether one still has no bill."""
        from websockets.exceptions import ConnectionClosed
        if self._draining:
            try:
                self._event()
            except (ConnectionClosed, OSError):
                self._draining.clear()  # the next reply finds the connection lost
        return bool(self._draining)


class Stream:
    """Only the thread that reads `events` talks to the model. A new `ask` takes the place of the reply under way."""

    def __init__(self, config, model):
        if not config.api_key and config.chat is None:
            raise ProviderError("missing_api_key")
        rules = config.system_prompt + "\n" + INSTRUCTIONS.replace("{shortcut}", SHORTCUT_MODIFIER).replace(
            "{drawing}", PAGE_TEXT if config.page_text else GAME_TEXT).replace("{marks}", str(MARKS))
        self._timings = config.timings
        self._ready = threading.Condition()
        self._closed = False
        self._next = None  # (serial, text, Picture or None, revision, goal, unseen) not yet sent
        self._serial = self._wanted = 0
        self._sent = None  # the last JPEG in the conversation; None for no pictures, "" when unsure which was last
        self._said = deque()  # what was asked and answered, for a conversation that starts anew
        self._recap = False
        self._talk = config.chat.talk(rules, config.preferences) if config.chat else KeyTalk(config.api_key, model, rules, config.preferences)

    def ask(self, text, picture=None, revision=0, goal="", *, unseen=False):
        """The number its commands carry. goal: all the user asked for so far, told again where the conversation starts anew."""
        with self._ready:
            self._serial += 1
            self._wanted = self._serial
            self._next = self._serial, text, picture, revision, goal, unseen
            self._ready.notify_all()
            self._talk.recheck()
            return self._serial

    def cut(self):
        """Nothing more of the reply under way is wanted."""
        with self._ready:
            self._wanted, self._next = 0, None
            self._talk.recheck()

    def history(self):
        return list(self._said)

    def remember(self, said):
        """The conversation of an earlier connection, before the first ask."""
        self._said.extend(said)
        self._recap = bool(self._said)

    def note(self, text):
        self._said.append(text if len(text) <= PART else text[:PART // 2] + " … " + text[-PART // 2:])
        while sum(map(len, self._said)) > RECAP and len(self._said) > 1:
            self._said.popleft()

    def test(self):
        for _ in self._talk.reply("Say OK", None, lambda: False, lambda *_: None):
            pass

    def close(self):
        with self._ready:
            self._closed = True
            self._wanted = 0
            self._ready.notify_all()
        threading.Thread(target=self._talk.close, name="live-close", daemon=True).start()

    def events(self):
        failures = 0
        while True:
            until = time.monotonic() + DRAIN_SECONDS
            while not (self._next or self._closed) and time.monotonic() < until and self._talk.settle():
                pass
            with self._ready:
                self._ready.wait_for(lambda: self._next or self._closed)
                if self._closed:
                    return
                request, self._next = self._next, None
            serial, text, picture, revision, goal, unseen = request
            if unseen:
                self._said = deque("\n".join(line for line in said.split("\n") if DID not in line) for said in self._said)
                if self._sent is not None:
                    self._restart()
            reason = "completed"
            try:
                yield from self._reply(serial, text, picture, revision, goal)
                failures = 0
            except ProviderError as error:
                if self._closed:
                    return
                if error.code in (*FATAL, "connection_lost"):
                    yield Ended(error.code)
                    return
                if error.code == "forgotten":
                    self._restart()
                    with self._ready:
                        if serial == self._wanted:
                            self._next = request
                    continue
                failures += serial == self._wanted and error.code != "response_incomplete"
                if failures == FAILURES:
                    yield Ended("response_failed")
                    return
                reason = error.code if error.code.startswith("response_") or error.code == "rate_limit" else "response_failed"
            if serial == self._wanted:
                yield ReplyEnd(serial, reason)

    def _restart(self):
        self._talk.reset()
        self._sent, self._recap = None, True

    def _reply(self, serial, text, picture, revision, goal):
        prompt = text
        if self._recap and self._said:
            prompt = "Earlier in this session (for context, already dealt with unless the request below goes on with it):\n" + \
                "\n".join(self._said)[-RECAP:] + "\n\nNow:\n" + ("" if goal in text else "What you are at: " + goal + "\n") + text
        image = picture and picture.jpeg != self._sent and picture.jpeg or None
        if picture and not image:
            prompt = "(The picture is the same as the last one.) " + prompt
        size = (picture.width, picture.height) if picture else (0, 0)
        started, first, lines, answer, spent = time.monotonic(), True, Lines(serial, *size), [], {}

        def billed(usage):
            self._timings.charge(usage, turn=revision)
            spent["tokens"] = usage.get("input_tokens", 0)
        self._timings.count(turn=revision, requests=1, images_sent=int(bool(image)), image_pixels=picture.width * picture.height if image else 0)
        whole = carried = over = False
        try:
            for delta in self._talk.reply(prompt, image, lambda: over or serial != self._wanted, billed):
                if delta is RESTART:
                    over = carried  # the new words would do it a second time
                    lines, answer = (lines, answer) if over else (Lines(serial, *size), [])
                    continue
                if over:
                    continue
                if first:
                    first = False
                    self._recap, self._sent = False, picture.jpeg if picture else self._sent
                    self._timings.elapsed("send_to_first_token", started, turn=revision)
                answer.append(delta)
                for command in lines.feed(delta):
                    carried |= command.op not in REPEATABLE
                    yield command
                    if serial != self._wanted:
                        break
            whole = serial == self._wanted and not over
        finally:
            self._timings.add("model", started, turn=revision)
            if first or not whole and not self._talk.keeps_cut:
                self._sent = "" if picture or self._sent is not None else None  # the conversation may not have this picture
            if answer and not whole and (over or not self._talk.keeps_cut):
                self._recap = True  # nor this exchange, of which steps may have been carried out
            if answer:
                self.note(text)
                self.note("You: " + "".join(answer) + ("" if whole else " (cut off)"))
        if whole:
            yield from lines.feed("", final=True)
        elif over and serial == self._wanted:
            raise ProviderError("response_incomplete")
        if spent.get("tokens", 0) > CONTEXT_LIMIT:
            self._restart()
