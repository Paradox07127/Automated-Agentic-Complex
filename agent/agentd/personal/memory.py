import functools
import hashlib
import heapq
import json
import re
import threading
import time
import unicodedata
import uuid

from infra import localtime
from personal.episodes import SELECT as SELECT_EPISODE, judges, _hidden as episode_hidden
from personal.history import match_query, terms

SOURCES = ("asserted_by_user", "observed_context", "inferred_hypothesis", "confirmed_by_user")
TRUSTED = ("asserted_by_user", "confirmed_by_user")
KINDS = ("fact", "preference", "experience", "agreement", "name", "birthday")
OBSERVED = ("observed_context", "inferred_hypothesis")
COLUMNS = ("fact_id", "version", "kind", "text", "source", "evidence", "occurred_at", "recorded_at", "last_used_at",
           "reinforcement", "reinforced_at", "owner")
STALE_AFTER = 30 * 86400  # seconds since its last use, or its recording
# N.E.K.O. memory/evidence.py (Apache-2.0) EVIDENCE_REIN_HALF_LIFE_DAYS = 30; there is no disputation signal here.
REINFORCE_HALF_LIFE = 30 * 86400
RELEVANT = 0.15  # one bigram shared with a fact of up to six bigrams
MENTION_RUN, MENTION_OVERLAP = 4, 0.3  # CJK characters in a row, or the share of tokens and bigrams
RECENT_USES = 5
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
# A CJK bigram holding one of these names nothing: Chinese, then Japanese kana.
_CJK_FUNCTION_CHARS = frozenset(
    "我你您她它们咱的得了着在是也就还要会能想去来到很太不没有和跟与及把被给对从这那哪每一个些"
    "吗呢吧啊么嘛呀哦哈啦才又再更最只而但或如若于之其此以所为让"
    "のはがをにでともへやかねよなてただすまし")
# CJK bigrams that unrelated lines share all the time.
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


class CascadeChanged(ValueError):
    def __init__(self, fact_ids):
        super().__init__("cascade_changed")
        self.fact_ids = fact_ids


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


def _cited(evidence):
    """The episode ids of a fact's evidence, "episode:<id>@<YYYY-MM-DD>"."""
    return [ref[len("episode:"):].split("@", 1)[0] for ref in json.loads(evidence) if ref.startswith("episode:")]


CHARACTER_OWNER_PREFIX = "character:"


def _fact_owner(owner):
    return None if owner == "shared" else owner.removeprefix(CHARACTER_OWNER_PREFIX)


def _clears(scope, owner):
    if owner is None:
        return CLEARS[scope], ()
    return CLEARS[scope] + " AND owner IS ?", (_fact_owner(owner),)


