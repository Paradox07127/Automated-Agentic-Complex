import contextlib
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
                     "line": "这次专注了 {ran} 分钟{done}。休息 5 分钟？",
                     "names": {"coding": "写代码", "terminal": "终端", "browsing": "浏览网页", "assistant": "用 AI 助手",
                               "files": "整理文件", "reading": "看文档", "writing": "写东西", "canvas": "使用画布",
                               "meeting": "开会", "remote_desktop": "使用远程桌面", "chat": "聊天",
                               "spreadsheet": "做表格和幻灯片", "system": "用系统工具", "other": "其他"}},
         "en": {"sessions": "agent sessions done: {}", "approvals": "approvals handled: {}",
                "reminders": "reminders delivered: {}", "app": "{} {} min", "and": ", ", "then": "; ", "apps": ", ",
                "done": ": {}", "line": "Focused for {ran} min{done}. Take a 5-minute break?", "names": CATEGORY_NAMES},
         "ja": {"sessions": "エージェントセッション {} 件完了", "approvals": "承認 {} 件処理", "reminders": "リマインド {} 件送信",
                "app": "{} {} 分", "and": "、", "then": "；", "apps": "、", "done": "：{}",
                "line": "今回は {ran} 分集中したね{done}。5 分休憩する？",
                "names": {"coding": "コーディング", "terminal": "ターミナル", "browsing": "ウェブ閲覧",
                          "assistant": "AI アシスタント", "files": "ファイル整理", "reading": "ドキュメント閲覧",
                          "writing": "執筆", "canvas": "キャンバス", "meeting": "会議", "remote_desktop": "リモートデスクトップ",
                          "chat": "チャット", "spreadsheet": "表計算とスライド", "system": "システムツール",
                          "other": "その他"}}}
BEAT_GAP = 5.0  # seconds; a longer gap between two active heartbeats counts toward no category
SAVE_BEATS = 60.0  # seconds between saves of the category minutes alone
CATEGORIES_SHOWN = 3
UNSHOWN = {"media", "video", "game"}


class Focus:
    def __init__(self, path=None, clock=time.time, language=lambda: None):
        """path: where the running session is kept, None for memory only; language() -> the recap's language code."""
        self.path, self.clock, self.language = path, clock, language
        self.lock = threading.Lock()
        self.session = None  # {start, end, minutes, started_by, counts, categories: {category: seconds},
                             # done: the coding sessions counted}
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
            elif self.session is None and isinstance(saved.get("end"), (int, float)) and self.clock() < saved["end"]:
                self.session = saved

    def running(self):
        self._settle()
        return self.session is not None

    def sync_gate(self, gate):
        with self.lock:
            gate.focus = self.session is not None

    def start(self, minutes, started_by="user"):
        if type(minutes) is not int or minutes not in MINUTES:
            raise ValueError("invalid_minutes")
        self._settle()
        with self.lock:
            if self.session is not None:
                raise ValueError("focus_running")
            now = self.clock()
            session = {"start": now, "end": now + minutes * 60, "minutes": minutes, "started_by": started_by,
                       "counts": dict.fromkeys(COUNTS, 0), "categories": {}}
            self._save(session)
            self.session = session
            self._beat = None
            return self.public()

    def stop(self):
        """The session ended now, or None when none runs."""
        with self.lock:
            return self._end(self.clock())

    def due(self):
        """The ended session once its time is up, else None."""
        self._settle()
        with self.lock:
            if self.session is None or self.clock() < self.session["end"]:
                return None
            return self._end(self.session["end"])

    def count(self, kind, n=1):
        with self.lock:
            if self.session is not None:
                self.session["counts"][kind] += n
                self._save(self.session)

    def session_done(self, ident):
        with self.lock:
            if self.session is not None and ident not in (done := self.session.setdefault("done", [])):
                done.append(ident)
                self.session["counts"]["sessions"] = len(done)
                self._save(self.session)

    def beat(self, category, ts, active):
        with self.lock:
            if self.session is None:
                return
            last, self._beat = self._beat, (ts, category) if active else None
            if last is not None and 0 < ts - last[0] <= BEAT_GAP:
                categories = self.session["categories"]
                categories[last[1]] = categories.get(last[1], 0.0) + ts - last[0]
                if self._saved_at is None or ts - self._saved_at >= SAVE_BEATS:
                    self._saved_at = ts
                    self._save(self.session)

    def public(self):
        self._settle()
        session = self.session
        return None if session is None else {"started_at": session["start"], "until": session["end"],
                                             "minutes": session["minutes"], "started_by": session["started_by"]}

    def presence(self):
        self._settle()
        session = self.session
        return None if session is None else {"until": session["end"], "minutes": session["minutes"]}

    def recap(self, session):
        words = localized(RECAP, self.language())
        parts = [words[kind].format(session["counts"][kind]) for kind in COUNTS if session["counts"][kind]]
        minutes = sorted(((round(s / 60), c) for c, s in session["categories"].items() if c not in UNSHOWN),
                         key=lambda row: -row[0])
        apps = words["apps"].join(words["app"].format(words["names"].get(c, c), m)
                                  for m, c in minutes[:CATEGORIES_SHOWN] if m >= 1)
        done = words["and"].join(parts) + (words["then"] if parts and apps else "") + apps
        ran = round((session["end"] - session["start"]) / 60)
        return words["line"].format(ran=ran, done=words["done"].format(done) if done else "")

    def _end(self, end):
        if self.path is not None and (self.session is not None or self._unread):
            self.path.unlink(missing_ok=True)
            self._unread = False
        session, self.session, self._beat = self.session, None, None
        return None if session is None else {**session, "end": end}

    def _save(self, session):
        if self.path is not None:
            atomic_write_json(self.path, session)
            self._unread = False
