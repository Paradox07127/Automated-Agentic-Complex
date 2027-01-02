"""A bot framework that speaks OneBot v11 drives her. To it agentd is a chat platform: it connects to the framework's reverse WebSocket
and passes on what the user says as private messages."""
import json
import logging
import re
import threading
import time

from character_agent.harness.transport import HarnessError
from infra.urls import is_loopback
from piloting.pilot import Pilot, quoting

LOG = logging.getLogger(__name__)
# No QQ account has a number this short: Koishi fetches the avatar of the account by it.
SELF_ID, USER_ID = 1001, 1002
CONNECT_TIMEOUT = 10  # seconds
MAX_FRAME = 16 << 20  # bytes: a framework puts a whole picture into a message
QUIET = 5  # seconds: v11 has no end of an answer; a bot that sends one in parts pauses for less
SILENT = 180  # seconds a bot has for its first message
TICK = .25
WAITS = 60  # seconds what it says of its own accord waits for her to be free
CQ = re.compile(r"\[CQ:[^\]]*\]")
ESCAPED = (("&#91;", "["), ("&#93;", "]"), ("&#44;", ","), ("&amp;", "&"))
_RESTS = {}  # (bot id, address, user) -> its _stale and _latest when it was let go: an old answer can come to the next connection


def words(message):
    """The text of a message, a list of segments or a string with CQ codes."""
    if isinstance(message, dict):
        message = [message]
    if isinstance(message, list):
        return "".join(str(part["data"].get("text", "")) for part in message
                       if isinstance(part, dict) and part.get("type") == "text" and isinstance(part.get("data"), dict))
    text = CQ.sub("", str(message or ""))
    for code, char in ESCAPED:
        text = text.replace(code, char)
    return text


