"""The daily tasks of the user's games, each done by a program the user installed: Endfield's by MaaEnd (play/maaend.py),
Arknights' by maa-cli (play/maa_cli.py). Here is what the two share: a run, how it is told, and the row in the settings
that keeps what the user chose, the run being followed and how the last one ended."""
import json
import logging
import threading
import time

from brain.language import localized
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
        "separator": "、", "more": "等"},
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
        "separator": ", ", "more": " and others"},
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
        "separator": "、", "more": "など"}}


class Run:
    """One run of one configuration. state: opening, preparing, running, then how it ended."""

    def __init__(self, game, config):
        self.game, self.config = game, config
        self.state, self.items = "opening", []
        self.stop = False  # the user asked for a stop
        self.left = threading.Event()

    def public(self):
        done = sum(item["state"] in ("succeeded", "failed", "cancelled") for item in self.items)
        return {"config": self.config, "state": self.state, "stop_asked": self.stop, "done": done, "total": len(self.items),
                "tasks": self.items}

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


class Game:
    """name; program: what does its dailies; chosen: the user's settings and their defaults; left_as: how a run ends that
    agentd no longer follows."""

    def __init__(self, settings, language, changed, ended):
        """settings: the Memory whose settings keep the row. changed(): current() may have changed. ended(run): called once
        when a run is over."""
        self.settings, self.language, self.changed, self.ended = settings, language, changed, ended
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
        run, row = self.current(), self._row()
        return {**self._shown(row), "run": run and run.public(), "last": row["last"]}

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
            if self.current() is not None:
                raise ValueError("running")
            run, watch = self._begin(self._row())
            self.choose(running=run.config)
            self.run = run
            self._thread = threading.Thread(target=self._follow, args=(run, watch), name="dailies", daemon=True)
            self._thread.start()
        self.changed()
        return run

    def _follow(self, run, watch):
        try:
            state = watch()
        except Exception:  # an answer of another version of the program
            LOG.exception("dailies: the run is no longer followed")
            state = "unknown"
        with self._lock:
            if state is not None:
                run.state = state
                self._keep(run)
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
            self._leave()
            thread.join(2.0)

    def switch(self, on):
        if not on:
            self.close()
            self.run = None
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
