from contextlib import nullcontext
import functools
import hashlib
import json
import logging
import math
import re
import sqlite3
import time
import unicodedata
import uuid

from observation.blacklist import judges
from observation.timeline import made_from
from personal.episodes import SELECT as SELECT_EPISODE, _hidden as episode_hidden
from personal.history import match_query, terms
from personal.quotes import QUOTE, unquoted

LOG = logging.getLogger(__name__)
SOURCES = ("asserted_by_user", "observed_context", "inferred_hypothesis", "confirmed_by_user")
TRUSTED = ("asserted_by_user", "confirmed_by_user")
OBSERVED = ("observed_context", "inferred_hypothesis")
PENDING_ERASURE = "forget:derived:"
COLUMNS = ("fact_id", "version", "kind", "text", "source", "evidence", "occurred_at", "recorded_at", "owner")
RELEVANT = 0.15  # one bigram shared with a fact of up to six bigrams
MENTION_RUN, MENTION_OVERLAP = 4, 0.3  # CJK characters in a row, or the share of tokens and bigrams
CAME_KEEP_S = 30 * 86400  # seconds the time of a character before is kept, as long as the summaries
CLEARS = {"facts": " WHERE kind NOT IN ('name', 'birthday')", "all": " WHERE 1"}
_CJK_RUN = re.compile(r"[\u3040-\u309f\u30a0-\u30ff\u30fc\u3400-\u9fff\uf900-\ufaff]+")
_CJK_OR_WORD = re.compile(r"[\u3040-\u309f\u30a0-\u30ff\u30fc\u3400-\u9fff\uf900-\ufaff]+|[^\W\u3040-\u309f\u30a0-\u30ff\u30fc\u3400-\u9fff\uf900-\ufaff]+")
_LATIN_STOP = frozenset({
    "a", "am", "an", "and", "are", "as", "at", "be", "been", "being", "by", "can", "could",
    "did", "do", "does", "for", "from", "had", "has", "have", "he", "her", "his",
    "i", "in", "is", "it", "its", "may", "me", "might", "my", "not", "of", "on", "or", "our",
    "she", "should", "that", "the", "their", "they", "this", "to", "us", "was", "we", "were",
    "will", "with", "would", "you", "your",
})
_CJK_FUNCTION_CHARS = frozenset(
    "我你您她它们咱的得了着在是也就还要会能想去来到很太不没有和跟与及把被给对从这那哪每一个些"
    "吗呢吧啊么嘛呀哦哈啦才又再更最只而但或如若于之其此以所为让"
    "のはがをにでともへやかねよなてただすまし")
_CJK_STOP_BIGRAMS = frozenset((
    "今天", "明天", "昨天", "前天", "后天", "今晚", "明早", "周末", "晚上", "早上", "早晨", "上午", "下午", "中午",
    "傍晚", "凌晨", "半夜", "夜里", "现在", "最近", "刚才", "刚刚", "今年", "去年", "明年", "平时", "以前", "之前",
    "以后", "之后", "后来", "然后", "时候", "时间", "当时", "那时", "那天", "这天", "当天", "每天", "每周", "每月",
    "每年", "上周", "下周", "这周", "本周", "上次", "下次", "这次", "那次", "月底", "年底", "星期", "礼拜", "马上",
    "一会", "喜欢", "觉得", "知道", "可以", "什么", "怎么", "为什", "没有", "东西", "事情", "一起", "开始", "已经",
    "还是", "但是", "因为", "所以", "可能", "应该", "需要", "一下", "一点", "有点", "一些", "这样", "那样", "怎样",
    "这个", "那个", "哪个", "自己", "大家", "我们", "你们", "他们", "别人", "地方", "问题", "感觉", "真的", "其实",
    "好像", "比较", "特别", "非常", "一直", "一定", "总是", "经常", "还有", "而且", "或者", "如果", "虽然", "不过",
    "只是", "就是", "这么", "那么", "多少", "好的", "好多", "好吧", "谢谢", "麻烦", "帮忙", "看看", "说说", "告诉",
    "记得", "想要", "打算", "准备", "继续", "结束", "完成", "情况", "样子", "方面", "部分", "内容", "意思", "不错",
    "挺好", "很好", "有空", "出去", "回来", "回家",
))


