import contextlib
import math
import threading
import time

from brain.language import localized
from character.behavior import CATEGORY_NAMES
from fsutil import atomic_write_json, read_json
from infra.set_aside import move_aside

MINUTES = range(1, 481)
COUNTS = ("sessions", "approvals", "reminders")
RECAP = {"zh-Hans": {"sessions": "完成了 {} 个智能体会话", "approvals": "处理了 {} 张审批", "reminders": "送达了 {} 条提醒",
                     "app": "{} {} 分钟", "and": "，", "then": "；", "apps": "、", "done": "：{}",
                     "line": "这次专注了 {ran} 分钟{done}。休息 5 分钟？", "line_brief": "这次专注刚开始就停了。",
                     "round": "第 {round} 轮专注了 {ran} 分钟{done}。", "round_brief": "第 {round} 轮刚开始就停了。",
                     "rest": "休息 {break_minutes} 分钟，还有 {left} 轮。",
                     "last": "{rounds} 轮都做完了，好好休息一下。", "stopped": "专注到这里结束。",
                     "back": "休息结束，第 {next} 轮开始，一共 {rounds} 轮。", "stopped_resting": "专注结束了，{rounds} 轮做完了 {round} 轮。",
                     "names": {"coding": "写代码", "terminal": "终端", "browsing": "浏览网页", "assistant": "用 AI 助手",
                               "files": "整理文件", "reading": "看文档", "writing": "写东西", "canvas": "使用画布",
                               "meeting": "开会", "remote_desktop": "使用远程桌面", "chat": "聊天",
                               "spreadsheet": "做表格和幻灯片", "system": "用系统工具", "other": "其他"}},
         "en": {"sessions": "agent sessions done: {}", "approvals": "approvals handled: {}",
                "reminders": "reminders delivered: {}", "app": "{} {} min", "and": ", ", "then": "; ", "apps": ", ",
                "done": ": {}", "line": "Focused for {ran} min{done}. Take a 5-minute break?",
                "line_brief": "The focus session ended right after it began.",
                "round": "Round {round}: focused for {ran} min{done}. ", "round_brief": "Round {round} ended right after it began. ",
                "rest": "Take {break_minutes} min off. Rounds to go: {left}.",
                "last": "All {rounds} rounds are done. Have a good rest.", "stopped": "The focus session ends here.",
                "back": "The break is over. Round {next} of {rounds} starts now.",
                "stopped_resting": "The focus session ends after round {round} of {rounds}.", "names": CATEGORY_NAMES},
         "ja": {"sessions": "エージェントセッション {} 件完了", "approvals": "承認 {} 件処理", "reminders": "リマインド {} 件送信",
                "app": "{} {} 分", "and": "、", "then": "；", "apps": "、", "done": "：{}",
                "line": "今回は {ran} 分集中したね{done}。5 分休憩する？", "line_brief": "今回は始めてすぐに終わったね。",
                "round": "{round} 回目は {ran} 分集中したね{done}。", "round_brief": "{round} 回目は始めてすぐに終わったね。",
                "rest": "{break_minutes} 分休憩しよう。残りは {left} 回。",
                "last": "{rounds} 回ぜんぶ終わったよ。ゆっくり休んで。", "stopped": "集中はここまで。",
                "back": "休憩はおしまい。{rounds} 回のうち {next} 回目を始めよう。",
                "stopped_resting": "集中はここまで。{rounds} 回のうち {round} 回終わったよ。",
                "names": {"coding": "コーディング", "terminal": "ターミナル", "browsing": "ウェブ閲覧",
                          "assistant": "AI アシスタント", "files": "ファイル整理", "reading": "ドキュメント閲覧",
                          "writing": "執筆", "canvas": "キャンバス", "meeting": "会議", "remote_desktop": "リモートデスクトップ",
                          "chat": "チャット", "spreadsheet": "表計算とスライド", "system": "システムツール",
                          "other": "その他"}}}
BEAT_GAP = 5.0  # seconds; a longer gap between two active heartbeats counts toward no category
SAVE_BEATS = 60.0  # seconds between saves of the category minutes alone
CATEGORIES_SHOWN = 3
UNSHOWN = {"media", "video", "game"}
ONE_ROUND = {"rounds": 1, "round": 1, "break_minutes": 5, "resting": False}  # what a session saved without rounds lacks


def _round(session, at, number):
    return {**session, "start": at, "end": at + session["minutes"] * 60, "round": number, "resting": False,
            "counts": dict.fromkeys(COUNTS, 0), "categories": {}, "done": []}


def _next(session, at):
    """The break or the round that begins at at, None after the last round."""
    if session["resting"]:
        return _round(session, at, session["round"] + 1)
    if session["round"] == session["rounds"]:
        return None
    return {**session, "start": at, "end": at + session["break_minutes"] * 60, "resting": True}


def _focusing(session):
    return session is not None and not session["resting"]


