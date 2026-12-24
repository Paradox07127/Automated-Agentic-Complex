"""Where a collaboration request goes: only its words and one line of session state leave the device."""
import json
import threading
import time

from live import provider, realtime
from live.desktop import KINDS
from live.realtime import receive, send

ROUTES = ("ask", "guide", "act", "handoff", "stop")
WHEN = ("now", "instead", "after")
TARGETS = ("app", "website", "search")
BANS = (*KINDS, "save")
BUDGET = 1.2  # seconds a request waits for the router before she only looks and answers

# A forced function call: the realtime models do not keep to "the first line is one JSON object" in plain text.
TOOL = {"type": "function", "name": "route", "description": "Say where this request goes. Call it exactly once.",
        "parameters": {"type": "object", "additionalProperties": False, "required": ["route", "view", "steps", "when"],
                       "properties": {
            "route": {"type": "string", "enum": list(ROUTES)},
            "view": {"type": "boolean", "description": "true when answering needs the user's screen"},
            "steps": {"type": "string", "enum": ["one", "many"],
                      "description": "many: an act that goes on over several screens until its goal is reached"},
            "target": {"type": "object", "additionalProperties": False, "required": ["kind", "value"],
                       "description": "only for an act that is nothing but opening one app or website, or a search the user wants in the browser",
                       "properties": {"kind": {"type": "string", "enum": list(TARGETS)},
                                      "value": {"type": "string", "description": "copied from the request, word for word"}}},
            "each_step": {"type": "boolean", "description": "only when the user speaks of it: true when they want you to ask them before you act, false when they take that back"},
            "bans": {"type": "array", "items": {"type": "string", "enum": list(BANS)},
                     "description": "only for an act: what the user told you not to do while you carry it out"},
            "when": {"type": "string", "enum": list(WHEN),
                     "description": "instead: drop the operation in progress for another task; after: wait until it is done; always now when idle"}}}}

INSTRUCTIONS = """You are a desktop companion in a live session: you can see the user's screen and operate their computer for them. Decide where one request goes. Call the function `route` once.
route:
- "act": the user tells you to do something on the computer — any instruction or imperative, however short or casual: click, press, open, close, scroll, type, fill in, fix, change, format, continue, next, "do it", "handle this for me". Also a correction of what you are doing ("not that one, the left one").
- "guide": the user wants to do it themselves and asks you to show them: where is X, how do I X, teach me, show me, point to it.
- "ask": a question, a request for an explanation, a description or an opinion, small talk, looking something up on the web, or writing something for them to read. Asking what would happen, whether something is possible or what a control does is "ask", even when it names a risky action.
- "handoff": the user says to do a long task in the background, slowly, or to tell them when it is done.
- "stop": the user wants you to stop, wait or leave it, or refuses what you are doing ("don't delete anything").
If the user forbids acting ("don't click", "only tell me", "I'll do it myself"), never choose "act". A limit on part of a task ("fill it in but don't send it") is still "act", with bans.
view: true when the request is about something on the screen or needs the screen to carry out. false for general knowledge, chat, and whenever the user forbids looking at the screen.
steps: "many" for an act of two or more steps: several things to do in order, a count above one, "until X", or a whole task over several screens or fields (finish this setup, fill in this form). "one" for a single action however it is worded (next, continue, close this, click X, scroll down) and for every other route.
each_step: true when the user wants to be asked, in whatever words, before every step or every click, or before the ordinary step they name. false when they take that back or say to go on without asking. Left out for every other request, when they want it only before something is sent, paid, deleted or given access (that is asked anyway), and when such words are only quoted.
bans: for an act, every kind the user told you not to do:
- "send": send, post, publish, submit or hand in something.
- "pay": pay, buy, order, subscribe or transfer money.
- "delete": delete, empty, uninstall, format, discard changes, or cancel an order, a subscription or an account.
- "allow": grant a permission or access.
- "save": save.
target: only for an "act" that is nothing but opening one app, opening one website or a search the user wants in the browser; otherwise leave it out, also when anything is to be done after opening. value is copied word for word from the request: the app's name, the address or the site's name, or the words to search for.
when: the State line says "idle", or "operating: " and the start of the request you are carrying out right now. When idle, always "now". When operating:
- "now": a correction, change or addition to what you are doing ("not that one, the left one", "use my work address instead", "make the title bold too").
- "instead": the user wants you to drop what you are doing at once and do another task ("forget that, open my calendar instead").
- "after": a separate new task, or a question that can wait until what you are doing is done.
Examples:
User: 帮我把右上角的通知关掉 -> act, view true, steps one, when now
User: 往下翻一点 -> act, view true, steps one, when now
User: 下一页 -> act, view true, steps one, when now
User: 接着来 -> act, view true, steps one, when now
User: 帮我把这个安装程序一路装完 -> act, view true, steps many, when now
User: 打开计算器 -> act, view false, steps one, when now, target app 计算器
User: open the Blender website -> act, view false, steps one, when now, target website Blender
User: 帮我查一下手冲咖啡比例 -> ask, view false, steps one, when now
User: 在浏览器里搜手冲咖啡比例 -> act, view false, steps one, when now, target search 手冲咖啡比例
User: 打开设置把深色模式关掉 -> act, view true, steps many, when now
User: 把这封回复写好发出去 -> act, view true, steps many, when now
User: 把这个表填了，每一步都先问我 -> act, view true, steps many, when now, each_step true
User: 不用每步都问我，接着填 -> act, view true, steps many, when now, each_step false
User: 帮我把这封邮件写完，先别发，也别存 -> act, view true, steps many, when now, bans send save
User: hit the button that empties the trash -> act, view true, steps one, when now
User: 点一下确定 -> act, view true, steps one, when now
User: Where do I change the font size? -> guide, view true, steps one, when now
User: 这个选项是什么意思 -> ask, view true, steps one, when now
User: 不要看屏幕，番茄炒蛋先放什么 -> ask, view false, steps one, when now
User: ストップ、今はいい -> stop, view false, steps one, when now
Examples while operating:
State: operating: 把这个注册表填完 | User: 不对，邮箱填我的工作邮箱 -> act, view true, steps one, when now
State: operating: 点击保存草稿 | User: 这个按钮是干什么的 -> ask, view true, steps one, when after
State: operating: fill in the signup form | User: When you're done, open my calendar -> act, view false, steps one, when after"""

