"""The daily tasks of the user's games, each done by a program the user installed: Endfield's by MaaEnd (play/maaend.py),
Arknights' by maa-cli (play/maa_cli.py). Here is what the two share: a run, how it is told, and the row in the settings
that keeps what the user chose, the run being followed and how the last one ended."""
import json
import logging
import re
import sqlite3
import threading
import time

from brain.language import localized
from infra import plugins
from infra.canonical_json import dump

LOG = logging.getLogger(__name__)
NAMED = 3  # tasks a line names
FAILED = ("failed", "unknown", "not_begun", "not_opened", "lost", "closed")

TEXTS = {
    "zh-Hans": {
        "endfield": "终末地", "arknights": "明日方舟",
        "succeeded": "{game}的「{config}」跑完了，{total} 项都做成了",
        "failed": "{game}的「{config}」跑完了，{total} 项里有 {missed} 项没做成：{names}。原因写在 {program} 的日志里",
        "failed_empty": "{game}的「{config}」没有跑成，原因写在 {program} 的日志里",
        "stopped": "{game}的「{config}」停下了，{total} 项里做成了 {done} 项",
        "stopped_empty": "{game}的「{config}」停下了，一项都还没开始做",
        "unknown": "和 {program} 断了联系，不知道{game}的「{config}」做到哪了。请看一眼 {program}",
        "unknown_stop": "和 {program} 断了联系，不确定{game}的「{config}」停没停。请看一眼 {program}",
        "not_begun": "{program} 打开了，但{game}的「{config}」一项都没有开始，多半是没连上游戏。请确认游戏或模拟器开着，再看 {program} 的日志",
        "not_opened": "一直没连上 {program}，不知道{game}的「{config}」开始没有。请看一眼它打开了没有",
        "lost": "我重启过，跟丢了{game}的「{config}」这一次。请看一眼 {program}",
        "closed": "上次我关掉的时候，把还没跑完的{game}「{config}」停下了",
        "separator": "、", "more": "等",
        "step_done": "{names}做好了。", "step_failed": "{names}没做成。", "step_next": "接着做{name}。"},
    "en": {
        "endfield": "Endfield", "arknights": "Arknights",
        "succeeded": '{game}: "{config}" is done; all {total} tasks worked',
        "failed": '{game}: "{config}" is over; {missed} of {total} tasks did not work: {names}. The log of {program} says why',
        "failed_empty": '{game}: "{config}" did not work. The log of {program} says why',
        "stopped": '{game}: "{config}" has stopped; {done} of {total} tasks were done',
        "stopped_empty": '{game}: "{config}" has stopped before its first task',
        "unknown": '{game}: I lost touch with {program} and do not know how far "{config}" got. Please have a look at {program}',
        "unknown_stop": '{game}: I lost touch with {program} and cannot tell whether "{config}" has stopped. Please have a look at {program}',
        "not_begun": '{game}: {program} opened, but "{config}" did not begin a single task; it probably found no game. Please check that '
                     'the game or its emulator is open, then see the log of {program}',
        "not_opened": '{game}: I could not reach {program} and do not know whether "{config}" began. Please check that it is open',
        "lost": '{game}: I was restarted and lost track of this run of "{config}". Please have a look at {program}',
        "closed": '{game}: "{config}" was not finished when I closed last time, so I stopped it',
        "separator": ", ", "more": " and others",
        "step_done": "Done: {names}. ", "step_failed": "Did not work: {names}. ", "step_next": "Next: {name}."},
    "ja": {
        "endfield": "エンドフィールド", "arknights": "アークナイツ",
        "succeeded": "{game}の「{config}」が終わりました。{total} 件すべて成功です",
        "failed": "{game}の「{config}」が終わりました。{total} 件のうち {missed} 件はうまくいきませんでした：{names}。理由は {program} のログにあります",
        "failed_empty": "{game}の「{config}」はうまくいきませんでした。理由は {program} のログにあります",
        "stopped": "{game}の「{config}」を止めました。{total} 件のうち {done} 件が終わっています",
        "stopped_empty": "{game}の「{config}」を止めました。まだ何も始まっていませんでした",
        "unknown": "{program} と通信できなくなり、{game}の「{config}」がどこまで進んだか分かりません。{program} を確認してください",
        "unknown_stop": "{program} と通信できなくなり、{game}の「{config}」が止まったかどうか分かりません。{program} を確認してください",
        "not_begun": "{program} は開きましたが、{game}の「{config}」は 1 件も始まりませんでした。ゲームに接続できなかったようです。"
                     "ゲームかエミュレーターが開いているか確認し、{program} のログを見てください",
        "not_opened": "{program} に接続できず、{game}の「{config}」が始まったか分かりません。{program} が開いているか確認してください",
        "lost": "再起動したため、今回の{game}の「{config}」を見失いました。{program} を確認してください",
        "closed": "前回終了したとき、まだ途中だった{game}の「{config}」を止めました",
        "separator": "、", "more": "など",
        "step_done": "{names}が終わりました。", "step_failed": "{names}はうまくいきませんでした。", "step_next": "次は{name}です。"}}