class VersionConflict(ValueError):
    def __init__(self, current_version):
        super().__init__("version_conflict")
        self.current_version = current_version


def bigrams(text):
    tokens = set()
    for run in _CJK_OR_WORD.findall(text.lower()):
        if _CJK_RUN.match(run):
            tokens.update(run[i:i + 2] for i in range(max(len(run) - 1, 1)))
        else:
            tokens.add(run)
    return tokens


def normalized_text(text):
    return ' '.join(unicodedata.normalize('NFKC', text).casefold().split())


def _digest(text):
    return hashlib.sha256(normalized_text(text).encode()).hexdigest()


def overlap(x, y):
    return len(x & y) / min(len(x), len(y)) if x and y else 0.0


def mentions(reply, text):
    if any(run[i:i + MENTION_RUN] in reply for run in _CJK_RUN.findall(text) for i in range(len(run) - MENTION_RUN + 1)):
        return True
    reply_tokens, text_tokens = bigrams(reply), bigrams(text)
    if text_tokens - _LATIN_STOP:
        reply_tokens, text_tokens = reply_tokens - _LATIN_STOP, text_tokens - _LATIN_STOP
    return overlap(reply_tokens, text_tokens) >= MENTION_OVERLAP


def _episodes(refs):
    return {ref[len("episode:"):].split("@", 1)[0] for ref in refs if ref.startswith("episode:")}


def _cited(evidence):
    return _episodes(json.loads(evidence))


WINDOWS = "windows:"  # evidence: the [app, bundle_id, url_host, title] of the windows a fact was read from, as JSON


def _seen_hidden(hides, evidence):
    refs = json.loads(evidence)
    requires = {ref.removeprefix("requires:") for ref in refs if ref.startswith("requires:")}
    return any(hides(window) for ref in refs if ref.startswith(WINDOWS) for window in made_from(json.loads(ref[len(WINDOWS):]), requires))


CHARACTER_OWNER_PREFIX = "character:"


def _fact_owner(owner):
    return None if owner == "shared" else owner.removeprefix(CHARACTER_OWNER_PREFIX)


def _clears(scope, owner):
    if owner is None:
        return CLEARS[scope], ()
    return CLEARS[scope] + " AND owner IS ?", (_fact_owner(owner),)