class Memory:
    """A method whose name starts with _ runs under self.lock."""
    def __init__(self, db, lock=None, clock=time.time):
        self.db, self.clock = db, clock
        self.lock = threading.Lock() if lock is None else lock
        # None: no lists, nothing is hidden
        self.blacklist = None
        self.revision = 0  # bumped on every write; callers compare it before committing a reply
        self.content_epoch = 0  # bumped when content is erased: diagnostics in flight drop theirs
        with self.lock:
            missing = self.db.execute("SELECT id, text FROM facts WHERE state IN ('active', 'candidate')"
                                      " AND text IS NOT NULL AND id NOT IN (SELECT rowid FROM facts_fts)").fetchall()
            if missing:
                self.db.executemany("INSERT INTO facts_fts (rowid, body) VALUES (?, ?)",
                                    [(row_id, " ".join(terms(text))) for row_id, text in missing])
                self.db.commit()

    def _redact_agent_journal(self):
        """Any run's context may hold a copy of the changed fact."""
        self.content_epoch += 1
        self.db.execute("UPDATE memory_agent_runs SET detail=NULL,redacted_reason='memory_changed'")

    def _forget_words(self, fact_id):
        """Suppresses every kept text of fact_id and the turns it came from."""
        for text,evidence in self.db.execute('SELECT text,evidence FROM facts WHERE fact_id=? AND text IS NOT NULL',(fact_id,)).fetchall():
            self.db.execute('INSERT OR REPLACE INTO memory_tombstones VALUES(?,?)', (_digest(text), self.clock()))
            sources = {'history:'+str(turn or ident) for ident,turn in self.db.execute(
                'SELECT id,turn_id FROM history_turns WHERE instr(user_text,?)>0 OR instr(reply,?)>0'
                ' OR instr(COALESCE(raw_reply,\'\'),?)>0',(text,text,text))}
            cited = json.loads(evidence)
            sources.update('history:'+ref[len('role_run:'):] for ref in cited if ref.startswith('role_run:'))
            self.db.executemany('INSERT OR REPLACE INTO agent_memory_processed VALUES(?,?)',[(v,'forgotten') for v in sources])

    def _unindex(self, fact_ids):
        ids = [(ident,) for ident in fact_ids]
        self.db.executemany('DELETE FROM fact_sightings WHERE fact_id=?', ids)
        self.db.executemany("DELETE FROM facts_fts WHERE rowid IN (SELECT id FROM facts WHERE fact_id=?)", ids)

    def _supersede(self, fact_id):
        self._unindex([fact_id])
        self.db.execute("UPDATE facts SET state='corrected' WHERE fact_id=? AND state IN ('active','candidate')",
                        (fact_id,))

    def _tombstone(self, fact_ids, within=None):
        """The caller retires fact_ids. within: from clear(), the facts being cleared; an episode others cite stays."""
        by_episode = self._by_episode()
        gone = () if within is None else {episode for episode, ids in by_episode.items() if not ids <= within}
        affected, removed_episodes = self._walk(fact_ids, by_episode, gone)
        for ident in affected: self._forget_words(ident)
        sources = set()
        for ident in removed_episodes:
            row = self.db.execute('SELECT threads FROM episodes WHERE id=? AND version=3', (ident,)).fetchone()
            sources.update(v for t in json.loads(row[0]) for v in t.get('evidence', []) if isinstance(v, str))
        self.db.executemany('INSERT OR REPLACE INTO agent_memory_processed VALUES(?,?)', [(v, 'forgotten') for v in sources])
        # A retired episode retires every fact citing it, confirmed ones too: none stays without its evidence.
        self._unindex(affected)
        self.db.executemany("UPDATE facts SET text=NULL,state='deleted' WHERE fact_id=?",
                            [(ident,) for ident in affected - set(fact_ids)])
        for table,key in (('episodes_fts','rowid'),('episodes','id')):
            self.db.executemany(f'DELETE FROM {table} WHERE {key}=?',[(v,) for v in removed_episodes])
        return affected

    def tombstoned(self, fact_id):
        """The other fact_ids that deleting fact_id retires."""
        with self.lock:
            if not self._live(fact_id):
                raise KeyError(fact_id)
            return self._cascade(fact_id)

    def _cascade(self, fact_id):
        return sorted(self._walk([fact_id], self._by_episode())[0] - {fact_id})

    def _by_episode(self):
        """Episode id -> the live fact_ids citing it."""
        by_episode = {}
        for ident, evidence in self.db.execute("SELECT fact_id,evidence FROM facts WHERE state IN ('active','candidate')"):
            for episode in _cited(evidence): by_episode.setdefault(episode, set()).add(ident)
        return by_episode

    def _walk(self, fact_ids, by_episode, gone=()):
        """(fact_ids, v3 episode ids) that retiring fact_ids retires, transitively, past the episodes in gone."""
        pending, affected, episodes = list(fact_ids), set(), set()
        while pending:
            current = pending.pop()
            if current in affected: continue
            affected.add(current)
            for (evidence,) in self.db.execute('SELECT evidence FROM facts WHERE fact_id=? AND text IS NOT NULL',
                                               (current,)).fetchall():
                for ident in _cited(evidence):
                    if ident not in gone and self.db.execute('SELECT 1 FROM episodes WHERE id=? AND version=3',
                                                             (ident,)).fetchone():
                        episodes.add(ident)
                        pending.extend(by_episode.get(ident, set()) - affected)
        return affected, episodes

    def revoked_with(self, fact_ids):
        """The retired facts sharing evidence with fact_ids, for withdrawing the speech and history that used them."""
        with self.lock:
            refs, live, citing = {}, set(), {}
            for ident, state, evidence in self.db.execute('SELECT fact_id,state,evidence FROM facts'):
                cited = _cited(evidence)
                refs.setdefault(ident, set()).update(cited)
                for ref in cited: citing.setdefault(ref, set()).add(ident)
                if state in ('active', 'candidate'): live.add(ident)
            pending, visited = list(fact_ids), set()
            while pending:
                ident = pending.pop()
                if ident in visited: continue
                visited.add(ident)
                pending.extend(other for ref in refs.get(ident, ()) for other in citing[ref] - live - visited)
            return (visited & refs.keys()) - live

    def add(self, text, source, kind="fact", evidence=(), manual=False, state="active", expected_absent=False,
            by="user", owner=None):
        fact_id = str(uuid.uuid4())
        with self.lock:
            if self._paused() and not manual:
                return None
            if expected_absent:
                old = self.db.execute("SELECT version FROM facts WHERE kind=? AND state IN ('active','candidate')", (kind,)).fetchone()
                if old: raise VersionConflict(old[0])
            self._insert(fact_id, 1, kind, text, source, json.dumps(list(evidence)), None, state=state, owner=owner,
                         by=by)
            self.db.commit()
            self.revision += 1
        return fact_id

    def reinforce(self, text, kind, source, owner):
        """+1 for an active fact the user said again; its fact_id, or None when there is none."""
        with self.lock:
            row = self.db.execute("SELECT id, fact_id FROM facts WHERE state = 'active' AND kind = ? AND text = ?"
                                  " AND source = ? AND (owner IS NULL OR owner = ?) ORDER BY id DESC",
                                  (kind, text, source, owner)).fetchone()
            if row is None:
                return None
            self.db.execute("UPDATE facts SET reinforcement = reinforcement + 1, reinforced_at = ? WHERE id = ?",
                            (self.clock(), row[0]))
            self.db.commit()
        return row[1]

    def reject(self, fact_id, *, expected_version):
        with self.lock:
            row = self.db.execute("SELECT version,text FROM facts WHERE fact_id=? AND state='candidate'", (fact_id,)).fetchone()
            if row is None: raise KeyError(fact_id)
            if row[0] != expected_version: raise VersionConflict(row[0])
            self.db.execute('INSERT OR REPLACE INTO memory_tombstones VALUES(?,?)', (_digest(row[1]), self.clock()))
            self._unindex([fact_id])
            self.db.execute("UPDATE facts SET state='rejected',text=NULL WHERE fact_id=?", (fact_id,))
            self._redact_agent_journal()
            self.db.commit()
            self.revision += 1

    def _suppressed(self, text):
        return self.db.execute('SELECT 1 FROM memory_tombstones WHERE digest=?', (_digest(text),)).fetchone() is not None

    def _sight(self, fact_id, sources, confidence):
        self.db.executemany('INSERT OR IGNORE INTO fact_sightings VALUES(?,?,?,?)',
                            [(fact_id, s['source_id'], time.strftime('%Y-%m-%d', time.localtime(s['at'])), confidence)
                             for s in sources])
        days = self.db.execute('SELECT COUNT(DISTINCT day) FROM fact_sightings WHERE fact_id=? AND confidence>=0.8',
                               (fact_id,)).fetchone()[0]
        if days >= 3:
            self.db.execute("UPDATE facts SET state='active' WHERE fact_id=? AND state='candidate'", (fact_id,))

    def delete(self, fact_id, *, expected_version=None, cascade=None):
        """cascade: the other fact_ids the user was shown; CascadeChanged when they differ now."""
        with self.lock:
            row = self.db.execute("SELECT version FROM facts WHERE fact_id=? AND state IN ('active','candidate')", (fact_id,)).fetchone()
            if row is None: raise KeyError(fact_id)
            if expected_version is not None and row[0] != expected_version: raise VersionConflict(row[0])
            if cascade is not None and sorted(set(cascade)) != (current := self._cascade(fact_id)):
                raise CascadeChanged(current)
            self._retire_all([fact_id])

    def delete_since(self, cutoff, sources):
        with self.lock:
            fact_ids = [row[0] for row in self.db.execute(
                f"SELECT fact_id FROM facts WHERE state IN ('active', 'candidate') AND recorded_at >= ?"
                f" AND source IN ({', '.join('?' * len(sources))})", (cutoff, *sources))]
            return self._retire_all(fact_ids)

    def _retire_all(self, fact_ids):
        if fact_ids:
            with self.db:
                fact_ids += sorted(self._tombstone(fact_ids) - set(fact_ids))
                self._redact_agent_journal()
                self.db.executemany("UPDATE facts SET state = 'deleted', text = NULL WHERE fact_id = ?",
                                    [(fact_id,) for fact_id in fact_ids])
            self.revision += 1
        return fact_ids

    def delete_derived(self, episode_ids=None, revoked=()):
        """episode_ids None: any episode; revoked: the observation kinds whose facts go too."""
        with self.lock:
            return self._retire_all(self._derived(episode_ids, revoked))

    def _derived(self, episode_ids, revoked=()):
        ids = None if episode_ids is None else set(map(str, episode_ids))
        marks = {f"requires:{kind}" for kind in revoked}
        rows = self.db.execute("SELECT fact_id, evidence FROM facts WHERE state IN ('active', 'candidate')"
                               " AND source IN (?, ?)", OBSERVED).fetchall()
        return [fact_id for fact_id, evidence in rows
                if (cited := _cited(evidence)) and (ids is None or not ids.isdisjoint(cited))
                or not marks.isdisjoint(json.loads(evidence))]

    def derived_preview(self, episode_ids, gone=(), revoked=()):
        """What delete_derived(episode_ids, revoked) would retire once the episodes in gone are deleted."""
        with self.lock:
            return self._walk(self._derived(episode_ids, revoked), self._by_episode(), {str(ident) for ident in gone})

    def _judge(self, facts):
        """hidden(source, evidence): whether the lists now hide an episode that an observed fact cites."""
        if self.blacklist is None:
            return lambda source, evidence: False

        cited = functools.cache(_cited)
        wanted = sorted({ident for source, evidence in facts if source in OBSERVED for ident in cited(evidence)})
        try:
            hides, hides_text = judges(self.blacklist)
        except OSError:  # unreadable lists hide every observed fact
            hides, hides_text = (lambda window: True), (lambda text: True)
        # j.value is text and compares as `e.id = ?` does: "07" names episode 7.
        hidden = {row[0] for row in self.db.execute(f"SELECT j.value, d.* FROM json_each(?) j JOIN ({SELECT_EPISODE}) d"
                                                    " ON d.id = j.value", (json.dumps(wanted),))
                  if episode_hidden(hides, row[1:], hides_text) is not False}
        return lambda source, evidence: source in OBSERVED and any(ident in hidden for ident in cited(evidence))

    def active(self, *, owner=None):
        return self._records('active', owner)

    def title(self):
        """The latest shared trusted name not marked quiet: how every character calls the user."""
        with self.lock:
            row = self.db.execute(f"SELECT text FROM facts f LEFT JOIN fact_marks m ON m.fact_id = f.fact_id"
                                  f" WHERE kind = 'name' AND state = 'active' AND owner IS NULL AND COALESCE(m.quiet, 0) = 0"
                                  f" AND source IN ({', '.join('?' * len(TRUSTED))}) ORDER BY recorded_at DESC, f.id DESC",
                                  TRUSTED).fetchone()
        return None if row is None else row[0]

    def visible(self, character_id):
        return self._records('active', where=" AND (owner IS NULL OR owner=?)", args=(character_id,))

    def candidates(self, *, owner=None):
        return [{**row,'state':'candidate'} for row in self._records('candidate', owner)]

    def search(self, query, *, character_id=None, states=("active",), k=200):
        fts = match_query(query)
        if fts is None or not states:
            return []
        marks = ", ".join("?" * len(states))
        owner_sql = "AND f.owner IS NULL" if character_id is None else "AND (f.owner IS NULL OR f.owner = ?)"
        args = (fts, *states, *(() if character_id is None else (character_id,)))
        with self.lock:
            cursor = self.db.execute(
                f"SELECT f.fact_id, bm25(facts_fts), f.source, f.evidence FROM facts_fts JOIN facts f ON f.id = facts_fts.rowid"
                f" WHERE facts_fts MATCH ? AND f.state IN ({marks}) {owner_sql}"
                f" ORDER BY bm25(facts_fts), f.recorded_at DESC, f.id DESC", args)
            rows = []
            # By k at a time, so the lists judge about as many as are returned.
            while len(rows) < k and (more := cursor.fetchmany(k)):
                hidden = self._judge([(source, evidence) for _, _, source, evidence in more])
                rows += [(fact_id, score) for fact_id, score, source, evidence in more if not hidden(source, evidence)]
            rows = rows[:k]
        # bm25() is negative and lower is better.
        return [(fact_id, max(1e-6, -float(score))) for fact_id, score in rows]

    def similar(self, text, kind, k=5, *, character_id=None):
        with self.lock:
            rows = self.db.execute("SELECT fact_id,text,source,evidence FROM facts WHERE kind=? AND state IN ('active','candidate')"
                                   " AND (owner IS NULL OR owner=?) ORDER BY recorded_at DESC,id DESC", (kind, character_id)).fetchall()
            hidden = self._judge([(source, evidence) for _, _, source, evidence in rows])
            rows = [(fact_id, value) for fact_id, value, source, evidence in rows if not hidden(source, evidence)]
        query_grams = bigrams(text)
        matches = heapq.nlargest(k, rows, key=lambda row: overlap(query_grams, bigrams(row[1])))
        return [{"fact_id": fact_id, "text": value} for fact_id, value in matches]

    def _records(self, state, owner=None, where="", args=()):
        if owner is not None:
            where, args = " AND owner IS ?", (_fact_owner(owner),)
        with self.lock:
            rows = self.db.execute(f"SELECT {', '.join('f.' + c for c in COLUMNS)}, COALESCE(m.locked, 0),"
                                   f" COALESCE(m.quiet, 0) FROM facts f LEFT JOIN fact_marks m ON m.fact_id = f.fact_id"
                                   f" WHERE state = ?{where} ORDER BY recorded_at, id", (state,*args)).fetchall()
            facts = [dict(zip((*COLUMNS, "locked", "quiet"), row)) for row in rows]
            hidden = self._judge([(fact["source"], fact["evidence"]) for fact in facts])
            facts = [fact for fact in facts if not hidden(fact["source"], fact["evidence"])]
        now = self.clock()
        for fact in facts:
            fact["locked"], fact["quiet"] = bool(fact["locked"]), bool(fact["quiet"])
            fact["evidence"] = json.loads(fact["evidence"])
            fact["stale"] = (fact["last_used_at"] or fact["recorded_at"]) < now - STALE_AFTER
            fact["score"] = fact.pop("reinforcement") * \
                0.5 ** (max(0, now - (fact.pop("reinforced_at") or now)) / REINFORCE_HALF_LIFE)
        return facts

    def touch(self, fact_ids):
        fact_ids = list(fact_ids)
        with self.lock:
            self.db.execute(f"UPDATE facts SET last_used_at = ? WHERE state = 'active'"
                            f" AND fact_id IN ({', '.join('?' * len(fact_ids))})", (self.clock(), *fact_ids))
            self.db.commit()

    def text(self, fact_id):
        with self.lock:
            row = self.db.execute("SELECT text FROM facts WHERE fact_id = ? AND state = 'active'",
                                  (fact_id,)).fetchone()
        return None if row is None else row[0]

    def record_uses(self, uses, line_id, mode):
        """uses: (fact_id, version) pairs; mode: "injected" or "mentioned"."""
        at = self.clock()
        with self.lock:
            self.db.executemany("INSERT INTO fact_uses (fact_id, version, line_id, used_at, mode)"
                                " SELECT ?,?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM fact_uses"
                                " WHERE fact_id=? AND version=? AND line_id=? AND mode=?)",
                                [(fact_id, version, line_id, at, mode, fact_id, version, line_id, mode)
                                 for fact_id, version in uses])
            self.db.commit()

    def lines(self, fact_id):
        with self.lock:
            rows = self.db.execute("SELECT line_id FROM fact_uses WHERE fact_id = ? AND mode = 'mentioned'"
                                   " ORDER BY rowid", (fact_id,)).fetchall()
        return list(dict.fromkeys(line_id for line_id, in rows))

    def uses(self):
        midnight = localtime.midnight(self.clock())
        with self.lock:
            totals = self.db.execute(
                "SELECT fact_id, COUNT(DISTINCT CASE WHEN used_at >= ? THEN line_id END), COUNT(DISTINCT line_id),"
                " MAX(CASE WHEN mode = 'injected' THEN used_at END), MAX(CASE WHEN mode = 'mentioned' THEN used_at END)"
                " FROM fact_uses GROUP BY fact_id", (midnight,)).fetchall()
            recent = self.db.execute(
                "SELECT fact_id, line_id, used_at, mode FROM (SELECT fact_id, line_id, used_at, mode,"
                " ROW_NUMBER() OVER (PARTITION BY fact_id ORDER BY used_at DESC, rowid DESC) AS n FROM fact_uses)"
                " WHERE n <= ? ORDER BY fact_id, n", (RECENT_USES,)).fetchall()
        found = {fact_id: {"uses_today": today, "use_count": count, "last_injected_at": injected,
                           "last_mentioned_at": mentioned, "recent_uses": []}
                 for fact_id, today, count, injected, mentioned in totals}
        for fact_id, line_id, at, mode in recent:
            found[fact_id]["recent_uses"].append({"line_id": line_id, "at": at, "mode": mode})
        return found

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

    def _cleared(self, where, args):
        return {fact_id for fact_id, in self.db.execute(f"SELECT fact_id FROM facts{where}", args)}

    def _said(self, where, args):
        return {line_id for line_id, in self.db.execute("SELECT DISTINCT line_id FROM fact_uses"
                f" WHERE mode = 'mentioned' AND fact_id IN (SELECT fact_id FROM facts{where})", args)}

    def references(self, scope="facts", owner=None):
        """The fact_ids clear(scope, owner) deletes and the line_ids that mentioned them."""
        where, args = _clears(scope, owner)
        with self.lock:
            return self._cleared(where, args), self._said(where, args)

    def clear(self, scope="facts", owner=None, *, recorded=None):
        """recorded: references() as the caller persisted it; None, deleting nothing, when it no longer covers all."""
        where, args = _clears(scope, owner)
        with self.lock, self.db:
            deleted = self.db.execute(f"SELECT COUNT(DISTINCT fact_id) FROM facts{where}"
                                      " AND state IN ('active', 'candidate')", args).fetchone()[0]
            cleared = self._cleared(where, args)
            if not cleared and owner is not None and owner.startswith(CHARACTER_OWNER_PREFIX):
                return 0
            if recorded is not None and not (cleared <= recorded[0] and self._said(where, args) <= recorded[1]):
                return None
            self._tombstone(cleared, cleared)
            self._redact_agent_journal()
            self.db.execute(f"DELETE FROM fact_uses WHERE fact_id IN (SELECT fact_id FROM facts{where})", args)
            self.db.execute(f"DELETE FROM facts{where}", args)
            self.db.execute("DELETE FROM fact_marks WHERE fact_id NOT IN (SELECT fact_id FROM facts)")
            self.revision += 1
        return deleted

    def versions(self, fact_id):
        """Oldest first; KeyError when the fact is not live or the lists hide its current version."""
        with self.lock:
            if not self._live(fact_id):
                raise KeyError(fact_id)
            rows = self.db.execute("SELECT version, text, source, changed_by, recorded_at, evidence, state FROM facts"
                                   " WHERE fact_id = ? AND text IS NOT NULL ORDER BY version", (fact_id,)).fetchall()
            hidden = self._judge([(row[2], row[5]) for row in rows])
            rows = [row for row in rows if not hidden(row[2], row[5])]
            if not any(row[6] in ("active", "candidate") for row in rows):
                raise KeyError(fact_id)
        return [dict(zip(("version", "text", "source", "by", "at"), row[:5])) for row in rows]

    def set_mark(self, fact_id, mark, on):
        """"locked": consolidation and her memory tool leave the fact alone; "quiet": no turn carries it unasked."""
        with self.lock:
            if not self._live(fact_id):
                raise KeyError(fact_id)
            self.db.execute("INSERT OR IGNORE INTO fact_marks (fact_id) VALUES (?)", (fact_id,))
            self.db.execute(f"UPDATE fact_marks SET {mark} = ? WHERE fact_id = ?", (int(on), fact_id))
            self.db.commit()

    def _live(self, fact_id):
        return self.db.execute("SELECT 1 FROM facts WHERE fact_id = ? AND state IN ('active', 'candidate')",
                               (fact_id,)).fetchone() is not None

    def _locked(self, fact_id):
        row = self.db.execute("SELECT locked FROM fact_marks WHERE fact_id = ?", (fact_id,)).fetchone()
        return row is not None and row[0] == 1

    def _paused(self):
        row = self.db.execute("SELECT value FROM memory_settings WHERE key = 'paused'").fetchone()
        return row is not None and row[0] == "1"

    def _insert(self, fact_id, version, kind, text, source, evidence, occurred_at, reinforcement=0, reinforced_at=None,
                state="active", owner=None, *, by):
        """by: "user", "character", "pipeline" or "integration"."""
        row_id = self.db.execute("INSERT INTO facts (fact_id, version, kind, text, source, evidence, occurred_at, recorded_at,"
                        " state, reinforcement, reinforced_at, owner, changed_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                        (fact_id, version, kind, text, source, evidence, occurred_at, self.clock(), state,
                         reinforcement, reinforced_at, owner, by)).lastrowid
        if text and state in ("active", "candidate"):
            self.db.execute("INSERT INTO facts_fts (rowid, body) VALUES (?, ?)", (row_id, " ".join(terms(text))))

    def correct(self, fact_id, text, *, expected_version=None):
        """text None confirms the words as they are."""
        with self.lock:
            row = self.db.execute("SELECT version, kind, text, source, evidence, occurred_at, reinforcement,"
                                  " reinforced_at, owner FROM facts WHERE fact_id = ? AND state IN ('active','candidate')",
                                  (fact_id,)).fetchone()
            if row is None:
                raise KeyError(fact_id)
            version, kind, old_text, source, evidence, occurred_at, reinforcement, reinforced_at, owner = row
            if expected_version is not None and version != expected_version:
                raise VersionConflict(version)
            if source in OBSERVED or text is None:
                source = "confirmed_by_user"
            if text is None:
                text = old_text
            else:
                self._forget_words(fact_id)
                self._redact_agent_journal()
                # The user's own words do not rest on an episode, and are a new claim no signal supports yet.
                evidence = json.dumps([ref for ref in json.loads(evidence) if not ref.startswith("episode:")])
                reinforcement, reinforced_at = 0, None
            self._supersede(fact_id)
            self._insert(fact_id, version + 1, kind, text, source, evidence, occurred_at, reinforcement, reinforced_at,
                         owner=owner, by="user")
            self.db.commit()
            self.revision += 1
        return version + 1
