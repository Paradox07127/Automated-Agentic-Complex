"""Dispatch one foreground reply in order, off the WebSocket reader. A new user turn revokes this lease."""
import logging
import queue
import secrets
import threading
import time

from infra import plugins
from live.commands import ACTIONS, Command, MAX_LINES
from live.desktop import (Action, Desktop, Refused, FORMATS, background_request, check_intent, controls, copies_title, draft_field, explicit_result,
                          edit_anchor, format_controls, format_requested, insertion_verified, mentioned, named, resolve,
                          same_edit, same_selection, switch_verified, toggle_verified, visible, window_title)
from live.guidance import Practice, progress
from live.provider import Say

LOG = logging.getLogger(__name__)
# Speak only a local observation. The model may predict the desired outcome before the app receives any input.
_MESSAGES = {
    "composition_active": ("你还在选字，我先停下了。", "I paused while you're composing text.", "入力の変換中なので止めました。"),
    "corrected": ("已核对你改过的文字，后面的操作先停下了。", "I checked your corrected text and paused the remaining steps.", "修正した文字を確認し、続きの操作は止めました。"),
    "desktop_busy": ("另一项任务正在操作电脑，我先停下了。", "Another task is using the desktop. I've paused.", "別のタスクが操作中なので止めました。"),
    "manual": ("编辑器可能会自动改动格式。我把原文放在协作栏了，还没有写入。", "The editor may reformat this. The text is in the panel. I didn't insert it.", "自動整形される可能性があるので、入力せずパネルに原文を置きました。"),
    "background": ("任务已交给后台，进度可以在任务页查看。", "I queued it. Follow progress in Tasks.", "バックグラウンドで受け付けました。進捗はタスクで確認できます。"),
    "background_off": ("请先开启个人助理并设置后台任务模型。", "Enable the personal assistant and set a background model first.", "パーソナルアシスタントをオンにして、バックグラウンド用のモデルを設定してください。"),
    "job_done": ("后台任务有结果了，请到任务页查看。", "Your result is ready in Tasks.", "タスクに結果が届きました。"),
    "job_failed": ("后台任务没完成，原因在任务页里。", "The background task didn't finish. See Tasks for details.", "バックグラウンド処理は完了しませんでした。タスクで理由を確認できます。"),
    "job_waiting": ("后台任务需要你确认，请看任务页。", "The background task needs your input in Tasks.", "タスクに確認が必要です。"),
    "outside_target": ("目标不在当前可操作的窗口里。", "The target is outside the active window.", "操作できるウィンドウの外です。"),
    "disabled": ("这个控件现在不能操作。", "That control is disabled.", "この項目は今は操作できません。"),
    "draft": ("左窗标题已经填入右窗草稿，核对过了，没有发送。", "I checked the right draft. It has the left title and is unsent.", "左のタイトルを右の下書きに入れて確認しました。送信していません。"),
    "source": ("请把来源窗口放在左侧，右侧打开空白草稿并保持在前台。", "Keep one visible source on the left and an empty draft in front on the right.", "左に参照元を一つ、右の手前に空の下書きを開いてください。"),
    "target_changed": ("窗口或选区变了，我停下了。", "The window or selection changed. I've stopped.", "ウィンドウか選択範囲が変わったので止めました。"),
    "voice_target": ("录音时没能确认操作目标。请先选好目标，再说一次。",
                     "I couldn't confirm the target while you spoke. Select it and try again.",
                     "録音中に操作対象を確認できませんでした。対象を選んでもう一度話してください。"),
    "stale_snapshot": ("画面已经变化，请重新指明位置。", "The view changed. Please point it out again.", "画面が変わりました。もう一度指定してください。"),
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
        self.voice = mode == "act" and goal is None
        self._anchor = live.voice_anchor if self.voice else None
        self.revision = live.revision
        self.frame = frame
        self.first_seq = live.last[0] if live.last else None
        self.started = time.monotonic()
        self.cancelled = threading.Event()
        self.transcribed = threading.Event()
        self.reviewed = threading.Event()
        self.practice = None
        self.attempted = threading.Event()
        self.review_id = None
        self.review_text = None
        self.corrected = False
        self.input_id = secrets.token_hex(12)
        self.approved = False
        self.queue = queue.Queue(MAX_LINES + 2)
        self.desktop = None
        self.receipts = []
        self.sent = set()
        self.expected = ""
        self.result = None
        self.manual = None
        self._mouse = self._pen = None
        self._waiting = None
        self._last_action = 0
        self._last_rect = None
        self._spoken = self._marked = False
        self._progress = 0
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
        self.attempted.set()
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
            return callback(self.live.reactor)

    def _speak(self, text, final=False):
        self._spoken = True
        self._show(lambda r: r.say(Say(text, final, self.live.high_water, self.revision)))

    def _record(self, entry, **values):
        entry.update(values)
        self.live.session.feedback(self.revision, [dict(e) for e in self.receipts])

    def _review(self, action, command, frame):
        # Authorize only the proposed operation. Never re-resolve it on a different control after a panel click.
        language = {"en": 1, "ja": 2}.get(self.owner._language(), 0)
        name = {
            "insert_text": ("替换选区或在光标处输入", "Replace selection or insert", "選択範囲を置換または入力"),
            "set_value": ("填写并替换原内容", "Replace field contents", "入力欄の内容を置換"),
            "key": ("按键", "Press keys", "キーを押す"), "drag": ("拖动", "Drag", "ドラッグ"),
            "right_click": ("右键点击", "Right-click", "右クリック"), "double_click": ("双击", "Double-click", "ダブルクリック"),
        }.get(action.params["action"], ("点击", "Click", "クリック"))[language]
        editable = action.params.get("text")
        value = action.title if editable is None else ""
        label = f"{name}  {value}" if value else name
        if action.params["action"] == "drag":
            p = action.params
            label += f'  ({p["x"]:.0f}, {p["y"]:.0f}) → ({p["to_x"]:.0f}, {p["to_y"]:.0f})'
        before = self.desktop.view
        title = window_title(before)
        if title:
            label = title + "\n" + label
        self._approve(label, editable)
        self.desktop.close()
        self.desktop = Desktop(self.owner._controller(), frame, self.current)
        self.desktop.acquire()
        after = self.desktop.view
        if before["target"] != after["target"] or before["tree"] != after["tree"] or not same_edit(before, after) or \
                resolve(command, frame, after, self.goal) != action:
            raise Refused("target_changed")

        if editable is not None and self.review_text != editable:
            # The user changed just this value. Rebind only that argument, with no authority over later steps.
            self.corrected = True
            corrected = Command(command.op, (*command.args[:-1], self.review_text), command.seq, command.revision)
            try:
                return resolve(corrected, frame, after, self.goal)
            except Refused as exc:
                if exc.code == "manual":
                    self.manual = self.review_text
                raise
        return action

    def _approve(self, label, editable=None):
        with self.owner._lock:
            if not self.current():
                raise Refused("interrupted")
            self.review_id = secrets.token_hex(12)
            self.review_text = editable
            self.approved = False
            self.reviewed.clear()
            self.owner._notice(self.live, "review", token=self.review_id, label=label,
                               **({"proposal": editable} if editable is not None else {}))
        if not self.reviewed.wait(45) or not self.approved or not self.current():
            raise Refused("declined")

    def _handoff(self):
        if self.mode != "act" or self.receipts:
            raise Refused("read_only")
        if self.goal is None:
            self.transcribed.wait(10)
        if not background_request(self.goal):
            raise Refused("read_only")
        controller = self.owner._controller()
        if not controller or not plugins.on("personal_agent") or controller.jobs is None:
            raise Refused("background_off")
        label = {"en": "Send this request to your background model", "ja": "バックグラウンド用のモデルに依頼"}.get(
            self.owner._language(), "将这段请求交给后台任务模型")
        self._approve(f"{label}\n{self.goal}")
        try:
            # No model-authored assignment, screenshots, folder grant, conversation history or desktop lease.
            job = controller.submit_job(self.goal[:200], self.goal, self.goal, conversation_id=None,
                                        valid=lambda: self.current() and plugins.on("personal_agent"))
        except ValueError:
            raise Refused("background_off") from None
        self.owner._track(self.live, controller, job["job_id"])
        self.result = "background"

    def _practice(self):
        # Keep the read-only lease alive. A real click or keystroke wakes this check once, never a moving clock.
        with self.owner._lock:
            if not self.current():
                return
            self.live.reactor.end()
            self.owner._notice(self.live, "practice", token=self.input_id)
        if not self.attempted.wait(60) or not self.current():
            return
        outcome = self.practice.result(self.desktop.observe(), self.owner._language())
        if outcome:
            verified, text = outcome
            self.receipts.append({"op": "format", "format": self.practice.kind, "actor": "user",
                                  "planned": True, "sent": False, "verified": verified})
            self._show(lambda r: r.interrupt())
            self._speak(text, final=True)

    def _copy_title(self, frame, receipt):
        # The right editor stays in front. The source lease is read-only and does not share a snapshot
        # or text with the model. Neither a title from OCR nor any model-supplied string is trusted.
        source = frame.get("left")
        if not source or not frame.get("focus") or self.sent:
            raise Refused("source")
        previous = draft_field(self.desktop.view)
        left = Desktop(self.owner._controller(), source, self.current, read_only=True)
        try:
            left.acquire()
            title = window_title(left.view)
            if not title or len(title) > 120 or any(c in title for c in ("\n", "\r", "…", "\x00")):
                raise Refused("source")
            if previous.value and previous.value != title:
                raise Refused("source")
            current = self.desktop.observe()
            if draft_field(current) != previous or not same_edit(self._initial, current):
                raise Refused("target_changed")
            if title != window_title(left.observe()):
                raise Refused("target_changed")
            self._record(receipt, source_verified=True)
            return Action({"action": "set_value", "element_id": previous.id, "text": title},
                          previous.rect, previous.label, already=previous.value == title)
        finally:
            left.close()

    def _action(self, command, frame):
        op = command.op
        receipt = {"op": op, "planned": True, "sent": False, "verified": False, "actor": None}
        self.receipts.append(receipt)
        if self.mode != "act" or not self.desktop:
            raise Refused("read_only")
        old = self.desktop.view
        preflight = None
        if self.goal is None:
            waiting = time.monotonic()
            # Read only. A late transcript, selection drift or a takeover can still veto the entire step.
            if self._anchor and edit_anchor(old) == self._anchor and op in ("click", "format", "insert", "key", "fill"):
                latest = self.desktop.observe()
                if not same_edit(old, latest):
                    raise Refused("target_changed")
                if self.transcribed.is_set():
                    preflight = latest
            self.live.timings.elapsed("action_preflight", waiting, turn=self.revision)
            waiting = time.monotonic()
            self.transcribed.wait(10)
            self.live.timings.elapsed("action_wait_for_transcript", waiting, turn=self.revision)
        check_intent(command, self.goal)
        if not self.current():
            raise Refused("interrupted")
        if self.voice and not self.sent:
            if self._anchor is None:
                raise Refused("voice_target")
            if edit_anchor(self._initial) != self._anchor:
                raise Refused("target_changed")
        if self.result == "verified" or len(self.receipts) > MAX_LINES:
            raise Refused("invalid")
        copying = copies_title(self.goal)
        if copying:
            if op not in ("fill", "insert", "draft_title"):
                raise Refused("read_only")
            receipt["op"] = "draft_title"
            action = self._copy_title(frame, receipt)
        else:
            try:
                action = resolve(command, frame, old, self.goal)
            except Refused as exc:
                # After a verified expansion, a named control may mount on the next paint. Only
                # resolve an explicitly requested, not-yet-sent step. Never retry an input.
                prior = self.receipts[-2] if len(self.receipts) > 1 else None
                if exc.code in ("not_found", "disabled") and prior and prior["sent"] and prior["verified"] and \
                        op == "click" and len(command.args) == 1 and (op, command.args[0]) not in self.sent and \
                        self.owner._new_picture(self, self._last_action, .8):
                    latest = self.desktop.observe()
                    if not same_edit(old, latest):
                        raise Refused("target_changed") from None
                    action = resolve(command, frame, latest, self.goal)
                    if action.title not in self.goal:
                        raise Refused("target_changed") from None
                    old = latest
                elif exc.code == "manual":
                    # No synthesis or automatic paste. A copyable preview may only contain the user's literal.
                    if command.args[-1] not in self.goal:
                        raise Refused("read_only") from None
                    self.manual = command.args[-1]
                    raise
                else:
                    if exc.code == "ambiguous" and op == "click":
                        candidates = [c for c in named(old, command.args[-1]) if c.rect]
                        if len(candidates) > 1:
                            self._show(lambda r: r.candidates(frame, candidates))
                    raise
            if "x" in action.params and self.live.last[0] != command.seq:
                raise Refused("stale_snapshot")
            if action.toggle or action.switch is not None or op in ("insert", "fill", "key", "click", "right", "double"):
                # A selection can drift without a keyboard or mouse event, e.g. an editor finishing a refresh.
                latest = preflight or self.desktop.observe()
                if not same_edit(old, latest):
                    raise Refused("target_changed")
                refreshed = resolve(command, frame, latest, self.goal)
                if refreshed != action:
                    raise Refused("target_changed")
                old = latest
        if action.toggle:
            receipt["format"], receipt["on"] = action.toggle
        if action.toggle and not same_selection(self._initial, old):
            raise Refused("focus")
        if action.rect:
            self._show(lambda r: r.target(frame, action.rect, action.title))
        if action.already:
            self._record(receipt, verified=True, reason="already")
            self.result = "sent" if self.sent else "already"
            return
        # A replay or a late duplicate is never another grant, even if a receipt was lost.
        identity = (op, action.title or command.args)
        if identity in self.sent:
            self._record(receipt, reason="duplicate")
            return
        if action.review:
            action = self._review(action, command, frame)
            if action.already:
                self._record(receipt, verified=True, reason="already")
                self.result = "already"
                return
            old = self.desktop.view
        if not self.current():
            raise Refused("interrupted")
        if "x" in action.params and self.live.last[0] != command.seq:
            raise Refused("stale_snapshot")
        self.sent.add(identity)
        start = time.monotonic()
        if len(self.sent) == 1:
            self.live.timings.elapsed("submit_to_first_action", self.started, seq=command.seq, turn=self.revision)
        self._record(receipt, sent=None, reason="pending")
        self._last_rect = action.rect
        self._last_action = time.time()
        after = self.desktop.perform(action)
        self.live.timings.elapsed("action_to_readback", start, seq=command.seq, turn=self.revision)
        if not after.get("action_id"):
            raise Refused("unverified")
        # Preserve a native acceptance even if the target disappears during a second read.
        receipt.update(sent=True, actor="assistant", reason="dispatched")
        if after.get("user_acted"):
            self._record(receipt, sent=True, actor="assistant", reason="user_paused")
            raise Refused("user_paused")
        # A native dispatch can be acknowledged well before the effect is readable.
        if action.rect:
            self._show(lambda r: r.pressed(frame, action.rect, action.params))
        if after.get("readback_pending"):
            self._record(receipt, sent=True, actor="assistant", verified=after.get("verified") is True, reason="readback_pending")
            self.result = self._reported_action(command)
            raise Refused("readback_pending")
        def matches(view):
            if action.toggle:
                return toggle_verified(action, old, view)
            if action.switch is not None:
                return switch_verified(action, view)
            if copying:
                field = draft_field(view)
                return field.id == action.params["element_id"] and field.value == action.params["text"]
            if op == "insert":
                return after.get("verified") is True or insertion_verified(old, view, action.params["text"])
            if op == "fill":
                return after.get("verified") is True or any(c.id == action.params["element_id"] and c.rect == action.rect
                    and c.value == action.params["text"].replace("\n", "\\n") for c in controls(view))
            return after.get("verified") is True

        required = copying or action.toggle or action.switch is not None or op in ("fill", "insert")
        verified = matches(after)
        if required and not verified and self.owner._new_picture(self, self._last_action, .45):
            verified = matches(self.desktop.observe())
        self._record(receipt, sent=True, actor="assistant", verified=verified,
                     reason="readback" if verified else "dispatched")
        if verified and action.rect:
            self._show(lambda r: r.confirmed(frame, action.rect))
        self._show(lambda r: r.fade_actions())
        if verified and action.toggle:
            with self.owner._lock:
                if self.current():
                    self.owner._notice(self.live, "acting", token=self.input_id,
                                       hint=progress(self.receipts, self.owner._language()))
        self.result = self._reported_action(command)
        if self.corrected and verified:
            self.result = "corrected"
        if copying and verified:
            self.result = "draft"
        if required and not verified:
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
            frame = self.owner._new_picture(self, self._last_action, .8)
            if not frame or not visible(self.desktop.observe(), expected):
                raise Refused("unverified")
        if visible(self._initial, expected):
            raise Refused("unverified")
        self._record(self.receipts[-1], verified=True, reason="target_readback")
        self.result = "verified"
        self.expected = expected
        if self._last_rect:
            self._show(lambda r: r.confirmed(self.frame, self._last_rect))

    def _handle(self, command):
        op, args = command.op, command.args
        frame = self.live.frames.get(command.seq)
        # A busy 60 Hz view can evict a reply's source before its last line. Geometry changes invalidate
        # the whole turn. Only non-coordinate operations with an independent native check can outlive it.
        if frame is None and self.first_seq is not None and self.first_seq <= command.seq <= self.live.high_water and (
                op in ("say", "format", "insert", "key", "check", "draft_title", "handoff") or
                op in ("click", "fill") and len(args) == 1):
            frame = self.frame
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
            if explicit_result(self.goal) and explicit_result(self.goal) != args[0]:
                raise Refused("unverified")
            self._check(args[0])
        elif op == "wait":
            after = args[0] if args else 0
            if after >= 1e12:
                after /= 1000
            self._waiting = max(frame["captured_at"], after, self._last_action)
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
            self._handoff()
        else:
            self._marked = True
            if op == "point" and self.frame:
                if self.desktop is None and self.frame["pid"] and (plugins.on("screen_reading") or plugins.on("computer_use")):
                    self._prepare(optional=True)
                if self.desktop:
                    self.practice = None
                    match = named(self.desktop.view, args[4]) if len(args) > 4 else []
                    direct = mentioned(self.desktop.view, self.goal)
                    if not direct:
                        direct = [c for kind in FORMATS if format_requested(kind, self.goal)
                                  for c in format_controls(self.desktop.view, kind)]
                    if len(direct) == 1:
                        match = direct
                    if len(match) > 1:
                        self._show(lambda r: r.candidates(frame, [c for c in match if c.rect]))
                        raise Refused("ambiguous")
                    if len(match) == 1 and match[0].rect:
                        self._show(lambda r: r.target(frame, match[0].rect, match[0].label))
                        if self.mode == "guide":
                            lesson = Practice(match[0], self.desktop.view, self.goal)
                            if lesson.available:
                                self.practice = lesson
                        return
            if not self._show(lambda r: r.draw(command, frame, with_speech=self.mode != "act")):
                raise Refused("outside_target")

    def _prepare(self, optional=False):
        self.desktop = Desktop(self.owner._controller(), self.frame, self.current, read_only=optional)
        try:
            self.desktop.acquire()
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
            if background_request(self.goal):
                self._handoff()
                return
            self._prepare()
        while self.current():
            event = self.queue.get(timeout=40)
            if not self.current() or event is None:
                return
            if isinstance(event, Command):
                self._handle(event)
                if self.corrected or self.result in ("draft", "background"):
                    return
                continue
            if self._mouse or self._pen:
                raise Refused("invalid")
            if self._waiting is not None and self.result != "verified":
                # A model cannot bill another response for a wait, a clock tick, or a repeated write.
                progress = sum(r.get("sent") is True and r.get("verified") for r in self.receipts)
                if progress <= self._progress:
                    raise Refused("unverified")
                self._progress = progress
                self._continued += 1
                if self._continued > 8 or not self.owner._new_picture(self, self._waiting, 2):
                    raise Refused("unverified")
                self._waiting = None
                if self.desktop:
                    self.desktop.observe()
                self.live.session.feedback(self.revision, [dict(r) for r in self.receipts], resume=True)
                continue
            if self.practice:
                self._practice()
                return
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
                refused = exc.code in ("composition_active", "desktop_busy", "input_monitor_unavailable",
                                       "computer_use_off", "stale_snapshot", "secure_input", "secure_element")
                self._record(self.receipts[-1], reason=exc.code, **({"sent": False} if refused else {}))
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
            # A refusal or a complete draft can precede response.done. Do not pay for extra lines.
            self.live.session.finish(self.revision)
            if self.mode == "act":
                self.live.reactor.fade_actions()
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
            self.live.reactor.rest()
            self.live.turn = None
            if self.manual:
                self.owner._notice(self.live, "manual", token=self.input_id, label=self.manual)
            else:
                self.owner._notice(self.live, "ready")
            self.owner._report_jobs(self.live)