class OneBot(Pilot):
    whole = True

    def __init__(self, bot, key, *, say, busy, gone):
        """say(text): she says what answers nothing, at once or as a card. busy() -> whether she talks. gone(pilot): the framework
        closed the connection."""
        super().__init__(bot["name"], bot)
        self._url, self._key, self._user = bot["url"], key, bot["user_id"] or USER_ID
        self._say, self._busy, self._gone = say, busy, gone
        self._ws, self._cv = None, threading.Condition(self._lock)
        self._stopped = False
        self._own = []  # (what it said of its own accord, when, the turn it was last sent): also a part that came after QUIET
        self._turn = None  # the turn that takes its messages
        self._sent = None  # the last turn whose words it was sent
        self._saying = None  # the turn the _own message being handed to _say came from
        self._apart = {}  # line_id -> the turn that _own line came from
        self._question = None  # the event with the user's words, until it is sent
        self._asked = self._last = 0.0  # when they were sent, and when its last message came; 0.0 before that
        self._stale = 0.0  # until when its messages are the rest of an answer the user cut; the next question waits for that
        self._latest = 0.0  # but no longer than this: a bot that never falls quiet would hold it for ever
        self._message = 0

    def connect(self):
        """Why the framework cannot be reached, or None."""
        from websockets.exceptions import InvalidHandshake, InvalidStatus
        from websockets.sync.client import reconnect

        class Direct(reconnect):
            def process_redirect(self, exc):  # the address was checked, not where it leads
                return exc

        if self.bot["key_ref"] and not self._key:
            return "refused"
        headers = {"X-Self-ID": str(SELF_ID), "X-Client-Role": "Universal", **({"Authorization": f"Bearer {self._key}"} if self._key else {})}
        try:
            self._ws = Direct(self._url, additional_headers=headers, open_timeout=CONNECT_TIMEOUT, close_timeout=1, max_size=MAX_FRAME,
                              **({"proxy": None} if is_loopback(self._url) else {})).__enter__()  # connect() warns
        except InvalidStatus as error:
            LOG.info("bot refused the connection: HTTP %s", error.response.status_code)
            return "refused" if error.response.status_code in (401, 403) else "wrong_address"
        except InvalidHandshake:
            return "wrong_address"
        except (OSError, EOFError):  # TimeoutError is an OSError
            return "unreachable"
        return None

    def begin(self):
        self._stale, self._latest = _RESTS.pop(self._whose(), (0.0, 0.0))
        for run in (self._read, self._write):
            threading.Thread(target=run, daemon=True).start()

    def ask(self, turn, text, source, quote):
        text = quoting(quote, text)
        with self._cv:
            self._abandon()  # the cut of the turn before can come after this one
            self._message += 1
            self._turn, self._asked, self._last = turn, 0.0, 0.0
            self._question = dict(post_type="message", message_type="private", sub_type="friend", message_id=self._message, user_id=self._user,
                                  message=[{"type": "text", "data": {"text": text}}], raw_message=text, font=0,
                                  sender={"user_id": self._user, "nickname": str(self._user)})
            self._cv.notify_all()

    def cut(self, turn, heard):
        with self._cv:
            self._cut_turn(turn)

    def cut_apart(self, line_id):
        with self._cv:
            self._cut_turn(self._apart.get(line_id, self._saying))

    def _cut_turn(self, turn):
        """Under _cv: drop queued parts of turn and ignore any that still arrive."""
        self._own = [own for own in self._own if own[2] != turn]
        if turn is not None and self._turn == turn:
            self._abandon()
        elif self._sent == turn:
            self._rest(time.monotonic() + QUIET)

    def _abandon(self):
        """Under _cv: nobody waits for the answer to the last question any more, but it can still come."""
        if self._turn is not None and self._asked:
            self._rest(time.monotonic() + QUIET if self._last else self._asked + SILENT)
        self._turn = self._question = None

    def _rest(self, until):
        self._stale, self._latest = max(until, self._stale), max(until, self._latest)

    def _whose(self):
        return self.bot["id"], self._url, self._user

    def over(self, turn):
        with self._cv:
            if self._turn != turn:
                return True
            if not self._asked:
                return False
            quiet = time.monotonic() - (self._last or self._asked)
            if quiet < (QUIET if self._last else SILENT):
                return False
            self._turn = None
            if not self._last:
                raise HarnessError("pilot_silent")
            return True

    def left(self):
        super().left()
        with self._cv:
            self._abandon()
            if self._own:
                self._rest(time.monotonic() + QUIET)
            self._stopped, self._question = True, None
            self._own.clear()
            _RESTS[self._whose()] = self._stale, self._latest
            self._cv.notify_all()
        threading.Thread(target=self._ws.close, daemon=True).start()  # it waits for the framework

    def _send(self, event):
        self._ws.send(json.dumps({"time": int(time.time()), "self_id": SELF_ID, **event}, ensure_ascii=False))

    def _write(self):
        """Sends the user's words, and has her say what the bot says of its own accord once she is free."""
        from websockets.exceptions import ConnectionClosed

        def due():
            return self._question and time.monotonic() >= min(self._stale, self._latest) and self.wanted(self._turn)
        try:
            self._send(dict(post_type="meta_event", meta_event_type="lifecycle", sub_type="connect"))
            own = None
            while self._ws.close_code is None:
                with self._cv:
                    self._cv.wait_for(lambda: due() or self._own and self._own[0] is not own, TICK)
                    if self._stopped:
                        return
                    own = self._own[0] if self._own else None
                    now, question = time.monotonic(), None
                    if due():
                        question, self._question, self._asked, self._sent = self._question, None, now, self._turn
                        self._stale, self._latest = 0.0, now + SILENT
                if question is not None:
                    self._send(question)
                free = not self._busy()  # outside _cv: it takes the daemon's locks, under which cut() runs
                if own is not None and (free or time.monotonic() - own[1] > WAITS):
                    with self._cv:
                        if self._stopped or not self._own or self._own[0] is not own:
                            continue
                        self._own.pop(0)
                        self._saying = own[2]
                    line_id = self._say(own[0])
                    if isinstance(line_id, str):
                        with self._cv:
                            self._apart[line_id] = own[2]
                            if len(self._apart) > 16:
                                self._apart.pop(next(iter(self._apart)))
        except ConnectionClosed:
            pass

    def _read(self):
        from websockets.exceptions import ConnectionClosed
        try:
            for frame in self._ws:
                try:
                    action = json.loads(frame)
                except ValueError:
                    continue
                if isinstance(action, dict) and "action" in action:
                    data = self._do(str(action["action"]), action.get("params"))
                    self._ws.send(json.dumps({"status": "ok" if data is not None else "failed", "retcode": 0 if data is not None else 1404,
                                              "data": data, **({"echo": action["echo"]} if "echo" in action else {})}, ensure_ascii=False))
        except ConnectionClosed:
            pass
        finally:
            self._gone(self)

    def _do(self, action, params):
        """The data of its answer, None for what agentd does not do."""
        action, params = action.removesuffix("_async"), params if isinstance(params, dict) else {}
        if action in ("send_msg", "send_private_msg"):
            text = params.get("message")
            text = (text if isinstance(text, str) and params.get("auto_escape") else words(text)).strip()
            if not text or params.get("group_id") or str(params.get("user_id")) != str(self._user):
                return None
            self._said(text)
            with self._cv:
                self._message += 1
                return {"message_id": self._message}
        if action == "get_login_info":
            return {"user_id": SELF_ID, "nickname": self.name}
        if action == "get_stranger_info":
            user = params.get("user_id")
            return {"user_id": user, "nickname": self.name if str(user) == str(SELF_ID) else str(user), "sex": "unknown", "age": 0}
        if action in ("get_friend_list", "get_group_list"):
            return [{"user_id": self._user, "nickname": str(self._user), "remark": ""}] if action == "get_friend_list" else []
        if action in ("can_send_image", "can_send_record"):
            return {"yes": False}
        if action == "get_status":
            return {"online": True, "good": True}
        if action == "get_version_info":
            return {"app_name": "agentic-complex", "app_version": "1", "protocol_version": "v11"}
        return None

    def _said(self, text):
        with self._cv:
            now = time.monotonic()
            if now < self._stale:
                self._stale = now + QUIET
            elif self._turn is None or not self._asked:
                self._own.append((text, now, self._sent))
                self._cv.notify_all()
            else:
                self._last = now
                if not self.reply(self._turn, text + "\n"):
                    self._abandon()
