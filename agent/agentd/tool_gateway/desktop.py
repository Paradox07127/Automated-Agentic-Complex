from contextlib import nullcontext
from dataclasses import dataclass, field, replace
import queue
import threading
import time

from brain.egress import masked, named_masks
from brain.language import localized
from live.desktop import Act, Action, Past, Refused, View, described, found_again, unsettled
from tool_gateway.computer_use import (CALL_SECONDS, ComputerControlClient, ComputerUseError, SHOW_TEXT, mcp_result, pixels, png,
                                       validate, wait_user)
from tool_gateway.registry import tool_error

RELEASE_REASONS = frozenset({"run_end", "shutdown", "own_idle", "own_turn_end"})
OBSERVE_AGAIN = "That snapshot is gone: an act used it up. Call desktop_observe and use its snapshot_id."
USER_ACTED_MAX = 3
USER_ACTED_STOP = ("The user kept using their own mouse or keyboard, so your work on the desktop stopped here and the window is theirs. "
                   "Say where it stands; do not act again.")
DECLINED = "The user said no on a card: leave this act for the rest of the request, and ask them how to go on when nothing else is left to do."
LOST = tool_error("unknown_result", dispatched=False, message="This act went out before and its answer was lost, so it may have been done: "
                  "look at the window and tell the user; it is not sent again.")
UNAIMED = ("Nothing tells which control has the keyboard focus, so this was not sent, as it could press any button: give the element_id of the "
           "control it is meant for, or look at the window again.")
# The page reads a mask in the display language, and only a whole one.
SAID = {
    "zh-Hans": {"lost": "上次做这一步没有收到结果，可能已经做过了。", "named": "{} 是你说的那个。", "other": "{} 不是你说的那个。", "to": "→ {}",
                "in": "在「{app}」里{act}", "quote": "「{}」", "spot": "一处位置", "unsure": "我现在判断不了这一步能不能收回。", "press": "点{it}", "click": "点{it}", "double_click": "双击{it}",
                "kinds": {"send": "发送", "pay": "付款", "delete": "删除", "allow": "授权"}, "does": "{act}（会{kinds}）",
                "right_click": "右键点{it}", "set_value": "填写{it}", "insert_text": "在{it}输入文字", "key": "按 {key}", "scroll": "滚动{it}",
                "drag": "拖动{it}", "select": "选中{it}里的文字"},
    "en": {"lost": "This step went out before without a result, so it may already be done.", "named": "[已遮蔽:{}] is the one you named.",
           "other": "[已遮蔽:{}] is not the one you named.", "to": "→ {}", "in": "In “{app}”: {act}",
           "quote": "“{}”", "spot": "a spot", "unsure": "I can't tell right now whether this can be taken back.", "press": "click {it}", "click": "click {it}", "double_click": "double-click {it}",
           "kinds": {"send": "sends something", "pay": "pays", "delete": "deletes", "allow": "gives access"}, "does": "{act} ({kinds})",
           "right_click": "right-click {it}", "set_value": "fill in {it}", "insert_text": "type into {it}", "key": "press {key}", "scroll": "scroll {it}",
           "drag": "drag {it}", "select": "select text in {it}"},
    "ja": {"lost": "前回この操作の結果を受け取れなかったため、すでに実行済みかもしれません。", "named": "[已遮蔽:{}]は指定されたものです。", "other": "[已遮蔽:{}]は指定されたものではありません。",
           "to": "→ {}", "in": "「{app}」で{act}", "quote": "「{}」", "spot": "ある場所", "unsure": "この操作を元に戻せるかどうか、今は判断できません。", "press": "{it}をクリック", "click": "{it}をクリック",
           "kinds": {"send": "送信", "pay": "支払い", "delete": "削除", "allow": "許可"}, "does": "{act}（{kinds}）",
           "double_click": "{it}をダブルクリック", "right_click": "{it}を右クリック", "set_value": "{it}に記入", "insert_text": "{it}に文字を入力",
           "key": "{key} キーを押す", "scroll": "{it}をスクロール", "drag": "{it}をドラッグ", "select": "{it}の文字を選択"},
}
BESIDE = 32  # window points around a click in a window without controls in which its picture stays as the user saw it
ANSWERED = 1.0  # seconds from the user's answer on a card to the read: the shell takes no act right after their click
AX_DENIED = "the helper lacks the Accessibility grant"  # the Mac helper's words (HelperCore/AX.swift) the shell passes on


def revoke_session(config, session_id, reason, timeout):
    method = "desktop_release" if reason in RELEASE_REASONS else "desktop_cancel"
    try:
        ComputerControlClient(config, session_id, timeout=timeout).call(method, {})
    except ComputerUseError:
        pass