class Focus:
    def __init__(self, path=None, clock=time.time, language=lambda: None):
        """path: where the running session is kept, None for memory only; language() -> the recap's language code."""
        self.path, self.clock, self.language = path, clock, language
        self.lock = threading.Lock()
        self.session = None  # {start, end: of the round or the break that runs now, minutes: a round's planned length, break_minutes,
                             # rounds, round: from 1, a break has that of the round before it, resting: a break runs, started_by, and of
                             # the round: counts, categories: {category: seconds}, done: the coding sessions counted}
        self._news = None  # (the round or the break that ended last, whether the user ended the session with it) while what followed it runs
        self._beat = None
        self._saved_at = None
        self._unread = path is not None
        self._settle()

    def _settle(self):
        if not self._unread:
            return
        with self.lock:
            if not self._unread:
                return
            try:
                saved = read_json(self.path)
            except FileNotFoundError:
                saved = {}
            except OSError:
                return
            except ValueError:
                saved = None
            self._unread = False
            if not isinstance(saved, dict):
                with contextlib.suppress(OSError):
                    move_aside(self.path)
            elif self.session is None and isinstance(saved.get("end"), (int, float)):
                self.session = self._ahead({**ONE_ROUND, **saved})[1]

    def _ahead(self, session):
        """(the rounds and breaks whose time is up, oldest first; the one that runs now, None after the last)."""
        ended, now = [], self.clock()
        while session is not None and now >= session["end"]:
            ended.append(session)
            session = _next(session, session["end"])
        return ended, session

    def focusing(self):
        """Whether a round runs, not a break."""
        self._settle()
        return _focusing(self.session)

    def sync_gate(self, gate):
        with self.lock:
            gate.focus = _focusing(self.session)

    def start(self, minutes, rounds=1, break_minutes=5, started_by="user"):
        if type(minutes) is not int or minutes not in MINUTES:
            raise ValueError("invalid_minutes")
        self._settle()
        with self.lock:
            if self.session is not None:
                raise ValueError("focus_running")
            self._keep(_round({"minutes": minutes, "break_minutes": break_minutes, "rounds": rounds, "started_by": started_by}, self.clock(), 1))
            return self.public()

    def extend(self, minutes):
        """Adds minutes to the round or the break that runs now."""
        self._settle()
        with self.lock:
            if self.session is None:
                raise ValueError("no_focus")
            self._keep({**self.session, "end": self.session["end"] + minutes * 60}, self._news)
            return self.public()

    def skip_break(self):
        self._settle()
        with self.lock:
            if self.session is None or not self.session["resting"]:
                raise ValueError("no_break")
            self._keep(_next(self.session, self.clock()))
            return self.public()

    def stop(self):
        """The round or the break that ended now, with all that were to come, or None when none runs."""
        with self.lock:
            ended = self.session and {**self.session, "end": self.clock()}
            if ended is not None or self._unread:
                self._keep(None, ended and (ended, True))
            return ended

    def due(self):
        """The rounds and breaks whose time is up, oldest first: several after a sleep of the computer over them."""
        self._settle()
        with self.lock:
            ended, session = self._ahead(self.session)
            if ended:  # of several, none is told
                self._keep(session, (ended[0], False) if len(ended) == 1 else None)
            return ended

    def count(self, kind, n=1):
        with self.lock:
            if _focusing(self.session):
                self.session["counts"][kind] += n
                self._save(self.session)

    def session_done(self, ident):
        with self.lock:
            if _focusing(self.session) and ident not in (done := self.session.setdefault("done", [])):
                done.append(ident)
                self.session["counts"]["sessions"] = len(done)
                self._save(self.session)

    def beat(self, category, ts, active):
        with self.lock:
            if not _focusing(self.session):
                return
            last, self._beat = self._beat, (ts, category) if active else None
            if last is not None and 0 < ts - last[0] <= BEAT_GAP:
                categories = self.session["categories"]
                categories[last[1]] = categories.get(last[1], 0.0) + ts - last[0]
                if self._saved_at is None or ts - self._saved_at >= SAVE_BEATS:
                    self._saved_at = ts
                    self._save(self.session)

    def public(self):
        """What runs now, whether or not due() has seen it begin."""
        self._settle()
        session = self._ahead(self.session)[1]
        return None if session is None else {"started_at": session["start"], "until": session["end"],
                                             **{key: session[key] for key in ("minutes", "started_by", "rounds", "round", "break_minutes", "resting")}}

    def presence(self):
        now = self.public()
        return now and {key: now[key] for key in ("until", "round", "rounds", "resting")}

    def recap(self):
        """(the kind of its announcement, what she says now) of the round or the break that ended last; None once something else runs than what followed it."""
        with self.lock:
            news, runs, now = self._news, self.session, self.clock()
        if news is None or runs is not None and now >= runs["end"]:
            return None
        session, stopped = news
        words = localized(RECAP, self.language())
        number, rounds = session["round"], session["rounds"]
        if session["resting"]:
            kind, line = ("focus_done", "stopped_resting") if stopped else ("focus_back", "back")
            return kind, words[line].format(round=number, next=number + 1, rounds=rounds)
        parts = [words[kind].format(session["counts"][kind]) for kind in COUNTS if session["counts"][kind]]
        minutes = sorted(((round(s / 60), c) for c, s in session["categories"].items() if c not in UNSHOWN),
                         key=lambda row: -row[0])
        apps = words["apps"].join(words["app"].format(words["names"].get(c, c), m)
                                  for m, c in minutes[:CATEGORIES_SHOWN] if m >= 1)
        done = words["and"].join(parts) + (words["then"] if parts and apps else "") + apps
        told = {"ran": round((session["end"] - session["start"]) / 60), "done": words["done"].format(done) if done else ""}
        # Only a stop ends one so soon.
        brief = "_brief" if session["end"] - session["start"] < 60 else ""
        if rounds == 1:
            return "focus_done", words["line" + brief].format(**told)
        kind, then = ("focus_done", "stopped") if stopped else ("focus_done", "last") if number == rounds else ("focus_round", "rest")
        return kind, (words["round" + brief] + words[then]).format(**told, round=number, rounds=rounds, left=rounds - number,
                                                                   break_minutes=runs and math.ceil((runs["end"] - now) / 60))

    def _keep(self, session, news=None):
        """Makes session the one that runs, None for none."""
        if session is not None:
            self._save(session)
        elif self.path is not None:
            self.path.unlink(missing_ok=True)
            self._unread = False
        self.session, self._news, self._beat = session, news, None

    def _save(self, session):
        if self.path is not None:
            atomic_write_json(self.path, session)
            self._unread = False
