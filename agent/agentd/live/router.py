"""Routing and act judgements on independent lanes of one warm connection."""
import json
import threading
import time

from infra.schema import nullable, problems
from live import provider, stream
from live.desktop import KINDS

ROUTES = ("ask", "guide", "act", "handoff", "stop")
WHEN = ("now", "instead", "after")
TARGETS = ("app", "website", "search")
BANS = (*KINDS, "save")
JUDGE_SECONDS = 3  # OpenAI, before the background engine (usually 2 to 3 s)
CHAT_JUDGE_SECONDS = 6
BUDGET = 1.2  # seconds a request waits for the router before she only looks and answers

TOOL = {"type": "function", "strict": True, "name": "route", "description": "Say where this request goes. Call it exactly once.",
        "parameters": {"type": "object", "additionalProperties": False,
                       "required": ["route", "view", "steps", "target", "each_step", "bans", "when"],
                       "properties": {
            "route": {"type": "string", "enum": list(ROUTES)},
            "view": {"type": "boolean", "description": "true when answering needs the user's screen"},
            "steps": {"type": "string", "enum": ["one", "many"],
                      "description": "many: an act that goes on over several screens until its goal is reached"},
            "target": nullable({"type": "object", "additionalProperties": False, "required": ["kind", "value"],
                       "description": "only for an act that is nothing but opening one app or website, or a search the user wants in the browser",
                       "properties": {"kind": {"type": "string", "enum": list(TARGETS)},
                                      "value": {"type": "string", "description": "copied from the request, word for word"}}}),
            "each_step": nullable({"type": "boolean", "description": "only when the user speaks of it: true when they want you to ask them before you act, false when they take that back"}),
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
each_step: true when the user wants to be asked, in whatever words, before every step or every click, or before the ordinary step they name. false when they take that back or say to go on without asking. null for every other request, when they want it only before something is sent, paid, deleted or given access (that is asked anyway), and when such words are only quoted.
bans: for an act, every kind the user told you not to do. Use [] if none.
- "send": send, post, publish, submit or hand in something.
- "pay": pay, buy, order, subscribe or transfer money.
- "delete": delete, empty, uninstall, format, discard changes, or cancel an order, a subscription or an account.
- "allow": grant a permission or access.
- "save": save.
target: only for an "act" that is nothing but opening one app, opening one website or a search the user wants in the browser; otherwise null, also when anything is to be done after opening. value is copied word for word from the request: the app's name, the address or the site's name, or the words to search for.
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


def parse(arguments, schema=TOOL["parameters"]):
    try:
        value = json.loads(arguments)
    except ValueError:
        return None
    if any(problems(schema, value)):
        return None
    return {key: item for key, item in value.items() if item is not None}


class Router:
    def __init__(self, key, model=provider.LUNA, connect=stream.connect, budget=BUDGET):
        self._key, self._model, self._connect, self.budget = key, model, connect, budget
        self._state = threading.Condition()
        self._ws = None
        self._pending = {}  # socket -> lanes, None while connecting
        self._closed = False
        self._usage = dict.fromkeys(("router_requests", "router_responses", "router_input_tokens",
                                     "router_output_tokens", "router_cached_tokens"), 0)
        with self._state:
            self._open()
        threading.Thread(target=self._expire, name="live-router-expire", daemon=True).start()

    def _open(self):
        if self._ws not in self._pending:
            self._pending[None] = {}
            threading.Thread(target=self._read, name="live-router", daemon=True).start()
        return self._pending[self._ws]

    def _drop(self, ws):
        pending = self._pending.pop(ws)
        for call in pending.values():
            call["answer"] = None
        pending.clear()
        if ws is self._ws:
            self._ws = None
        self._state.notify_all()
        if ws is not None:
            threading.Thread(target=ws.close, name="live-router-close", daemon=True).start()

    def _read(self):
        ws = None
        try:
            ws = self._connect(self._key)
            with self._state:
                if self._closed:
                    threading.Thread(target=ws.close, name="live-router-close", daemon=True).start()
                    return
                self._ws = ws
                self._pending[ws] = pending = self._pending.pop(None)
                threading.Thread(target=self._write, args=(ws, pending), name="live-router-send", daemon=True).start()
            while True:
                event = json.loads(ws.recv())
                kind = event["type"]
                if kind not in stream.TERMINAL and kind != "error":
                    continue
                result = event.get("response") or {}
                lane = event.get("stream_id") or result.get("stream_id")
                with self._state:
                    if ws not in self._pending:
                        return
                    if lane is None and len(pending) == 1:
                        lane = next(iter(pending))
                    if kind == "error" and lane is None:
                        raise provider.ProviderError(stream.error_code(event))
                    call = pending[lane]
                    self._sent(call)
                    if kind == "error":
                        if len(pending) == 1:
                            raise provider.ProviderError(stream.error_code(event))
                        call["answer"] = None
                        del pending[lane]
                        self._state.notify_all()
                        continue
                    usage = result.get("usage") or {}
                    tool = call["tool"]
                    if call["timings"]:
                        call["timings"].charge(usage, turn=call["revision"], status=kind.split(".")[1], model=call["model"])
                    else:
                        self._usage["router_responses"] += 1
                        self._usage["router_input_tokens"] += usage.get("input_tokens", 0)
                        self._usage["router_output_tokens"] += usage.get("output_tokens", 0)
                        self._usage["router_cached_tokens"] += (usage.get("input_tokens_details") or {}).get("cached_tokens", 0)
                    calls = [item["arguments"] for item in result.get("output") or []
                             if item["type"] == "function_call" and item["name"] == tool["name"]]
                    if "answer" not in call:
                        call["answer"] = parse(calls[0], tool["parameters"]) if kind == "response.completed" and len(calls) == 1 else None
                    del pending[lane]
                    self._state.notify_all()
        except Exception:
            with self._state:
                if ws in self._pending:
                    self._drop(ws)

    def _sent(self, call):
        # Either the write or its reply can reach the lock first.
        if "request" in call:
            del call["request"]
            if call["timings"]:
                call["timings"].count(turn=call["revision"], requests=1)
            else:
                self._usage["router_requests"] += 1

    def _write(self, ws, pending):
        while True:
            with self._state:
                if ws not in self._pending:
                    return
                for lane, call in pending.items():
                    if call.get("request") and time.monotonic() < call["deadline"]:
                        break
                else:
                    self._state.wait()
                    continue
                # The request holds queued input, is None during send, and is removed once counted.
                instructions, text = call["request"]
                call["request"] = None
                tool = call["tool"]
            try:
                stream.create(ws, call["model"], instructions, [stream.message(text)], 200,
                              stream_id=lane, tools=[tool], tool_choice={"type": "function", "name": tool["name"]})
            except Exception:
                with self._state:
                    if pending.get(lane) is call:
                        self._drop(ws)
                        return
            else:
                with self._state:
                    if pending.get(lane) is call:
                        self._sent(call)
            del instructions, text

    def _expire(self):
        with self._state:
            while not self._closed:
                deadline = None
                for ws, pending in list(self._pending.items()):
                    fresh = None
                    for lane, call in list(pending.items()):
                        until = call["deadline"]
                        if until > time.monotonic():
                            deadline = until if deadline is None else min(deadline, until)
                            continue
                        call["answer"] = None
                        if call.get("request"):
                            del pending[lane]
                        elif ws is self._ws:
                            # Late replies carry only a lane name. Reuse it on a fresh connection.
                            self._ws = None
                            fresh = self._open()
                        self._state.notify_all()
                    if fresh is not None:
                        for lane, call in list(pending.items()):
                            if call.get("request"):
                                fresh[lane] = pending.pop(lane)
                    if ws is not self._ws and all("answer" in call for call in pending.values()):
                        self._drop(ws)
                self._state.wait(None if deadline is None else max(0, deadline - time.monotonic()))

    def route(self, text, state, timeout=BUDGET, draft=None):
        return self._call(self._model, INSTRUCTIONS, f"State: {state}\nUser: {text}", TOOL, timeout, draft=draft)

    def judge(self, timings, revision, instructions, evidence, schema):
        tool = {"type": "function", "name": "judge", "description": "Give your answer. Call it exactly once.",
                "strict": True, "parameters": schema}
        return self._call(provider.TERRA if self._key else timings.model, instructions, json.dumps(evidence, ensure_ascii=False),
                          tool, JUDGE_SECONDS if self._key else CHAT_JUDGE_SECONDS, timings=timings, revision=revision)

    def _call(self, model, instructions, text, tool, timeout, *, draft=None, timings=None, revision=None):
        deadline = time.monotonic() + timeout
        with self._state:
            if self._closed:
                return None
            if draft is not None:
                for pending in self._pending.values():
                    for lane, older in list(pending.items()):
                        if older["draft"] == draft:
                            older["answer"] = None
                            if older.get("request"):
                                del pending[lane]
                self._state.notify_all()
            pending = self._open()
            if len(pending) == len(stream.LANES) and all("answer" in other for other in pending.values()):
                self._drop(self._ws)
                pending = self._open()
            lane = next((name for name in stream.LANES if name not in pending), None)
            if lane is None:
                return None
            pending[lane] = call = {"draft": draft, "tool": tool, "model": model,
                                    "timings": timings, "revision": revision, "deadline": deadline, "request": (instructions, text)}
            self._state.notify_all()
            self._state.wait_for(lambda: "answer" in call)
            return call["answer"] if time.monotonic() < deadline else None

    def usage(self):
        with self._state:
            return self._usage.copy()

    def close(self):
        with self._state:
            self._closed = True
            self._state.notify_all()
            for ws in list(self._pending):
                self._drop(ws)