class Refused(ValueError):
    """detail: what the caller needs to put it right."""

    def __init__(self, code, **detail):
        super().__init__(code)
        self.detail = detail


def plain(name):
    """A task's name without the picture characters MaaEnd puts before it, which she would read out."""
    return re.sub(r"^[^\w「（(]+", "", name) or name


class Run:
    """One run of one configuration. state: opening, preparing, running, then how it ended."""

    def __init__(self, game, config):
        self.game, self.config = game, config
        self.state, self.items = "opening", []
        self.stop = False  # the user asked for a stop
        self.left = threading.Event()
        self.reported = set()  # the places in items of the tasks whose end she told during the run

    def ended(self):
        return {at for at, item in enumerate(self.items) if item["state"] in ("succeeded", "failed")}

    def step(self):
        """(what worked, what did not, what comes now or None) since she last told of it."""
        fresh = [self.items[at] for at in sorted(self.ended() - self.reported)]
        now = next((item["name"] for state in ("running", "pending") for item in self.items if item["state"] == state), None)
        return *([item["name"] for item in fresh if item["state"] == how] for how in ("succeeded", "failed")), now

    def step_told(self, language):
        words, (done, missed, now) = localized(TEXTS, language), self.step()
        parts = [words[key].format(names=words["separator"].join(names)) for key, names in (("step_done", done), ("step_failed", missed)) if names]
        return "".join((*parts, *([words["step_next"].format(name=now)] if now else ()))).strip()

    def public(self):
        items = self.items  # the thread that follows the run replaces them
        done = sum(item["state"] in ("succeeded", "failed", "cancelled") for item in items)
        return {"config": self.config, "state": self.state, "stop_asked": self.stop, "done": done, "total": len(items),
                "tasks": items}

    def told(self, language):
        """(what a card says, every task that did not work or None)"""
        words, missed = localized(TEXTS, language), [item["name"] for item in self.items if item["state"] != "succeeded"]
        key = self.state
        if key == "failed" and not missed or key == "stopped" and all(item["state"] == "pending" for item in self.items):
            key += "_empty"
        elif key == "unknown" and self.stop:
            key = "unknown_stop"
        names = words["separator"].join(missed[:NAMED]) + (words["more"] if len(missed) > NAMED else "")
        headline = words[key].format(game=words[self.game.name], program=self.game.program, config=self.config, total=len(self.items),
                                     missed=len(missed), names=names, done=len(self.items) - len(missed))
        return headline, words["separator"].join(missed) if self.state == "failed" and len(missed) > NAMED else None


def picked(settings):
    """The game the user picked on the settings page; she does its dailies when they name none."""
    return settings.setting("dailies_game") or "endfield"