SESSION = {"type": "realtime", "output_modalities": ["text"], "instructions": INSTRUCTIONS,
           "reasoning": {"effort": "minimal"}, "max_output_tokens": 200,
           "tools": [TOOL], "tool_choice": {"type": "function", "name": "route"},
           "audio": {"input": {"format": {"type": "audio/pcm", "rate": 24000}, "turn_detection": None}}}


def parse(arguments):
    """The call's arguments, strictly; None when anything is missing or wrong."""
    try:
        value = json.loads(arguments)
    except ValueError:
        return None
    if not isinstance(value, dict) or set(value) - {"steps", "when", "target", "each_step", "bans"} != {"route", "view"} or \
            value["route"] not in ROUTES or not isinstance(value["view"], bool) or value.get("steps", "one") not in ("one", "many") or \
            value.get("when", "now") not in WHEN or not _target(value.get("target")) or \
            not isinstance(value.get("each_step", False), bool) or \
            not isinstance(value.get("bans", []), list) or any(kind not in BANS for kind in value.get("bans", [])):
        return None
    return value


def _target(value):
    return value is None or isinstance(value, dict) and set(value) == {"kind", "value"} and value["kind"] in TARGETS and \
        isinstance(value["value"], str)


class Router:
    def __init__(self, key, model=provider.MINI, connect=realtime._connect, budget=BUDGET):
        self._key, self._model, self._connect, self.budget = key, model, connect, budget
        self._calls = threading.Lock()  # one response at a time on the connection
        self._state = threading.Condition()
        self._ws = None
        self._opening = self._closed = False
        self._usage = dict.fromkeys(("router_requests", "router_responses", "router_input_tokens",
                                     "router_output_tokens", "router_cached_tokens"), 0)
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
            realtime.handshake(ws, SESSION)
        except Exception:
            if ws is not None:
                ws.close()
            ws = None
        with self._state:
            self._opening = False
            if not self._closed:
                self._ws, ws = ws, None
            self._state.notify_all()
        if ws is not None:
            ws.close()

    def route(self, text, state, timeout=BUDGET):
        deadline = time.monotonic() + timeout
        if not self._calls.acquire(timeout=timeout):
            return None
        try:
            self._open()
            with self._state:
                self._state.wait_for(lambda: self._ws is not None or not self._opening or self._closed,
                                     max(0, deadline - time.monotonic()))
                ws = None if self._closed else self._ws
            if ws is None or time.monotonic() >= deadline:
                return None
            try:
                return self._ask(ws, text, state, deadline)
            except Exception:
                with self._state:
                    if self._ws is ws:
                        self._ws = None
                threading.Thread(target=ws.close, name="live-router-close", daemon=True).start()
                return None
        finally:
            self._calls.release()

    def _ask(self, ws, text, state, deadline):
        send(ws, "response.create", response={"conversation": "none", "output_modalities": ["text"], "input": [
            {"type": "message", "role": "user", "content": [
                {"type": "input_text", "text": f"State: {state}\nUser: {text}"}]}]})
        self._count(router_requests=1)
        while True:
            event = receive(ws, deadline)
            kind = event["type"]
            if kind == "error":
                raise provider.ProviderError("realtime_error")
            if kind == "response.done":
                response = event.get("response") or {}
                usage = response.get("usage") or {}
                self._count(router_responses=1, router_input_tokens=usage.get("input_tokens") or 0,
                            router_output_tokens=usage.get("output_tokens") or 0,
                            router_cached_tokens=(usage.get("input_token_details") or {}).get("cached_tokens") or 0)
                calls = [item.get("arguments") or "" for item in response.get("output") or []
                         if item.get("type") == "function_call" and item.get("name") == "route"]
                if response.get("status") != "completed":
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