def release_session(config, session_id, reason):
    threading.Thread(target=revoke_session, args=(config, session_id, reason, 2), daemon=True).start()


def status(config, session_id, *, switches_only=False):
    params = {"switches_only": True} if switches_only else {}
    return ComputerControlClient(config, session_id, timeout=3).call("desktop_status", params)


def recent_input(now):
    """None when no beat came lately."""
    return None if now["presence"] == "unknown" else now["input_active"]


def card(step, words, past, numbers, language, app=""):
    """(title, lines) of the card for a step, an Action. words, past, numbers: as live.desktop.evidence takes them; numbers grows by the masks
    shown. What the screen says stands in quotes, and no word is the model's but the key, the consequence and the text it types. app: none
    on the collaboration bar, which has the text to edit."""
    act, params, said, before = step.act, step.params, localized(SAID, language), unsettled(step.act, past)

    def quoted(text):
        return text and said["quote"].format(masked(text, numbers))
    title = said[params["action"]].format(it=quoted(act.name) or said["spot"], key="+".join((*params.get("modifiers", ()), params.get("key", ""))))
    if act.effect in said["kinds"]:
        title = said["does"].format(act=title, kinds=said["kinds"][act.effect])
    lines = [*filter(None, (quoted(act.window or app), quoted(act.part), act.to and said["to"].format(quoted(act.to)), quoted(act.text) if app else ""))]
    shown = "\n".join((title, *lines))
    lines += [said["named" if named else "other"].format(mask) for mask, named in named_masks(numbers, words) if named is not None and f":{mask}]" in shown]
    if before and before.outcome == "lost" and act.was(before.act):
        lines.append(said["lost"])
    elif act.effect == "unsure":
        lines.append(said["unsure"])
    return said["in"].format(app=app, act=title) if app else title, lines


def _view(shot):
    return View(tree=shot["tagged"], at=shot["at"], focused=shot["focused"],
                elements=[{"element_id": key, **element} for key, element in shot["elements"].items()])


def _around(shot, args):
    """The pixels of a window's picture around the point of an act; None without a picture."""
    if not shot["image"]:
        return None
    scale = png(shot["image"])[1] / shot["target"]["bounds"]["width"]
    x, y, reach = args["x"] * scale, args["y"] * scale, BESIDE * scale
    return pixels(shot["image"], *(max(0, int(edge)) for edge in (x - reach, y - reach, x + reach, y + reach)))


def _point_at(guide, client, args):
    if "element_id" in args:
        guide.before_act(args["snapshot_id"], args["element_id"], client=client)
    elif "x" in args and "y" in args:
        guide.before_act(args["snapshot_id"], client=client, point=(args["x"], args["y"]))
    else:
        return False
    return True


@dataclass
class _Run:
    # Unix milliseconds: a Stop pressed since holds the run also when it first touches the desktop after it.
    started_at: float
    client: ComputerControlClient | None = None
    halted: bool = False
    working: bool = False  # it has used a window
    seen: set = field(default_factory=set)  # the snapshot ids its model has read
    user_acted: int = 0  # acts in a row the user's own input came into
    known: set = field(default_factory=set)  # the acts found harmless, as live.desktop.settled keeps them
    said: list = field(default_factory=list)  # the user's words its engine did not take, for its next answer
    spoken_to: bool = False  # the user spoke to it since its last answer
    acting: threading.Lock = field(default_factory=threading.Lock)  # held from the question about an act until its answer: an act uses up its snapshot