def tells_progress(settings):
    """Whether the user has her tell of each task as it ends, not only of the whole run."""
    return settings.setting("dailies_progress") == "1"


class Game:
    """name; program: what does its dailies; chosen: the user's settings and their defaults; left_as: how a run ends that
    agentd no longer follows; in_front: the program plays the game in front of the user, so that a full screen is its own."""

    def __init__(self, settings, language, changed, ended, stepped):
        """settings: the Memory whose settings keep the row. changed(): current() may have changed. ended(run): called once
        when a run is over. stepped(run): a task ended, and others are still to come."""
        self.settings, self.language, self.changed, self.ended, self.stepped = settings, language, changed, ended, stepped
        self._lock = threading.RLock()
        self.run = None  # the last one since agentd started
        self._thread = None

    def _row(self):
        saved = self.settings.setting(f"dailies_{self.name}")
        return {**self.chosen, "running": None, "last": None, **(json.loads(saved) if saved else {})}

    def choose(self, **changes):
        with self._lock:
            self.settings.set_setting(f"dailies_{self.name}", dump({**self._row(), **changes}))

    def public(self):
        """What the settings page shows. problem: why it cannot start."""
        shown = self._shown(self._row())
        with self._lock:  # a run that ends is told as the last one at once
            run = self.current()
            return {**shown, "run": run and run.public(), "last": self._row()["last"]}

    def newest(self):
        """The run under way, else the last one, or None."""
        run = self.current()
        return run.public() if run is not None else self._row()["last"]

    def current(self):
        """The run under way, or None."""
        run = self.run
        return run if self._thread is not None else None

    def _running(self):
        if (run := self.current()) is None:
            raise ValueError("not_running")
        return run

    def start(self):
        with self._lock:
            if not plugins.on("game_dailies"):
                raise ValueError("plugin_off")
            if self.current() is not None:
                raise ValueError("running")
            run, watch = self._begin(self._row())
            self.run = run
            self._thread = threading.Thread(target=self._follow, args=(run, watch), name="dailies", daemon=True)
            self._thread.start()  # first: the program runs already, whether the row can be written or not
            self.choose(running=run.config)
        self.changed()
        return run

    def _move(self, run, items):
        """items: how the tasks of the run stand now."""
        if run.left.is_set():
            return
        before, run.state, run.items = run.ended(), "running", items
        self.changed()
        if run.ended() - before and len(run.ended()) < len(items) and not run.stop:
            try:
                self.stepped(run)
            except Exception:
                LOG.exception("dailies: a finished task was not told")

    def _follow(self, run, watch):
        try:
            state = watch()
        except Exception:  # an answer of another version of the program
            LOG.exception("dailies: the run is no longer followed")
            state = "unknown"
        with self._lock:
            if run.left.is_set():
                state = None
            if state is not None:
                run.state = state
                try:
                    self._keep(run)
                except sqlite3.Error:  # a full disk
                    LOG.exception("dailies: how the run ended is told but not saved")
            if self._thread is threading.current_thread():  # else it was left, and another may be followed by now
                self._thread = None
        self.changed()
        if state is not None:
            self.ended(run)

    def _keep(self, run):
        shown = run.public()
        del shown["stop_asked"]
        self.choose(running=None, last={**shown, "at": time.time()})

    def close(self):
        """Follows the run no longer."""
        with self._lock:  # behind a start under way
            run, thread = self.run, self._thread
        if thread is not None:
            run.left.set()
            self._leave(run)
            thread.join(2.0)

    def switch(self, on):
        if not on:
            self.close()
            self.run = self._thread = None
            self.resume(False)
            self.changed()

    def resume(self, on):
        """After a start of agentd: a run its last process followed ends as left_as, told only with the plug-in on."""
        config = self._row()["running"]
        if config is not None:
            run = Run(self, config)
            run.state = self.left_as
            self._keep(run)
            if on:
                self.run = run
                self.ended(run)
