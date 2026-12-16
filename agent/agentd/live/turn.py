"""Dispatch one foreground reply in order, off the WebSocket reader. A new user turn revokes this lease."""
import logging
import queue
import secrets
import threading
import time

from infra import plugins
from live.commands import ACTIONS, Command, MAX_LINES
from live.desktop import (Desktop, Refused, FORMATS, check_intent, explicit_result, format_controls, format_requested,
                          insertion_verified, mentioned, toggle_verified,
                          named, resolve, visible)
from live.provider import Say

LOG = logging.getLogger(__name__)
# Speak only a local observation. The model may predict the desired outcome before the app receives any input.
_MESSAGES = {
    "verified": ("已经核对好了。", "I checked the result.", "結果を確認しました。"),
    "already": ("这里已经是你要的状态了。", "It's already set that way.", "すでに設定されています。"),
    "sent": ("操作已发出，还没能核实结果。", "I sent the input but couldn't verify the result.", "操作しましたが、結果は未確認です。"),
    "ambiguous": ("有几个可能的位置，请再指明一下。", "Which of these did you mean?", "どの項目のことですか？"),
    "not_found": ("没找到这个控件，我先停下了。", "I couldn't locate that control, so I stopped.", "項目が見つからないので止めました。"),
    "focus": ("我读不到选区，请检查编辑器的辅助功能并选中要改的文字。", "I can't read the selection. Check editor accessibility and select the text.", "選択範囲が読めません。エディターのアクセシビリティを確認して、文字を選択してください。"),
    "format_save": ("选中部分的格式已核对，保存结果还需确认。", "I verified the formatting and requested a save.", "選択範囲の書式を確認して、保存を指示しました。"),
    "format": ("选中部分的格式已经核对好了。", "I verified the formatting on your selection.", "選択範囲の書式を確認しました。"),
    "save_sent": ("已核对修改内容，保存结果还需确认。", "I verified the edit. Saving is still unconfirmed.", "変更は確認しました。保存結果は未確認です。"),
    "shown": ("位置已经标出来了。", "I marked the location.", "場所を示しました。"),
    "user_paused": ("你接手了，我先停在这儿。", "I'll leave it to you.", "ここでお任せします。"),
    "computer_use_off": ("请先在设置里开启电脑操作。", "Turn on computer control in Settings first.", "設定でパソコン操作をオンにしてください。"),
    "browser_driver_required": ("这个网页需要浏览器连接，我可以先指给你看。", "This page needs a browser connection. I can point things out.", "ブラウザー接続が必要です。場所は案内できます。"),
    "review": ("请在协作栏确认这一步。", "Please review this step in the panel.", "パネルでこの操作を確認してください。"),
    "declined": ("这一步没有执行。", "I skipped this step.", "この操作は行いませんでした。"),
    "read_only": ("我没动手。请再说清楚要我做什么。", "I didn't act. What would you like me to do?", "操作していません。もう一度お願いします。"),
    "invalid": ("这一步我没听清，先停一下。", "I couldn't understand this step, so I stopped.", "この操作を判断できないので止めました。"),
    "unavailable": ("现在没法继续操作，请检查目标窗口和权限。", "I stopped. Check the window and permissions.", "対象ウィンドウと権限を確認してください。"),
}


def message(code, language, expected=""):
    index = {"en": 1, "ja": 2}.get(language, 0)
    if code == "verified" and expected:
        return (f"我核对过了，窗口显示「{expected}」。", f'The window now shows “{expected}”.',
                f"「{expected}」と表示されています。")[index]
    return _MESSAGES.get(code, _MESSAGES["unavailable"])[index]