class DesktopLeases:
    """The runs that may use the desktop, each a session of its own at the shell. A run that is not open, or was halted, does
    nothing more; the shell itself holds the runs the user stopped."""

    def __init__(self, computer_control, egress, report, ledger=None, user_input=lambda: None):
        """ledger: an EffectLedger, for the acts of a model's own runs."""
        self._config, self._egress, self._report, self._ledger = computer_control, egress, report, ledger
        self.user_input = user_input
        self._lock = threading.Lock()
        self._runs = {}

    def enter(self, run_id, started_at=None):
        with self._lock:
            self._runs.setdefault(run_id, _Run(started_at or time.time() * 1000))

    def stop(self, reason):
        self._stop_runs(lambda run: True, reason)

    def stop_working(self, reason):
        """Stops the runs that have used a window, also between two acts and while a card waits."""
        self._stop_runs(lambda run: run.working, reason)

    def heard(self, run_id, words=None):
        """The user spoke while run_id works. words: those its engine did not take."""
        with self._lock:
            run = self._runs.get(run_id)
            if run is not None:
                run.spoken_to = True
                run.said += [words] if words else []

    def _stop_runs(self, which, reason):
        with self._lock:
            stopped = [(run_id, run) for run_id, run in self._runs.items() if which(run)]
            for _, run in stopped:
                run.halted = True
        for run_id, run in stopped:
            self._revoke(run_id, run.client, reason)

    def _consent(self, run_id, run, client, args, settle, live):
        """(the args to send an act with once the user need not or did say yes, its Act, what the model is told instead)"""
        shot = client.snapshot(args["snapshot_id"])
        if shot is None:
            return args, None, None  # the client refuses it
        view, now = _view(shot), None
        step = Action(args, None, act=described(view, args, args["consequence"]))
        past = [Past(Act(**kept), state, at, of) for of, state, kept, at in self._ledger.noted(run_id)]
        for one in past:
            if one.run == run_id and (one.outcome == "stop" or one.outcome != "done" and step.act.was(one.act)):
                return args, None, LOST if one.outcome == "lost" else tool_error("user_declined", message=DECLINED, dispatched=False)
        picture = step.act.drawn and _around(shot, args)

        def look(step):
            nonlocal view, now
            now = client.call("desktop_observe", {"target": {key: shot["target"][key] for key in ("pid", "window_id")}, **shot["flags"]}, seen=run.seen)
            later = client.snapshot(now["snapshot_id"])
            if later is None or picture != (step.act.drawn and _around(later, args)):
                raise Refused("target_changed")
            old, view = view, _view(later)
            again = found_again(step, old, view)
            return replace(again, params={**again.params, "snapshot_id": now["snapshot_id"]})
        try:
            step = settle(step, (shot["names"] or [shot["target"].get("bundle_id") or ""])[-1], live, past, run.known, look)
        except Refused as refused:
            if not live():
                return args, None, tool_error("stopped", dispatched=False)
            if refused.answer is None:
                return args, None, {**now, "effect": "not_executed", "changed": True}
            error, act = refused.answer
            if error["error"]["code"] == "user_declined":
                self._ledger.note(run_id, refused.code, act.kept())
            return args, None, {"error": {**error["error"], "dispatched": False}}
        return step.params, step.act, None

    def call(self, run_id, name, args, *, timeout=None, guide=None, is_current=lambda: True,
             settle=lambda step, *_: step):
        """timeout: None for the model's own call, whose answer is MCP content; live's has one and gets the plain result.
        guide: a character.guide.Guide. settle(step, app, valid, past, known, look): the step, a live.desktop.Action with its Act, as it may go
        once the user need not or did say yes; app names the window's program, valid() is False once the turn ended or was stopped, past is
        what was done before in the conversation, known and look are as live.desktop.settled takes them, and its Refused has an answer."""
        own = timeout is None
        deadline = None if own else time.monotonic() + timeout
        config = self._config()
        if config is None:
            return {"error": {"code": "desktop_unavailable"}}
        with self._lock:
            run = self._runs.get(run_id)
            if run is None or run.halted:
                return tool_error("stopped")
            run.working |= own and name != "desktop_status"
            client = run.client
            opened = client is None
            if opened:
                client = run.client = ComputerControlClient(config, "character:" + run_id, allow_control=True,
                                                            timeout=CALL_SECONDS, started_at=run.started_at)
        if opened:
            self._report("desktop.lease_opened", {"run_id": run_id, "session_id": client.session_id}, run_id)

        def live():
            return not run.halted and is_current()
        with run.acting if own and name == "desktop_act" else nullcontext():
            answer = self._do(run_id, run, client, name, args, own, deadline, guide, live, settle)
        return self._with_words(run, answer) if own else answer

    def _with_words(self, run, answer):
        with self._lock:
            said, run.said, run.spoken_to = "\n\n".join(run.said), [], False
        if not said:
            return answer
        if "content" in answer:
            return {**answer, "content": [*answer["content"], {"type": "text", "text": "user_said: " + said}]}
        return {**answer, "user_said": said}

    def _do(self, run_id, run, client, name, args, own, deadline, guide, live, settle):
        pointing = ran = False
        act = noted = None
        try:
            if name == "desktop_show" or name == "desktop_act" and own:
                validate(name, args)
            if name == "desktop_act" and own:
                args, act, told = self._consent(run_id, run, client, args, settle, live)
                if told is not None:
                    return told if "error" in told else self._answer(run, name, told)
        except ComputerUseError as error:
            return self._refused(run, name, error)
        except Refused as refused:
            return tool_error(refused.code, message=UNAIMED, dispatched=False)
        try:
            if name == "desktop_act" and guide is not None:
                pointing = _point_at(guide, client, args)
            if name in ("desktop_show", "desktop_act") and not live():
                return tool_error("stopped" if run.halted else "run_cancelled")
            if name == "desktop_show":
                shown = guide.show(args["snapshot_id"], args["element_id"], args["text"][:SHOW_TEXT], client=client)
                return {"shown": True} if shown else tool_error("stale_snapshot")
            if name == "desktop_wait_user":
                presses = queue.Queue()
                unlisten = guide.listen(presses.put)
                try:
                    result = wait_user(client, args, presses, is_current=lambda: live() and not run.spoken_to,
                                       deadline=deadline, active=self.user_input)
                finally:
                    unlisten()
                if run.spoken_to and live() and result["outcome"] == "stopped":
                    result = {"outcome": "user_spoke"}
            elif own:
                # Lost until its answer is here, also when agentd ends before that.
                noted = act and act.effect != "none" and self._ledger.note(run_id, "lost", act.kept())
                result = client.call(name, args, seen=run.seen)
            else:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    return tool_error("bridge_timeout")
                result = client.call(name, args, timeout=min(client.timeout, remaining), internal=True)
            ran = not result.get("user_acted")
        except ComputerUseError as error:
            if noted and error.dispatched is False:
                self._ledger.became(noted, None)
            return self._refused(run, name, error)
        finally:
            if pointing:
                guide.after_act(ran)
        if own and name == "desktop_act":
            run.user_acted = 0 if ran else run.user_acted + 1
            if noted and ran:
                self._ledger.became(noted, "done")
            elif noted and result.get("dispatched") is False:
                self._ledger.became(noted, None)
            if run.user_acted == USER_ACTED_MAX:
                run.halted = True
                return tool_error("stopped", message=USER_ACTED_STOP)
        return self._answer(run, name, result) if own else self._cleaned(result)

    def _cleaned(self, result):
        egress = self._egress()

        def clean(value):
            if isinstance(value, str):
                return egress.observed(value) if egress else value
            if isinstance(value, list):
                return [clean(item) for item in value]
            if isinstance(value, dict):
                return {k: clean(item) for k, item in value.items() if k not in ("image", "tagged")}
            return value
        return {**clean(result), **{k: result[k] for k in ("image", "tagged") if k in result}}

    def _answer(self, run, name, result):
        """What the model gets of a result, whose snapshot it has read then."""
        if isinstance(result.get("snapshot_id"), str):
            run.seen.add(result["snapshot_id"])
        cleaned = self._cleaned(result)
        if name != "desktop_wait_user" and ("tree" in result or result.get("image") is not None):
            try:
                content = {"content": mcp_result(cleaned)["content"]}
            except ComputerUseError as error:
                return tool_error(error.code)
            return {**content, "effect": cleaned["effect"]} if "effect" in cleaned else content
        return cleaned

    @staticmethod
    def _refused(run, name, error):
        if error.code == "stopped" and name == "desktop_act" and run.halted:
            # stop() came while the act was out: the shell stopped waiting for it, not the helper doing it.
            return tool_error("stopped", effect_may_have_completed=True)
        if error.code == "unknown_snapshot":
            return tool_error(error.code, message=OBSERVE_AGAIN)
        if error.code == "ax_permission_required":
            return tool_error("permission_denied", **({"message": error.message} if AX_DENIED in error.message else {}))
        if error.code == "invalid_arguments":
            return tool_error(error.code, message=error.message)
        if name == "desktop_act" or error.code == "target_ambiguous":
            return tool_error(error.code, message=error.message,
                              **({"dispatched": False} if error.dispatched is False else {}))
        return tool_error(error.code)

    def release(self, run_id, reason):
        """The run does nothing more; with run_end it is over and the shell forgets it too."""
        with self._lock:
            run = self._runs.pop(run_id, None) if reason == "run_end" else self._runs.get(run_id)
            if run is None:
                return
            run.halted = True
        self._revoke(run_id, run.client, reason)

    def release_all(self, reason):
        with self._lock:
            held = [(run_id, run.client) for run_id, run in self._runs.items()]
            for run in self._runs.values():
                run.client = None
        for run_id, client in held:
            self._revoke(run_id, client, reason)

    def _revoke(self, run_id, client, reason):
        if client is None:
            return
        release_session(client.config, client.session_id, reason)
        self._report("desktop.lease_released", {"run_id": run_id, "session_id": client.session_id, "reason": reason},
                     run_id)
