"""Where a typed or spoken collaboration request goes, said by the realtime model through one forced function call.

Only the request's words and one line of session state leave the device: no picture and no screen text."""
import json
import threading
import time

from live import provider, realtime

ROUTES = ("ask", "guide", "act", "handoff", "stop")
WHEN = ("now", "after")
BUDGET = 1.2  # seconds a request waits for the router before the local rules decide
MAX_OUTPUT = 200

# A forced function call: the realtime models do not keep to "the first line is one JSON object" in plain text.
TOOL = {"type": "function", "name": "route", "description": "Say where this request goes. Call it exactly once.",
        "parameters": {"type": "object", "additionalProperties": False, "required": ["route", "view", "steps", "when"],
                       "properties": {
            "route": {"type": "string", "enum": list(ROUTES)},
            "view": {"type": "boolean", "description": "true when answering needs the user's screen"},
            "steps": {"type": "string", "enum": ["one", "many"],
                      "description": "many: an act that goes on over several screens until its goal is reached"},
            "when": {"type": "string", "enum": list(WHEN),
                     "description": "after: wait until the operation in progress is done; always now when idle"}}}}

INSTRUCTIONS = """You are a desktop companion in a live session: you can see the user's screen and operate their computer for them. Decide where one request goes. Call the function `route` once.
route:
- "act": the user tells you to do something on the computer — any instruction or imperative, however short or casual: click, press, open, close, scroll, type, fill in, fix, change, format, continue, next, "do it", "handle this for me". Also a correction of what you are doing ("not that one, the left one").
- "guide": the user wants to do it themselves and asks you to show them: where is X, how do I X, teach me, show me, point to it.
- "ask": a question, a request for an explanation, a description or an opinion, small talk, or writing something for them to read. Asking what would happen, whether something is possible or what a control does is "ask", even when it names a risky action.
- "handoff": the user says to do a long task in the background, slowly, or to tell them when it is done.
- "stop": the user wants you to stop, wait or leave it.
If the user forbids acting ("don't click", "only tell me", "I'll do it myself"), never choose "act".
view: true when the request is about something on the screen or needs the screen to carry out. false for general knowledge, chat, and whenever the user forbids looking at the screen.
steps: "many" only for an act that is a whole task over several screens or fields until a goal is reached: finish this setup, fill in this form, keep going until X. "one" for a single action however it is worded (next, continue, close this, click X, scroll down) and for every other route.
when: the State line says "idle", or "operating: " and the start of the request you are carrying out right now. When idle, always "now". When operating:
- "now": a correction, change or addition to what you are doing ("not that one, the left one", "use my work address instead", "make the title bold too"), or the user wants you to stop it at once and do something else instead.
- "after": a separate new task, or a question that can wait until what you are doing is done.
Examples:
User: 帮我把右上角的通知关掉 -> act, view true, steps one, when now
User: 往下翻一点 -> act, view true, steps one, when now
User: 下一页 -> act, view true, steps one, when now
User: 接着来 -> act, view true, steps one, when now
User: 帮我把这个安装程序一路装完 -> act, view true, steps many, when now
User: Where do I change the font size? -> guide, view true, steps one, when now
User: 这个选项是什么意思 -> ask, view true, steps one, when now
User: 不要看屏幕，番茄炒蛋先放什么 -> ask, view false, steps one, when now
User: ストップ、今はいい -> stop, view false, steps one, when now
Examples while operating:
State: operating: 把这个注册表填完 | User: 不对，邮箱填我的工作邮箱 -> act, view true, steps one, when now
State: operating: 点击保存草稿 | User: 这个按钮是干什么的 -> ask, view true, steps one, when after
State: operating: fill in the signup form | User: When you're done, open my calendar -> act, view false, steps one, when after"""

SESSION = {"type": "realtime", "output_modalities": ["text"], "instructions": INSTRUCTIONS,
           "reasoning": {"effort": "minimal"}, "max_output_tokens": MAX_OUTPUT,
           "tools": [TOOL], "tool_choice": {"type": "function", "name": "route"},
           "audio": {"input": {"format": {"type": "audio/pcm", "rate": 24000}, "turn_detection": None}}}


def parse(arguments):
    """The call's arguments, strictly: one JSON object with the keys route and view, and steps and when when the model
    gave them (a missing when is "now"); None otherwise."""
    try:
        value = json.loads(arguments)
    except ValueError:
        return None
    if not isinstance(value, dict) or set(value) - {"steps", "when"} != {"route", "view"} or value["route"] not in ROUTES or \
            not isinstance(value["view"], bool) or value.get("steps", "one") not in ("one", "many") or \
            value.get("when", "now") not in WHEN:
        return None
    return value


def message(text, state):
    """state: "idle", or "operating: " and the start of the request she is carrying out."""
    return f"State: {state}\nUser: {text}"