class Turn:
    def __init__(self, owner, live, mode, frame, goal):
        self.owner, self.live = owner, live
        self.mode, self.goal = mode, goal
        self.revision = live.revision
        self.frame = frame
        self.started = time.monotonic()
        self.cancelled = threading.Event()
        self.transcribed = threading.Event()
        self.reviewed = threading.Event()
        self.review_id = None
        self.input_id = secrets.token_hex(12)
        self.approved = False
        self.queue = queue.Queue(MAX_LINES + 2)
        self.desktop = None
        self.receipts = []
        self.sent = set()
        self.expected = ""
        self.result = None
        self._mouse = self._pen = None
        self._waiting = None
        self._spoken = self._marked = False
        self._continued = 0

    def start(self):
        threading.Thread(target=self._run, name="live-commands", daemon=True).start()

    def current(self):
        return self.live.turn is self and not self.cancelled.is_set() and not self.live.done.is_set() and \
            self.owner.enabled() and not self.owner._paused()

    def cancel(self):
        self.cancelled.set()
        self.transcribed.set()
        self.reviewed.set()
        if self.desktop:
            self.desktop.cancel()
        try:
            self.queue.put_nowait(None)
        except queue.Full:
            pass

    def submit(self, event):
        try:
            self.queue.put_nowait(event)
        except queue.Full:
            self.cancel()

    def _show(self, callback):
        with self.owner._lock:
            if not self.current():
                raise Refused("interrupted")
            callback(self.live.reactor)

    def _speak(self, text, final=False):
        self._spoken = True
        self._show(lambda r: r.say(Say(text, final, self.live.high_water, self.revision)))

    def _record(self, entry, **values):
        entry.update(values)
        self.live.session.feedback(self.revision, [dict(e) for e in self.receipts])

    def _review(self, action, command, frame):
        # Authorize only the proposed operation. Never re-resolve it on a different control after a panel click.
        if action.params.get("text"):
            label = action.params["text"]
        else:
            label = action.title or command.op
        if len(label) > 100:
            raise Refused("declined")
        before = self.desktop.view
        with self.owner._lock:
            if not self.current():
                raise Refused("interrupted")
            self.review_id = secrets.token_hex(12)
            self.approved = False
            self.reviewed.clear()
            self.owner._notice(self.live, "review", token=self.review_id, label=label)
        if not self.reviewed.wait(45) or not self.approved or not self.current():
            raise Refused("declined")
        self.desktop.close()
        self.desktop = Desktop(self.owner._controller(), frame, self.current)
        self.desktop.open()
        after = self.desktop.view
        if any(before.get(k) != after.get(k) for k in ("target", "tree", "focused", "selected_text")) or \
                resolve(command, frame, after, self.goal) != action:
            raise Refused("target_changed")

    def _action(self, command, frame):
        op = command.op
        receipt = {"op": op, "planned": True, "sent": False, "verified": False, "actor": None}
        self.receipts.append(receipt)
        if self.mode != "act" or not self.desktop:
            raise Refused("read_only")
        if self.goal is None:
            self.transcribed.wait(10)
        check_intent(command, self.goal)
        if not self.current():
            raise Refused("interrupted")
        if self.result == "verified" or len(self.receipts) > MAX_LINES:
            raise Refused("invalid")
        old = self.desktop.view
        action = resolve(command, frame, old, self.goal)
        if action.toggle:
            receipt["format"], receipt["on"] = action.toggle
        if action.toggle and self._initial.get("selected_text") != old.get("selected_text"):
            raise Refused("focus")
        if action.rect:
            self._show(lambda r: r.target(frame, action.rect, action.title))
        if action.already:
            self._record(receipt, verified=True, reason="already")
            self.result = "already"
            return
        # A replay or a late duplicate is never another grant, even if a receipt was lost.
        identity = (op, action.title or command.args)
        if identity in self.sent:
            self._record(receipt, reason="duplicate")
            return
        if action.review:
            self._review(action, command, frame)
        if not self.current():
            raise Refused("interrupted")
        self.sent.add(identity)
        start = time.monotonic()
        if len(self.sent) == 1:
            self.live.timings.elapsed("submit_to_first_action", self.started, seq=command.seq, turn=self.revision)
        self._record(receipt, sent=None, reason="pending")
        after = self.desktop.perform(action)
        self.live.timings.elapsed("action_to_readback", start, seq=command.seq, turn=self.revision)
        if not after.get("action_id"):
            raise Refused("unverified")
        if after.get("user_acted"):
            self._record(receipt, sent=True, actor="assistant", reason="user_paused")
            raise Refused("user_paused")
        if after.get("readback_pending"):
            self._record(receipt, sent=True, actor="assistant", verified=after.get("verified") is True, reason="readback_pending")
            self.result = self._reported_action(command)
            raise Refused("readback_pending")
        verified = after.get("verified") is True
        if action.toggle:
            verified = toggle_verified(action, old, after)
            if not verified and self.owner._new_picture(self, time.time(), .45):
                verified = toggle_verified(action, old, self.desktop.observe())
        if not verified and op == "insert":
            verified = insertion_verified(old, after, action.params["text"])
        if not verified and op == "fill":
            verified = resolve(command, frame, after, self.goal).already
        self._record(receipt, sent=True, actor="assistant", verified=verified,
                     reason="readback" if verified else "dispatched")
        if action.rect:
            self._show(lambda r: r.pressed(frame, action.rect))
        self.result = self._reported_action(command)
        if (action.toggle or op in ("fill", "insert")) and not verified:
            # Never retry a write or continue past text whose insertion was not confirmed.
            raise Refused("unverified")

    def _reported_action(self, command):
        if command.op == "key" and command.args[0] in ("cmd+s", "ctrl+s"):
            edits = self.receipts[:-1]
            if edits and all(r["verified"] for r in edits):
                if all("format" in r for r in edits):
                    return "format_save"
                if all(r["op"] in ("fill", "insert") for r in edits):
                    return "save_sent"
        return "sent"

    def _check(self, expected):
        if self.result == "already":
            return
        if not self.desktop or not self.receipts or self.receipts[-1]["sent"] is not True:
            raise Refused("read_only")
        if not visible(self.desktop.view, expected):
            # Re-read only after a newer picture, never treat a changed clock as success.
            frame = self.owner._new_picture(self, time.time(), .8)
            if not frame or not visible(self.desktop.observe(), expected):
                raise Refused("unverified")
        if visible(self._initial, expected):
            raise Refused("unverified")
        self._record(self.receipts[-1], verified=True, reason="target_readback")
        self.result = "verified"
        self.expected = expected

    def _handle(self, command):
        op, args = command.op, command.args
        frame = self.live.frames.get(command.seq)
        if frame is None or self._waiting is not None:
            raise Refused("stale_snapshot")
        if op == "invalid" or self._pen and op not in ("stroke", "lift", "release") or \
                self._mouse and op not in ("move", "up", "release"):
            raise Refused("invalid")
        if op == "say":
            # A speculative completion statement cannot outrun the native readback.
            if not self.receipts and self.mode != "act":
                self._speak(args[0])
            elif not self.receipts and self.mode == "act":
                # Never play a model's unsubstantiated success announcement as the result of a write.
                self._answer = message("read_only", self.owner._language())
        elif op == "check":
            self._check(args[0])
        elif op == "wait":
            self._waiting = max(frame["captured_at"], args[0] if args else 0)
        elif op == "pen":
            key, x, y, speed = args
            self._pen = (key, speed, [(x, y)], command.seq)
        elif op in ("stroke", "lift"):
            if not self._pen or self._pen[3] != command.seq:
                raise Refused("invalid")
            key, speed, points, seq = self._pen
            if op == "stroke":
                points.append(args)
            else:
                if len(points) < 2:
                    raise Refused("invalid")
                self._pen = None
                self._handle(Command("ink", (key, speed, points), seq, command.revision))
        elif op == "down":
            # Never leave an OS button held over a network round trip. Commit the bounded drag at up.
            if self.mode != "act" or self._mouse:
                raise Refused("invalid")
            self._mouse = [*args[:2], *args[:2]]
        elif op == "move" and self._mouse:
            self._mouse[2:] = args[:2]
        elif op == "up":
            if not self._mouse:
                raise Refused("invalid")
            self._action(Command("drag", tuple(self._mouse), command.seq, command.revision), frame)
            self._mouse = None
        elif op == "release":
            self._mouse = self._pen = None
        elif op in ACTIONS:
            self._action(command, frame)
        elif op == "erase":
            self._show(lambda r: r.unmark(args[0]))
        elif op == "handoff":
            raise Refused("unsupported")
        else:
            self._marked = True
            if op == "point" and self.frame:
                if self.desktop is None and self.frame and self.frame["pid"] and plugins.on("screen_reading"):
                    self._prepare(optional=True)
                if self.desktop:
                    match = named(self.desktop.view, args[4]) if len(args) > 4 else []
                    direct = mentioned(self.desktop.view, self.goal)
                    if not direct:
                        direct = [c for kind in FORMATS if format_requested(kind, self.goal)
                                  for c in format_controls(self.desktop.view, kind)]
                    if len(direct) == 1:
                        match = direct
                    if len(match) == 1 and match[0].rect:
                        self._show(lambda r: r.target(frame, match[0].rect, match[0].label))
                        return
            self._show(lambda r: r.draw(command, frame, with_speech=self.mode == "guide"))

    def _prepare(self, optional=False):
        self.desktop = Desktop(self.owner._controller(), self.frame, self.current)
        try:
            self.desktop.open()
            self._initial = self.desktop.view
        except Refused:
            self.desktop.close()
            self.desktop = None
            if not optional:
                raise

    def _commands(self):
        if self.mode == "act":
            if not plugins.on("computer_use"):
                raise Refused("computer_use_off")
            self._prepare()
        while self.current():
            event = self.queue.get(timeout=40)
            if not self.current() or event is None:
                return
            if isinstance(event, Command):
                self._handle(event)
                continue
            if self._mouse or self._pen:
                raise Refused("invalid")
            if self._waiting is not None and self.result != "verified":
                self._continued += 1
                if self._continued > 8 or not self.owner._new_picture(self, self._waiting, 2):
                    raise Refused("unverified")
                self._waiting = None
                if self.desktop:
                    self.desktop.observe()
                self.live.session.feedback(self.revision, self.receipts, resume=True)
                continue
            expected = explicit_result(self.goal)
            if self.result == "sent" and expected:
                self._check(expected)
            if self.result == "sent" and all(r["verified"] or r.get("reason") == "duplicate" for r in self.receipts):
                self.result = "verified"
            return

    def _run(self):
        self._answer = ""
        try:
            self._commands()
        except Refused as exc:
            if self.receipts and self.receipts[-1].get("sent") is not True:
                self._record(self.receipts[-1], reason=exc.code)
            if exc.code == "readback_pending" or exc.code == "invalid" and self.result == "verified":
                pass
            elif exc.code == "invalid" and self.sent and explicit_result(self.goal):
                try:
                    self._check(explicit_result(self.goal))
                except Refused:
                    self.result = "sent"
            else:
                self.result = "sent" if exc.code in ("invalid", "unverified") and self.sent else exc.code
        except Exception:
            LOG.exception("live command stream failed")
            self.result = "unavailable"
        finally:
            if self.desktop:
                self.desktop.close()
        with self.owner._lock:
            if not self.current():
                return
            if self.result == "verified" and self.receipts and all("format" in r and r["verified"] for r in self.receipts):
                self.result = "format"
            if self._marked and not self._spoken and not self._answer and not self.result:
                self.result = "shown"
            if self.result:
                text = message(self.result, self.owner._language(), self.expected)
                self.live.reactor.say(Say(text, True, self.live.high_water, self.revision))
            elif self._answer:
                self.live.reactor.say(Say(self._answer, True, self.live.high_water, self.revision))
            else:
                self.live.reactor.end()
            self.live.receipts = [dict(e) for e in self.receipts]
            self.live.turn = None
            self.owner._notice(self.live, "ready")