class Memory:
    """A method whose name starts with _ runs under self.lock."""
    def __init__(self, db, clock=time.time):
        self.db, self.lock, self.clock = db, db.lock, clock
        # None: no lists, nothing is hidden
        self.blacklist = None
        self.revision = 0
        self.content_epoch = 0
        self.runs = None  # the run store, whose records quote what is remembered
        self.reading = {}  # line_id -> fact ids, until the reply has recorded its mentions
        with self.lock:
            missing = self.db.execute("SELECT id, text FROM facts WHERE state = 'active'"
                                      " AND text IS NOT NULL AND id NOT IN (SELECT rowid FROM facts_fts)").fetchall()
            if missing:
                self.db.executemany("INSERT INTO facts_fts (rowid, body) VALUES (?, ?)",
                                    [(row_id, " ".join(terms(text))) for row_id, text in missing])
                self.db.commit()

    def forgetting(self):
        """Held around the lock by what forgets a fact's words: the run store's lock comes before this one."""
        return nullcontext() if self.runs is None else self.runs.lock

    def forget_prompts(self, reason):
        with self.forgetting(), self.lock:
            self._forget_prompts(reason)

    def _forget_prompts(self, reason="memory_changed"):
        self.content_epoch += 1
        if self.runs is not None:
            self.runs.redact_details(reason)

    def _forget_words(self, fact_id):
        """Its words are never taken up again, and what they were read from is not read again."""
        read, runs = set(), set()
        for row_id, text, raw in self.db.execute("SELECT id, text, evidence FROM facts WHERE fact_id = ? AND text IS NOT NULL",
                                                 (fact_id,)).fetchall():
            self.db.execute("INSERT OR REPLACE INTO memory_tombstones VALUES (?, ?)", (_digest(text), self.clock()))
            read.update(f"history:{turn or ident}" for ident, turn in self.db.execute(
                "SELECT id, turn_id FROM history_turns WHERE instr(user_text, ?) > 0 OR instr(reply, ?) > 0"
                " OR instr(COALESCE(raw_reply, ''), ?) > 0", (text, text, text)))
            evidence = json.loads(raw)
            read.update("history:" + ref[len("role_run:"):] for ref in evidence if ref.startswith("role_run:"))
            runs.update(ref[len("agent_run:"):] for ref in evidence if ref.startswith("agent_run:"))
            for threads, in self.db.execute("SELECT threads FROM episodes WHERE id IN (SELECT value FROM json_each(?))",
                                            (json.dumps(list(_episodes(evidence))),)):
                read.update(source for thread in json.loads(threads) for source in thread.get("evidence", ())
                            if isinstance(source, str))
            self.db.execute("UPDATE facts SET evidence = ? WHERE id = ?", (json.dumps(unquoted(evidence), ensure_ascii=False), row_id))
        read.update(source for source, in self.db.execute("SELECT source_id FROM fact_sightings WHERE fact_id = ?", (fact_id,)))
        self.db.executemany("INSERT OR REPLACE INTO agent_memory_processed VALUES (?, 'forgotten')", [(source,) for source in read])
        if self.runs is not None and runs:
            self.runs.redact_details("memory_changed", runs)

    def _unindex(self, fact_id):
        self.db.execute("DELETE FROM fact_sightings WHERE fact_id = ?", (fact_id,))
        self.db.execute("DELETE FROM facts_fts WHERE rowid IN (SELECT id FROM facts WHERE fact_id = ?)", (fact_id,))

    def _supersede(self, fact_id):
        self._unindex(fact_id)
        [raw] = self.db.execute("SELECT evidence FROM facts WHERE fact_id = ? AND state = 'active'", (fact_id,)).fetchone()
        self.db.execute("UPDATE facts SET state = 'corrected', evidence = ? WHERE fact_id = ? AND state = 'active'",
                        (json.dumps(unquoted(json.loads(raw)), ensure_ascii=False), fact_id))

    def _retire(self, fact_id):
        self.content_epoch += 1  # a pass that reads it could write it down again in other words
        self._forget_words(fact_id)
        self._unindex(fact_id)
        self.db.execute("UPDATE facts SET state = 'deleted', text = NULL, evidence = '[]' WHERE fact_id = ?", (fact_id,))

    def add(self, text, source, kind="fact", evidence=(), by="user", owner=None):
        fact_id = str(uuid.uuid4())
        with self.lock:
            self._insert(fact_id, 1, kind, text, source, json.dumps(list(evidence), ensure_ascii=False), None, owner=owner, by=by)
            self.db.commit()
            self.revision += 1
        return fact_id

    def known(self, text, kind, source, owner):
        """The fact_id of the active fact that says just this, or None."""
        with self.lock:
            row = self.db.execute("SELECT fact_id FROM facts WHERE state = 'active' AND kind = ? AND text = ?"
                                  " AND source = ? AND (owner IS NULL OR owner = ?) ORDER BY id DESC",
                                  (kind, text, source, owner)).fetchone()
        return None if row is None else row[0]

    def _suppressed(self, text):
        return self.db.execute('SELECT 1 FROM memory_tombstones WHERE digest=?', (_digest(text),)).fetchone() is not None

    def check(self, fact_id, expected_version=None):
        """KeyError or VersionConflict when delete() would refuse."""
        with self.lock:
            row = self.db.execute("SELECT version FROM facts WHERE fact_id = ? AND state = 'active'", (fact_id,)).fetchone()
        if row is None:
            raise KeyError(fact_id)
        if expected_version is not None and row[0] != expected_version:
            raise VersionConflict(row[0])

    def delete(self, fact_id, *, expected_version=None):
        with self.forgetting(), self.lock:
            self.check(fact_id, expected_version)
            with self.db:
                self._retire(fact_id)
            self.revision += 1

    def delete_since(self, cutoff, sources):
        with self.forgetting(), self.lock:
            rows = self.db.execute(
                f"SELECT id, fact_id, state FROM facts WHERE state IN ('active', 'corrected') AND recorded_at >= ?"
                f" AND source IN ({', '.join('?' * len(sources))})", (cutoff, *sources)).fetchall()
            return self._retire_all(rows)

    def _retire_all(self, rows):
        fact_ids = [fact_id for _, fact_id, state in rows if state == "active"]
        if rows:
            with self.db:
                for fact_id in fact_ids:
                    readers = [line for line, facts in self.reading.items() if fact_id in facts]
                    self.db.execute("INSERT INTO memory_settings VALUES (?, ?)", (PENDING_ERASURE + fact_id, json.dumps(readers)))
                    self._retire(fact_id)
                # A correction can have a different source. Erase only the old version that matched, and the replies that told it.
                self.db.execute("INSERT OR REPLACE INTO memory_settings SELECT ? || f.fact_id || '@' || f.version, json_group_array(u.line_id)"
                                " FROM facts f JOIN fact_uses u USING(fact_id, version) WHERE u.mode = 'mentioned'"
                                " AND f.id IN (SELECT value FROM json_each(?)) GROUP BY f.id",
                                (PENDING_ERASURE, json.dumps([ident for ident, _, state in rows if state == "corrected"])))
                self.db.executemany("UPDATE facts SET state = 'deleted', text = NULL, evidence = '[]' WHERE id = ?",
                                    [(ident,) for ident, _, state in rows if state == "corrected"])
                self._forget_prompts()
            self.revision += 1
        return fact_ids

    def pending_erasures(self):
        """The ids of the facts, and <fact_id>@<version> for an earlier version that went alone."""
        with self.lock:
            return [key.removeprefix(PENDING_ERASURE) for key, in self.db.execute(
                "SELECT key FROM memory_settings WHERE key GLOB ?", (PENDING_ERASURE + "*",))]

    def finish_erasures(self, fact_ids):
        with self.lock, self.db:
            self.db.executemany("DELETE FROM memory_settings WHERE key = ?", [(PENDING_ERASURE + ident,) for ident in fact_ids])

    def delete_derived(self, episode_ids=None, revoked=(), hides=None):
        """episode_ids None: any episode, and whatever else was seen on the screen."""
        with self.forgetting(), self.lock:
            return self._retire_all(self._derived(episode_ids, revoked, hides))

    def _derived(self, episode_ids, revoked=(), hides=None):
        ids = None if episode_ids is None else set(map(str, episode_ids))
        marks = {f"requires:{kind}" for kind in revoked}
        rows = self.db.execute("SELECT id, fact_id, state, evidence FROM facts WHERE state IN ('active', 'corrected')"
                               " AND source IN (?, ?)", OBSERVED).fetchall()
        return [(ident, fact_id, state) for ident, fact_id, state, evidence in rows
                if (any(ref.startswith(("episode:", "requires:", WINDOWS)) for ref in json.loads(evidence)) if ids is None
                    else not ids.isdisjoint(_cited(evidence)))
                or not marks.isdisjoint(json.loads(evidence)) or hides is not None and _seen_hidden(hides, evidence)]

    def derived_count(self, episode_ids, revoked):
        with self.lock:
            return sum(state == "active" for _, _, state in self._derived(episode_ids, revoked))

    def _judge(self, facts):
        if self.blacklist is None:
            return lambda source, evidence: False

        cited = functools.cache(_cited)
        wanted = sorted({ident for source, evidence in facts if source in OBSERVED for ident in cited(evidence)})
        try:
            hides, hides_text = judges(self.blacklist)
        except OSError:  # unreadable lists hide every observed fact
            hides, hides_text = (lambda window: True), (lambda text: True)
        hidden = {row[0] for row in self.db.execute(f"SELECT j.value, d.* FROM json_each(?) j JOIN ({SELECT_EPISODE}) d"
                                                    " ON d.id = j.value", (json.dumps(wanted),))
                  if episode_hidden(hides, row[1:], hides_text) is not False}
        return lambda source, evidence: source in OBSERVED and (any(ident in hidden for ident in cited(evidence))
                                                                or _seen_hidden(hides, evidence))

    def learned(self, source_ids, character_id):
        """source id -> [{id, text}] of the facts character_id may see that were first taken from it."""
        with self.lock:
            rows = self.db.execute(
                f"SELECT s.source_id, f.fact_id, f.text, f.source, f.evidence FROM fact_sightings s JOIN facts f USING(fact_id)"
                f" WHERE s.source_id IN ({', '.join('?' * len(source_ids))}) AND f.state = 'active'"
                " AND f.changed_by = 'pipeline' AND (f.owner IS NULL OR f.owner = ?) AND NOT EXISTS (SELECT 1 FROM"
                " fact_sightings e WHERE e.fact_id = s.fact_id AND e.rowid < s.rowid) ORDER BY f.id",
                (*source_ids, character_id)).fetchall()
            return self._grouped(rows)

    def used(self, line_ids):
        """line id -> [{id, text}] of the facts still kept that its run read with a tool or its words repeat."""
        with self.lock:
            return self._grouped(self.db.execute(
                "SELECT DISTINCT u.line_id, f.fact_id, f.text, f.source, f.evidence FROM fact_uses u JOIN facts f USING(fact_id, version)"
                " WHERE u.line_id IN (SELECT value FROM json_each(?)) AND f.state = 'active' ORDER BY f.id",
                (json.dumps(list(line_ids)),)).fetchall())

    def _grouped(self, rows):
        """key -> [{id, text}] of (key, fact_id, text, source, evidence) rows, without the hidden facts."""
        hidden, found = self._judge([(source, evidence) for *_, source, evidence in rows]), {}
        for key, fact_id, text, source, evidence in rows:
            if not hidden(source, evidence):
                found.setdefault(key, []).append({"id": fact_id, "text": text})
        return found

    def requires(self, fact):
        """The permissions a fact needs, none for the user's own word; window_text for an episode that is gone and names none, and
        for one an earlier version read from the screen."""
        if fact["source"] in TRUSTED:
            return set()
        evidence = fact["evidence"]
        kinds, cited = {ref[len("requires:"):] for ref in evidence if ref.startswith("requires:")}, _episodes(evidence)
        if kinds or not cited:
            return kinds or ({"window_text"} if fact["source"] == "observed_context" else set())
        with self.lock:
            rows = self.db.execute("SELECT threads FROM episodes WHERE id IN (SELECT value FROM json_each(?))",
                                   (json.dumps(list(cited)),)).fetchall()
        return {kind for threads, in rows for thread in json.loads(threads) for kind in thread.get("requires", ())} \
            | ({"window_text"} if len(rows) < len(cited) else set())

    def name(self):
        """(fact_id, text, version, when it was said) of what every character calls the user, or None."""
        with self.lock:
            return self.db.execute(f"SELECT f.fact_id, text, version, COALESCE(occurred_at, recorded_at) FROM facts f LEFT JOIN fact_marks m ON m.fact_id = f.fact_id"
                                   f" WHERE kind = 'name' AND state = 'active' AND owner IS NULL AND COALESCE(m.quiet, 0) = 0"
                                   f" AND source IN ({', '.join('?' * len(TRUSTED))}) ORDER BY recorded_at DESC, f.id DESC",
                                   TRUSTED).fetchone()

    def title(self):
        name = self.name()
        return None if name is None else name[1]

    def visible(self, character_id, fact_ids=None):
        """fact_ids: only those of them."""
        if fact_ids is None:
            return self.active(where=" AND (owner IS NULL OR owner=?)", args=(character_id,))
        return self.active(where=" AND (owner IS NULL OR owner=?) AND f.fact_id IN (SELECT value FROM json_each(?))",
                           args=(character_id, json.dumps(list(fact_ids))))

    def search(self, query, *, character_id=None, k=200):
        fts = match_query(query)
        if fts is None:
            return []
        owner_sql = "AND f.owner IS NULL" if character_id is None else "AND (f.owner IS NULL OR f.owner = ?)"
        args = (fts, *(() if character_id is None else (character_id,)))
        with self.lock:
            cursor = self.db.execute(
                f"SELECT f.fact_id, bm25(facts_fts), f.source, f.evidence FROM facts_fts JOIN facts f ON f.id = facts_fts.rowid"
                f" WHERE facts_fts MATCH ? AND f.state = 'active' {owner_sql}"
                f" ORDER BY bm25(facts_fts), f.recorded_at DESC, f.id DESC", args)
            rows = []
            while len(rows) < k and (more := cursor.fetchmany(k)):
                hidden = self._judge([(source, evidence) for _, _, source, evidence in more])
                rows += [(fact_id, score) for fact_id, score, source, evidence in more if not hidden(source, evidence)]
            rows = rows[:k]
        # bm25() is negative and lower is better.
        return [(fact_id, max(1e-6, -float(score))) for fact_id, score in rows]

    def active(self, *, owner=None, where="", args=()):
        if owner is not None:
            where, args = " AND owner IS ?", (_fact_owner(owner),)
        with self.lock:
            rows = self.db.execute(f"SELECT {', '.join('f.' + c for c in COLUMNS)}, COALESCE(m.quiet, 0)"
                                   f" FROM facts f LEFT JOIN fact_marks m ON m.fact_id = f.fact_id"
                                   f" WHERE state = 'active'{where} ORDER BY recorded_at, id", args).fetchall()
            facts = [dict(zip((*COLUMNS, "quiet"), row)) for row in rows]
            hidden = self._judge([(fact["source"], fact["evidence"]) for fact in facts])
            facts = [fact for fact in facts if not hidden(fact["source"], fact["evidence"])]
        for fact in facts:
            fact["quiet"] = bool(fact["quiet"])
            fact["evidence"] = [ref for ref in json.loads(fact["evidence"]) if not ref.startswith(WINDOWS)]
        return facts

    def record_uses(self, uses, line_id, mode):
        at = self.clock()
        try:
            with self.lock, self.db:
                self.db.executemany("INSERT INTO fact_uses (fact_id, version, line_id, used_at, mode)"
                                    " SELECT ?,?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM fact_uses"
                                    " WHERE fact_id=? AND version=? AND line_id=? AND mode=?)",
                                    [(fact_id, version, line_id, at, mode, fact_id, version, line_id, mode)
                                     for fact_id, version in uses])
        except sqlite3.Error:
            LOG.exception("fact_uses_write_failed")  # a full disk must not end her line

    def lines(self, fact_id):
        with self.lock:
            rows = self.db.execute("SELECT line_id FROM fact_uses WHERE fact_id = ? AND mode = 'mentioned'"
                                   " ORDER BY rowid", (fact_id,)).fetchall()
            pending = self.setting(PENDING_ERASURE + fact_id)
        return list(dict.fromkeys([line_id for line_id, in rows] + (json.loads(pending) if pending else [])))

    def paused(self):
        with self.lock:
            return self._paused()

    def set_paused(self, on):
        with self.lock:
            if self._paused() and not on:
                self.db.execute("INSERT OR REPLACE INTO memory_settings VALUES('agent_memory_since',?)",(str(self.clock()),))
            self.content_epoch += 1
            self.db.execute("INSERT OR REPLACE INTO memory_settings (key, value) VALUES ('paused', ?)",
                            ("1" if on else "0",))
            self.db.commit()

    def character_came(self, character_id):
        """Keeps from when on each character is the one on the desktop; the time character_id came, 0 for the first."""
        with self.lock:
            row = self.db.execute("SELECT value FROM memory_settings WHERE key = 'character_came' AND json_valid(value)").fetchone()
        came, now = json.loads(row[0]) if row else [], self.clock()
        if self.setting("characters_met") is None:
            self._set_met({who for _, who in came})
        if not came or came[-1][1] != character_id:
            came = [entry for entry, later in zip(came, came[1:] + [[now]]) if later[0] > now - CAME_KEEP_S] \
                + [[now if came else 0, character_id]]
            self.set_setting("character_came", json.dumps(came))
        return came[-1][0]

    def _met(self):
        return set(json.loads(self.setting("characters_met") or "[]"))

    def _set_met(self, characters):
        self.set_setting("characters_met", json.dumps(sorted(characters)))

    def met(self, character_id):
        """Whether the user has seen what she does when they first meet."""
        return character_id in self._met()

    def meet(self, character_id, on=True):
        with self.lock:
            self._set_met(self._met() | {character_id} if on else self._met() - {character_id})

    def was_there(self, character_id):
        """(start, end) -> whether character_id was the one on the desktop all that time."""
        came = json.loads(self.setting("character_came") or "null") or [[0, character_id]]
        spans = [(since, until) for (since, who), (until, _) in zip(came, came[1:] + [[math.inf, None]]) if who == character_id]
        return lambda start, end: any(since <= start and end <= until for since, until in spans)

    def setting(self, key):
        with self.lock:
            row = self.db.execute("SELECT value FROM memory_settings WHERE key = ?", (key,)).fetchone()
        return None if row is None else row[0]

    def set_setting(self, key, value):
        """value None removes the key."""
        with self.lock:
            if value is None:
                self.db.execute("DELETE FROM memory_settings WHERE key = ?", (key,))
            else:
                self.db.execute("INSERT OR REPLACE INTO memory_settings (key, value) VALUES (?, ?)", (key, value))
            self.db.commit()

    def ids(self, scope, owner):
        """Of the active facts clear() takes."""
        where, args = _clears(scope, owner)
        with self.lock:
            return [row[0] for row in self.db.execute(f"SELECT fact_id FROM facts{where} AND state = 'active'", args)]

    def clear(self, scope="facts", owner=None):
        """The ids of the facts that were active."""
        where, args = _clears(scope, owner)
        with self.forgetting(), self.lock, self.db:
            self.db.forget_copies()  # a damaged file set aside can hold a fact the store does not
            rows = self.db.execute(f"SELECT fact_id, MAX(state = 'active') FROM facts{where} GROUP BY fact_id", args).fetchall()
            pending = set(self.pending_erasures())
            for fact_id, _ in rows:
                if fact_id in pending:
                    self.db.execute("UPDATE memory_settings SET value = ? WHERE key = ?",
                                    (json.dumps(self.lines(fact_id)), PENDING_ERASURE + fact_id))
                self._retire(fact_id)
            if rows:
                self._forget_prompts()
            self.db.execute(f"DELETE FROM fact_uses WHERE fact_id IN (SELECT fact_id FROM facts{where})", args)
            self.db.execute(f"DELETE FROM facts{where}", args)
            self.db.execute("DELETE FROM fact_marks WHERE fact_id NOT IN (SELECT fact_id FROM facts)")
            self.revision += 1
        return [fact_id for fact_id, active in rows if active]

    def set_quiet(self, fact_id, on):
        with self.lock:
            if self.db.execute("SELECT 1 FROM facts WHERE fact_id = ? AND state = 'active'", (fact_id,)).fetchone() is None:
                raise KeyError(fact_id)
            self.db.execute("INSERT INTO fact_marks (fact_id, quiet) VALUES (?, ?)"
                            " ON CONFLICT (fact_id) DO UPDATE SET quiet = excluded.quiet", (fact_id, int(on)))
            self.db.commit()

    def _locked(self, fact_id):
        """The user locked it in an earlier version: only the user changes or deletes it."""
        row = self.db.execute("SELECT locked FROM fact_marks WHERE fact_id = ?", (fact_id,)).fetchone()
        return row is not None and row[0] == 1

    def _paused(self):
        row = self.db.execute("SELECT value FROM memory_settings WHERE key = 'paused'").fetchone()
        return row is not None and row[0] == "1"

    def _insert(self, fact_id, version, kind, text, source, evidence, occurred_at, owner=None, *, by):
        """occurred_at: when the user said or did it; None: now, as it is recorded."""
        row_id = self.db.execute("INSERT INTO facts (fact_id, version, kind, text, source, evidence, occurred_at, recorded_at,"
                        " state, owner, changed_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)",
                        (fact_id, version, kind, text, source, evidence, occurred_at, self.clock(), owner, by)).lastrowid
        if text:
            self.db.execute("INSERT INTO facts_fts (rowid, body) VALUES (?, ?)", (row_id, " ".join(terms(text))))

    def correct(self, fact_id, text, *, expected_version=None):
        with self.forgetting(), self.lock, self.db:
            row = self.db.execute("SELECT version, kind, source, owner FROM facts WHERE fact_id = ? AND state = 'active'",
                                  (fact_id,)).fetchone()
            if row is None:
                raise KeyError(fact_id)
            version, kind, source, owner = row
            if expected_version is not None and version != expected_version:
                raise VersionConflict(version)
            self._correct(fact_id, version, kind, text, "confirmed_by_user" if source in OBSERVED else source, owner, by="user")
            self.revision += 1
        return version + 1

    def _correct(self, fact_id, version, kind, text, source, owner, evidence=None, *, by):
        """version: the one that goes. evidence None: of its own the dates of the words it was taken from."""
        self._forget_words(fact_id)
        if evidence is None:
            [kept] = self.db.execute("SELECT evidence FROM facts WHERE fact_id = ? AND version = ?", (fact_id, version)).fetchone()
            evidence = [ref for ref in json.loads(kept) if ref.startswith(QUOTE)]
        self._supersede(fact_id)
        self._insert(fact_id, version + 1, kind, text, source, json.dumps(evidence, ensure_ascii=False), None, owner=owner, by=by)