def _send(ws, kind, **payload):
    ws.send(json.dumps({"type": kind, **payload}, ensure_ascii=False, separators=(",", ":")))


def _receive(ws, deadline):
    left = deadline - time.monotonic()
    if left <= 0:
        raise TimeoutError
    return json.loads(ws.recv(timeout=left))


class _Failed(Exception):
    pass


class Router:
    """One text-only connection to the Mini model, opened in the background. Each route() is one out-of-band response
    with no conversation history. `last` keeps what the model sent for the last call; usage() its token counts."""

    def __init__(self, key, model=provider.MINI, connect=realtime._connect):
        self._key, self._model, self._connect = key, model, connect
        self._calls = threading.Lock()  # one response at a time on the connection
        self._state = threading.Condition()
        self._ws = None
        self._opening = self._closed = False
        self._usage = dict.fromkeys(("router_requests", "router_responses", "router_input_tokens",
                                     "router_output_tokens", "router_cached_tokens"), 0)
        self.last = None
        self._open()

    def _open(self):
        with self._state:
            if self._ws is not None or self._opening or self._closed:
                return
            self._opening = True
        threading.Thread(target=self._connecting, name="live-router", daemon=True).start()

    def _connecting(self):
        ws = None
        try:
            ws = self._connect(self._key, self._model)
            deadline = time.monotonic() + realtime.ACK_LIMIT
            self._until(ws, "session.created", deadline)
            _send(ws, "session.update", session=SESSION)
            self._until(ws, "session.updated", deadline)
        except Exception:
            if ws is not None:
                ws.close()
            ws = None
        with self._state:
            self._opening = False
            stale = ws if self._closed else None
            if not self._closed:
                self._ws = ws
            self._state.notify_all()
        if stale is not None:
            stale.close()

    @staticmethod
    def _until(ws, kind, deadline):
        while True:
            event = _receive(ws, deadline)
            if event["type"] == "error":
                raise _Failed
            if event["type"] == kind:
                return

    def route(self, text, state, timeout=BUDGET):
        """{"route", "view"}, or None on timeout, a connection error or anything but exactly one valid call."""
        deadline = time.monotonic() + timeout
        if not self._calls.acquire(timeout=timeout):
            return None
        try:
            self.last = {"arguments": [], "text": "", "error": "no_connection"}
            self._open()
            with self._state:
                self._state.wait_for(lambda: self._ws is not None or not self._opening or self._closed,
                                     max(0, deadline - time.monotonic()))
                ws = None if self._closed else self._ws
            if ws is None or time.monotonic() >= deadline:
                return None
            try:
                return self._ask(ws, text, state, deadline)
            except Exception as error:
                if self.last is None:
                    self.last = {"arguments": [], "text": "", "error": "timeout" if isinstance(error, TimeoutError) else "lost"}
                # The connection may still carry this response: the next call opens a new one.
                with self._state:
                    if self._ws is ws:
                        self._ws = None
                threading.Thread(target=ws.close, name="live-router-close", daemon=True).start()
                return None
        finally:
            self._calls.release()

    def _ask(self, ws, text, state, deadline):
        self.last = None
        _send(ws, "response.create", response={"conversation": "none", "output_modalities": ["text"], "input": [
            {"type": "message", "role": "user", "content": [{"type": "input_text", "text": message(text, state)}]}]})
        self._count(router_requests=1)
        said = ""
        while True:
            event = _receive(ws, deadline)
            kind = event["type"]
            if kind == "error":
                self.last = {"arguments": [], "text": said, "error": (event.get("error") or {}).get("code") or "realtime_error"}
                raise _Failed
            if kind == "response.output_text.delta":
                said += event.get("delta") or ""
            elif kind == "response.done":
                response = event.get("response") or {}
                usage = response.get("usage") or {}
                self._count(router_responses=1, router_input_tokens=usage.get("input_tokens") or 0,
                            router_output_tokens=usage.get("output_tokens") or 0,
                            router_cached_tokens=(usage.get("input_token_details") or {}).get("cached_tokens") or 0)
                calls = [item.get("arguments") or "" for item in response.get("output") or []
                         if item.get("type") == "function_call" and item.get("name") == "route"]
                self.last = {"arguments": calls, "text": said}
                if response.get("status") != "completed":
                    self.last["error"] = ((response.get("status_details") or {}).get("error") or {}).get("code") or "failed"
                    return None
                return parse(calls[0]) if len(calls) == 1 else None

    def _count(self, **values):
        with self._state:
            for key, value in values.items():
                self._usage[key] += value

    def usage(self):
        with self._state:
            return self._usage.copy()

    def close(self):
        with self._state:
            self._closed = True
            ws, self._ws = self._ws, None
            self._state.notify_all()
        if ws is not None:
            ws.close()
