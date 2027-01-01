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


def words(message):
    """The text of a message, a list of segments or a string with CQ codes."""
    if isinstance(message, dict):
        message = [message]
    if isinstance(message, list):
        return "".join(str((part.get("data") or {}).get("text", "")) for part in message if isinstance(part, dict) and part.get("type") == "text")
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
        self._events, self._own = [], []  # to send; (what it said of its own accord, when)
        self._turn = None  # the turn that takes its messages
        self._asked = self._last = 0.0  # when the user's words went out, and when its last message came, 0.0 before the first
        self._drop = False  # the user stopped an answer that still comes
        self._message = 0

    def connect(self):
        """Why the framework cannot be reached, or None."""
        from websockets.exceptions import InvalidHandshake, InvalidStatus
        from websockets.sync.client import connect
        headers = {"X-Self-ID": str(SELF_ID), "X-Client-Role": "Universal", **({"Authorization": f"Bearer {self._key}"} if self._key else {})}
        try:
            self._ws = connect(self._url, legacy=True, additional_headers=headers, open_timeout=CONNECT_TIMEOUT, close_timeout=1, max_size=MAX_FRAME,
                               **({"proxy": None} if is_loopback(self._url) else {}))
        except InvalidStatus as error:
            LOG.info("bot refused the connection: HTTP %s", error.response.status_code)
            return "refused" if error.response.status_code in (401, 403) else "wrong_address"
        except InvalidHandshake:
            return "wrong_address"
        except (OSError, EOFError):  # TimeoutError is an OSError
            return "unreachable"
        return None

    def begin(self):
        self._event(post_type="meta_event", meta_event_type="lifecycle", sub_type="connect")
        for run in (self._read, self._write):
            threading.Thread(target=run, daemon=True).start()

    def ask(self, turn, text, source, quote):
        with self._cv:
            self._turn, self._asked, self._last, self._drop = turn, time.monotonic(), 0.0, False
            self._message += 1
            message = self._message
        text = quoting(quote, text)
        self._event(post_type="message", message_type="private", sub_type="friend", message_id=message, user_id=self._user,
                    message=[{"type": "text", "data": {"text": text}}], raw_message=text, font=0,
                    sender={"user_id": self._user, "nickname": str(self._user)})

    def cut(self, turn, heard):
        with self._cv:
            if self._turn == turn:
                self._turn, self._drop, self._last = None, True, 0.0
            self._own.clear()

    def over(self, turn):
        with self._cv:
            if self._turn != turn:
                return True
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
            self._events.clear()
        threading.Thread(target=self._ws.close, daemon=True).start()  # it waits for the framework

    def _event(self, **event):
        with self._cv:
            self._events.append({"time": int(time.time()), "self_id": SELF_ID, **event})
            self._cv.notify_all()

    def _write(self):
        """Sends the events, and has her say what the bot says of its own accord once she is free."""
        from websockets.exceptions import ConnectionClosed
        while True:
            free = not self._busy()  # outside _cv: it takes the daemon's locks, under which cut() runs
            with self._cv:
                self._cv.wait_for(lambda: self._events, TICK)
                events, self._events = self._events, []
                own = self._own.pop(0) if self._own and (free or time.monotonic() - self._own[0][1] > WAITS) else None
            try:
                for event in events:
                    self._ws.send(json.dumps(event, ensure_ascii=False))
            except ConnectionClosed:
                return
            if self._ws.close_code is not None:
                return
            if own is not None:
                self._say(own[0])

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
        self._gone(self)

    def _do(self, action, params):
        """The data of its answer, None for what agentd does not do."""
        action, params = action.removesuffix("_async"), params if isinstance(params, dict) else {}
        if action in ("send_msg", "send_private_msg"):
            text = words(params.get("message")).strip()
            if not text or params.get("group_id") or str(params.get("user_id")) != str(self._user):
                return None
            self._said(text)
            with self._cv:
                self._message += 1
                return {"message_id": self._message}
        if action == "get_login_info":
            return {"user_id": SELF_ID, "nickname": self.name}
        if action == "get_stranger_info":
            return {"user_id": self._user, "nickname": str(self._user), "sex": "unknown", "age": 0}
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
            if self._drop and self._last and now - self._last > QUIET:
                self._drop = False
            self._last = now
            if self._drop:
                return
            if self._turn is None or not self.reply(self._turn, text + "\n"):
                self._own.append((text, now))
