"""User fact memory:small, editable, versioned facts in the shared store, split by trust for injection."""
import hashlib
import heapq
import json
import re
import threading
import time
import unicodedata
import uuid

from infra import localtime
from personal.episodes import SELECT_DAY, judges, _hidden as episode_hidden
from personal.history import match_query, terms

SOURCES = ("asserted_by_user", "observed_context", "inferred_hypothesis", "confirmed_by_user")
TRUSTED = ("asserted_by_user", "confirmed_by_user")
KINDS = ("fact", "preference", "experience", "agreement", "name", "birthday")
OBSERVED = ("observed_context", "inferred_hypothesis")
CONSOLIDATED = "state IN ('active', 'candidate') AND source IN ('observed_context', 'inferred_hypothesis')"
COLUMNS = ("fact_id", "version", "kind", "text", "source", "evidence", "occurred_at", "recorded_at", "last_used_at",
           "reinforcement", "reinforced_at", "owner")
STALE_AFTER = 30 * 86400  # seconds since last use (or recording) after which a fact is stale
# N.E.K.O. memory/evidence.py (Apache-2.0) EVIDENCE_REIN_HALF_LIFE_DAYS = 30; there is no disputation signal here.
REINFORCE_HALF_LIFE = 30 * 86400
RELEVANT = 0.15  # least score a fact needs: one bigram shared with a fact of up to six bigrams
MENTION_RUN, MENTION_OVERLAP = 4, 0.3  # contiguous CJK characters, or token/bigram overlap, for a reply to mention a fact
RECENT_USES = 5
CLEARS = {"facts": " WHERE kind NOT IN ('name', 'birthday')", "all": ""}  # scope -> the facts clear(scope) deletes
_CJK_RUN = re.compile(r"[\u3040-\u309f\u30a0-\u30ff\u30fc\u3400-\u9fff\uf900-\ufaff]+")
_CJK_OR_WORD = re.compile(r"[\u3040-\u309f\u30a0-\u30ff\u30fc\u3400-\u9fff\uf900-\ufaff]+|[^\W\u3040-\u309f\u30a0-\u30ff\u30fc\u3400-\u9fff\uf900-\ufaff]+")
_LATIN_STOP = frozenset({
    "a", "am", "an", "and", "are", "as", "at", "be", "been", "being", "by", "can", "could",
    "did", "do", "does", "for", "from", "had", "has", "have", "he", "her", "his",
    "i", "in", "is", "it", "its", "may", "me", "might", "my", "not", "of", "on", "or", "our",
    "she", "should", "that", "the", "their", "they", "this", "to", "us", "was", "we", "were",
    "will", "with", "would", "you", "your",
})
# Pronouns, particles, auxiliaries and measure words (Chinese, then Japanese kana): a CJK bigram holding one names nothing.
_CJK_FUNCTION_CHARS = frozenset(
    "我你您她它们咱的得了着在是也就还要会能想去来到很太不没有和跟与及把被给对从这那哪每一个些"
    "吗呢吧啊么嘛呀哦哈啦才又再更最只而但或如若于之其此以所为让"
    "のはがをにでともへやかねよなてただすまし")
# Everyday time words and all-purpose words: a CJK bigram that unrelated lines share all the time.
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
    """The other facts a correction or deletion retires are no longer the ones its preview showed."""
    def __init__(self, fact_ids):
        super().__init__("cascade_changed")
        self.fact_ids = fact_ids


def bigrams(text):
    """Character bigrams of CJK runs and whole lowercased word tokens for Latin/other scripts."""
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
    """The memory_tombstones key of text: a deletion or rejection suppresses the same normalized words."""
    return hashlib.sha256(normalized_text(text).encode()).hexdigest()


def overlap(a, b):
    """Shared bigrams over the bigrams of the shorter text: a short query or fact can match in full."""
    return _overlap(bigrams(a), bigrams(b))


def _overlap(x, y):
    return len(x & y) / min(len(x), len(y)) if x and y else 0.0


def mentions(reply, text):
    """Whether a reply says a fact again: MENTION_RUN contiguous CJK chars, or MENTION_OVERLAP of its tokens/bigrams."""
    if any(run[i:i + MENTION_RUN] in reply for run in _CJK_RUN.findall(text) for i in range(len(run) - MENTION_RUN + 1)):
        return True
    reply_tokens, text_tokens = bigrams(reply), bigrams(text)
    content_text = text_tokens - _LATIN_STOP
    if content_text:
        return _overlap(reply_tokens - _LATIN_STOP, content_text) >= MENTION_OVERLAP
    return _overlap(reply_tokens, text_tokens) >= MENTION_OVERLAP


def _episode(item):
    """Whether an evidence item names an episode: "episode:<id>@<YYYY-MM-DD>"."""
    return isinstance(item, str) and item.startswith("episode:")


CHARACTER_OWNER_PREFIX = "character:"


def _fact_owner(owner):
    return None if owner == "shared" else owner.removeprefix(CHARACTER_OWNER_PREFIX)


def _clears(scope, owner):
    """The WHERE clause and its arguments that pick the facts clear(scope, owner) deletes."""
    if owner is None:
        return CLEARS[scope], ()
    return f"{CLEARS[scope] or ' WHERE 1'} AND owner IS ?", (_fact_owner(owner),)


def evidence_score(reinforcement, reinforced_at, now):
    """N.E.K.O. effective_reinforcement: the summed signals halve every REINFORCE_HALF_LIFE after the last one.
    It is shown, never used to confirm a fact."""
    if not reinforcement or reinforced_at is None or now <= reinforced_at:
        return float(reinforcement)
    return reinforcement * 0.5 ** ((now - reinforced_at) / REINFORCE_HALF_LIFE)


class Memory:
    def __init__(self, db, lock=None, clock=time.time):
        self.db, self.clock = db, clock
        self.lock = threading.Lock() if lock is None else lock
        # The Blacklist the reads leave out an observed fact by when it hides an episode the fact cites; None, no lists.
        self.blacklist = None
        self.revision = 0  # bumped on every write; callers compare it before committing a reply
        self.content_epoch = 0  # revokes in-flight diagnostic content on pause/correction/deletion
        with self.lock:
            missing = self.db.execute("SELECT id, text FROM facts WHERE state IN ('active', 'candidate')"
                                      " AND text IS NOT NULL AND id NOT IN (SELECT rowid FROM facts_fts)").fetchall()
            if missing:
                self.db.executemany("INSERT INTO facts_fts (rowid, body) VALUES (?, ?)",
                                    [(row_id, " ".join(terms(text))) for row_id, text in missing])
                self.db.commit()

    def _redact_agent_journal(self):
        """Under lock: conservative erasure of diagnostic copies, including other runs' context."""
        self.content_epoch += 1
        self.db.execute("UPDATE memory_agent_runs SET detail=NULL,redacted_reason='memory_changed'")

    def _forget_words(self, fact_id):
        """Under lock: suppress every kept text of fact_id and the turns it came from."""
        for text,evidence in self.db.execute('SELECT text,evidence FROM facts WHERE fact_id=? AND text IS NOT NULL',(fact_id,)).fetchall():
            self.db.execute('INSERT OR REPLACE INTO memory_tombstones VALUES(?,?)', (_digest(text), self.clock()))
            sources = {'history:'+str(turn or ident) for ident,turn in self.db.execute(
                'SELECT id,turn_id FROM history_turns WHERE instr(user_text,?)>0 OR instr(reply,?)>0'
                ' OR instr(COALESCE(raw_reply,\'\'),?)>0',(text,text,text))}
            cited = json.loads(evidence)
            sources.update('history:'+ref[len('role_run:'):] for ref in cited if ref.startswith('role_run:'))
            self.db.executemany('INSERT OR REPLACE INTO agent_memory_processed VALUES(?,?)',[(v,'forgotten') for v in sources])

    def _retire_fact(self, fact_id):
        """Under lock: suppress the replaced words of fact_id and drop its sightings/FTS without touching episodes or siblings."""
        self._forget_words(fact_id)
        self.db.execute('DELETE FROM fact_sightings WHERE fact_id=?', (fact_id,))
        self.db.execute("DELETE FROM facts_fts WHERE rowid IN (SELECT id FROM facts WHERE fact_id=?)", (fact_id,))

    def _supersede(self, fact_id, states=('active',)):
        """Under lock: mark fact_id's rows in states corrected for its next version, with their FTS rows and its sightings gone."""
        marks = ','.join('?' * len(states))
        self.db.execute(f"DELETE FROM facts_fts WHERE rowid IN (SELECT id FROM facts WHERE fact_id=? AND state IN ({marks}))", (fact_id, *states))
        self.db.execute(f"UPDATE facts SET state='corrected' WHERE fact_id=? AND state IN ({marks})", (fact_id, *states))
        self.db.execute('DELETE FROM fact_sightings WHERE fact_id=?', (fact_id,))

    def _tombstone(self, fact_ids, within=None):
        """Suppress existing sources as well as the deleted words (normalized_text), and drop every affected fact's
        search rows; the caller retires fact_ids itself.

        Automatic extraction must not replay the source into a fresh diagnostic
        log after the user erased a memory. All writes stay in the caller's transaction.
        within, from clear(): the fact_ids being cleared; an episode a fact outside them cites stays, with that fact.
        """
        by_episode = self._by_episode()
        gone = () if within is None else {key.split(':', 1)[1] for key, ids in by_episode.items() if not ids <= within}
        affected, removed_episodes = self._walk(fact_ids, by_episode, gone)
        for ident in affected: self._forget_words(ident)
        sources = set()
        for ident in removed_episodes:
            row = self.db.execute('SELECT threads FROM episodes WHERE id=? AND version=3', (ident,)).fetchone()
            sources.update(v for t in json.loads(row[0]) for v in t.get('evidence', []) if isinstance(v, str))
        self.db.executemany('INSERT OR REPLACE INTO agent_memory_processed VALUES(?,?)', [(v, 'forgotten') for v in sources])
        # A v3 summary is shared by a batch. Retiring it must retire every dependent
        # fact, including confirmed versions, rather than leave claims without evidence.
        # The requested facts are handled by the caller (which may replace one with a correction).
        self.db.executemany('DELETE FROM fact_sightings WHERE fact_id=?', [(ident,) for ident in affected])
        self.db.executemany("DELETE FROM facts_fts WHERE rowid IN (SELECT id FROM facts WHERE fact_id=?)",
                            [(ident,) for ident in affected])
        self.db.executemany("UPDATE facts SET text=NULL,state='deleted' WHERE fact_id=?",
                            [(ident,) for ident in affected - set(fact_ids)])
        for table,key in (('episodes_fts','rowid'),('episodes','id')):
            self.db.executemany(f'DELETE FROM {table} WHERE {key}=?',[(v,) for v in removed_episodes])
        return affected

    def tombstoned(self, fact_id):
        """The other fact_ids deleting fact_id retires (the walk of _tombstone), sorted; KeyError unless
        fact_id is active or a candidate. Writes nothing."""
        with self.lock:
            if not self._live(fact_id):
                raise KeyError(fact_id)
            return self._cascade(fact_id)

    def _cascade(self, fact_id):
        """Under lock: tombstoned(fact_id) without the liveness check."""
        return sorted(self._walk([fact_id], self._by_episode())[0] - {fact_id})

    def _by_episode(self):
        """Under lock: "episode:<id>" -> the active and candidate fact_ids citing that episode."""
        by_episode = {}
        for ident, evidence in self.db.execute("SELECT fact_id,evidence FROM facts WHERE state IN ('active','candidate')"):
            for ref in json.loads(evidence):
                if _episode(ref): by_episode.setdefault(ref.split('@', 1)[0], set()).add(ident)
        return by_episode

    def _walk(self, fact_ids, by_episode, gone=()):
        """Under lock: (fact_ids, episode ids) retiring fact_ids retires: fact_ids, each v3 episode they cite outside
        gone, and every fact citing such an episode (by_episode, of _by_episode), transitively. Writes nothing."""
        pending, affected, episodes = list(fact_ids), set(), set()
        while pending:
            current = pending.pop()
            if current in affected: continue
            affected.add(current)
            for (evidence,) in self.db.execute('SELECT evidence FROM facts WHERE fact_id=? AND text IS NOT NULL',
                                               (current,)).fetchall():
                for ref in json.loads(evidence):
                    if not _episode(ref): continue
                    ident = ref.split(':', 1)[1].split('@', 1)[0]
                    if ident not in gone and self.db.execute('SELECT 1 FROM episodes WHERE id=? AND version=3',
                                                             (ident,)).fetchone():
                        episodes.add(ident)
                        pending.extend(by_episode.get('episode:' + ident, set()) - affected)
        return affected, episodes

    def revoked_with(self, fact_ids):
        """Content-free closure of retired facts sharing the requested facts' evidence.

        Keep these links after erasure so the delivery layer can retract dependent
        speech/history too. A replacement active version is never reported as deleted.
        """
        with self.lock:
            refs, live, citing = {}, set(), {}  # citing: episode ref -> the fact_ids citing it
            for ident, state, evidence in self.db.execute('SELECT fact_id,state,evidence FROM facts'):
                cited = {ref.split('@', 1)[0] for ref in json.loads(evidence) if _episode(ref)}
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

    def add(self, text, source, kind="fact", evidence=(), occurred_at=None, manual=False, state="active", expected_absent=False,
            by="user", owner=None):
        if not text or not text.strip():
            raise ValueError("blank text")
        if source not in SOURCES:
            raise ValueError(f"unknown source {source!r}")
        if kind not in KINDS:
            raise ValueError(f"unknown kind {kind!r}")
        if kind in ("name", "birthday") and source != "confirmed_by_user":
            raise ValueError(f"{kind} must be confirmed_by_user")
        if kind == "preference" and source == "observed_context" and state != "candidate":
            raise ValueError("an observed opinion is not a user preference")
        if state not in ("active", "candidate"):
            raise ValueError(f"unknown state {state!r}")
        if state == "candidate" and source not in OBSERVED:
            raise ValueError("only an observed or inferred fact can be a candidate")
        fact_id = str(uuid.uuid4())
        with self.lock:
            if self._paused() and not manual:
                return None
            if expected_absent:
                old = self.db.execute("SELECT version FROM facts WHERE kind=? AND state IN ('active','candidate')", (kind,)).fetchone()
                if old: raise VersionConflict(old[0])
            self._insert(fact_id, 1, kind, text, source, json.dumps(list(evidence)), occurred_at, state=state, owner=owner,
                         by=by)
            self.db.commit()
            self.revision += 1
        return fact_id

    def reinforce(self, text, kind="fact", source="asserted_by_user", manual=False, owner=None):
        """The user said an active fact again: +1 to its score; returns its fact_id, or None (no such fact, or paused).
        owner, a character id, also matches that character's own facts. The fact keeps its owner.
        Not a write the revision counts: the score is not in the facts a reply is made from."""
        with self.lock:
            if self._paused() and not manual:
                return None
            row = self.db.execute("SELECT id, fact_id FROM facts WHERE state = 'active' AND kind = ? AND text = ?"
                                  " AND source = ? AND (owner IS NULL OR owner = ?) ORDER BY id DESC",
                                  (kind, text, source, owner)).fetchone()
            if row is None:
                return None
            self.db.execute("UPDATE facts SET reinforcement = reinforcement + 1, reinforced_at = ? WHERE id = ?",
                            (self.clock(), row[0]))
            self.db.commit()
        return row[1]

    def correct(self, fact_id, text, *, expected_version=None):
        return self._revise(fact_id, text, expected_version=expected_version)

    def confirm(self, fact_id, *, expected_version=None):
        return self._revise(fact_id, None, expected_version=expected_version)

    def reject(self, fact_id, *, expected_version):
        """Reject only a candidate, retaining a content-free suppression key."""
        with self.lock:
            row = self.db.execute("SELECT version,text FROM facts WHERE fact_id=? AND state='candidate'", (fact_id,)).fetchone()
            if row is None: raise KeyError(fact_id)
            if row[0] != expected_version: raise VersionConflict(row[0])
            self.db.execute('INSERT OR REPLACE INTO memory_tombstones VALUES(?,?)', (_digest(row[1]), self.clock()))
            self.db.execute("DELETE FROM facts_fts WHERE rowid IN (SELECT id FROM facts WHERE fact_id=?)", (fact_id,))
            self.db.execute("UPDATE facts SET state='rejected',text=NULL WHERE fact_id=?", (fact_id,))
            self.db.execute('DELETE FROM fact_sightings WHERE fact_id=?', (fact_id,))
            self._redact_agent_journal()
            self.db.commit()
            self.revision += 1

    def _suppressed(self, text):
        """Under lock: whether a deletion or rejection of the same normalized text suppresses text."""
        return self.db.execute('SELECT 1 FROM memory_tombstones WHERE digest=?', (_digest(text),)).fetchone() is not None

    def _sight(self, fact_id, sources, confidence):
        """Under the extraction transaction: independent evidence, never user-confirmation provenance."""
        self.db.executemany('INSERT OR IGNORE INTO fact_sightings VALUES(?,?,?,?)',
                            [(fact_id, s['source_id'], time.strftime('%Y-%m-%d', time.localtime(s['at'])), confidence)
                             for s in sources])
        days = self.db.execute('SELECT COUNT(DISTINCT day) FROM fact_sightings WHERE fact_id=? AND confidence>=0.8',
                               (fact_id,)).fetchone()[0]
        if days >= 3:
            self.db.execute("UPDATE facts SET state='active' WHERE fact_id=? AND state='candidate'", (fact_id,))

    def delete(self, fact_id, *, expected_version=None, cascade=None):
        """cascade: the other fact_ids its preview (tombstoned) showed; CascadeChanged when they differ now."""
        with self.lock:
            row = self.db.execute("SELECT version FROM facts WHERE fact_id=? AND state IN ('active','candidate')", (fact_id,)).fetchone()
            if row is None: raise KeyError(fact_id)
            if expected_version is not None and row[0] != expected_version: raise VersionConflict(row[0])
            if cascade is not None and sorted(set(cascade)) != (current := self._cascade(fact_id)):
                raise CascadeChanged(current)
            self._tombstone([fact_id])
            self.db.execute("UPDATE facts SET state = 'deleted', text = NULL WHERE fact_id = ?", (fact_id,))
            self._redact_agent_journal()
            self.db.commit()
            self.revision += 1

    def delete_since(self, cutoff, sources):
        """Deletes the facts whose active or candidate version came from `sources` and was recorded at or after
        cutoff; returns their fact_ids."""
        with self.lock:
            fact_ids = [row[0] for row in self.db.execute(
                f"SELECT fact_id FROM facts WHERE state IN ('active', 'candidate') AND recorded_at >= ?"
                f" AND source IN ({', '.join('?' * len(sources))})", (cutoff, *sources))]
            return self._retire_all(fact_ids)

    def _retire_all(self, fact_ids):
        """Under lock: deletes fact_ids and what retiring them retires (_tombstone), and commits; returns fact_ids,
        then the others sorted. A statement that fails takes back the ones before it."""
        if fact_ids:
            try:
                affected = set(fact_ids)
                affected.update(self._tombstone(fact_ids))
                fact_ids += sorted(affected - set(fact_ids))
                self._redact_agent_journal()
                self.db.executemany("UPDATE facts SET state = 'deleted', text = NULL WHERE fact_id = ?",
                                    [(fact_id,) for fact_id in fact_ids])
                self.db.commit()
            except BaseException:
                self.db.rollback()
                raise
            self.revision += 1
        return fact_ids

    def delete_derived(self, episode_ids=None, revoked=()):
        """Deletes the active and candidate observed facts with evidence from any of episode_ids (None: from any
        episode) or extracted from a kind of observation in revoked, every version as delete() does; returns their
        fact_ids."""
        with self.lock:
            return self._retire_all(self._derived(episode_ids, revoked))

    def _derived(self, episode_ids, revoked=()):
        """Under the lock: the active and candidate observed facts with evidence from any of episode_ids (None: any), or
        whose evidence has "requires:<kind>" for a kind in revoked (the extraction marks what its sources needed)."""
        prefixes = None if episode_ids is None else tuple(f"episode:{row_id}@" for row_id in episode_ids)
        marks = tuple(f"requires:{kind}" for kind in revoked)
        rows = self.db.execute(f"SELECT fact_id, evidence FROM facts WHERE {CONSOLIDATED}").fetchall()
        return [fact_id for fact_id, evidence in rows
                if any(_episode(item) and (prefixes is None or item.startswith(prefixes)) or item in marks for item in json.loads(evidence))]

    def derived_preview(self, episode_ids, gone=(), revoked=()):
        """(fact_ids, episode ids) that delete_derived(episode_ids, revoked) would retire once the episodes in gone are
        deleted, following v3 episodes as _tombstone does; deletes nothing."""
        with self.lock:
            return self._walk(self._derived(episode_ids, revoked), self._by_episode(), {str(ident) for ident in gone})

    def _judge(self, facts):
        """Under the lock: hidden(source, evidence) for the (source, evidence) pairs of facts, whether the lists hide one
        now: an observed one citing an episode they hide or whose fields cannot be read (one that is gone hides
        nothing); never without lists. One query reads every episode they cite."""
        if self.blacklist is None:
            return lambda source, evidence: False

        refs = {}

        def cited(evidence):
            if evidence not in refs:
                refs[evidence] = [ref.split(':', 1)[1].split('@', 1)[0] for ref in json.loads(evidence) if _episode(ref)]
            return refs[evidence]
        wanted = sorted({ident for source, evidence in facts if source in OBSERVED for ident in cited(evidence)})
        try:
            hides, hides_text = judges(self.blacklist)
        except OSError:  # the lists file is gone or its folder cannot be read: as lists that hide every source
            hides, hides_text = (lambda window: True), (lambda text: True)
        # Joined on the cited text as `e.id = ?` compares it, so "07" names episode 7 here too.
        hidden = {row[0] for row in self.db.execute(f"SELECT j.value, d.* FROM json_each(?) j JOIN ({SELECT_DAY}) d"
                                                    " ON d.id = j.value", (json.dumps(wanted),))
                  if episode_hidden(hides, row[1:], hides_text) is not False}
        return lambda source, evidence: source in OBSERVED and any(ident in hidden for ident in cited(evidence))

    def active(self, sources=None, *, owner=None):
        return self._records('active', sources, owner=owner)

    def title(self):
        """How every character calls the user: the text of the latest active shared trusted name fact not marked quiet,
        else None."""
        with self.lock:
            row = self.db.execute(f"SELECT text FROM facts f LEFT JOIN fact_marks m ON m.fact_id = f.fact_id"
                                  f" WHERE kind = 'name' AND state = 'active' AND owner IS NULL AND COALESCE(m.quiet, 0) = 0"
                                  f" AND source IN ({', '.join('?' * len(TRUSTED))}) ORDER BY recorded_at DESC, f.id DESC",
                                  TRUSTED).fetchone()
        return None if row is None else row[0]

    def visible(self, character_id):
        return self._records('active', where=" AND (owner IS NULL OR owner=?)", args=(character_id,))

    def candidates(self, *, owner=None):
        return [{**row,'state':'candidate'} for row in self._records('candidate', owner=owner)]

    def search(self, query, *, character_id=None, states=("active",), k=200):
        """FTS5 BM25 search over indexed facts matching `states`; returns [(fact_id, score), ...] best-first."""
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
        # SQLite bm25() returns negative scores where lower is better; normalize to strictly positive higher-is-better.
        return [(fact_id, max(1e-6, -float(score))) for fact_id, score in rows]

    def similar(self, text, kind, k=5, *, character_id=None):
        with self.lock:
            rows = self.db.execute("SELECT fact_id,text,source,evidence FROM facts WHERE kind=? AND state IN ('active','candidate')"
                                   " AND (owner IS NULL OR owner=?) ORDER BY recorded_at DESC,id DESC", (kind, character_id)).fetchall()
            hidden = self._judge([(source, evidence) for _, _, source, evidence in rows])
            rows = [(fact_id, value) for fact_id, value, source, evidence in rows if not hidden(source, evidence)]
        query_grams = bigrams(text)
        matches = heapq.nlargest(k, rows, key=lambda row: _overlap(query_grams, bigrams(row[1])))
        return [{"fact_id": fact_id, "text": value} for fact_id, value in matches]

    def _records(self, state, sources=None, *, owner=None, where="", args=()):
        if sources is not None:
            where += f" AND source IN ({', '.join('?' * len(sources))})"
            args += tuple(sources)
        if owner is not None:
            where += " AND owner IS ?"
            args += (_fact_owner(owner),)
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
            fact["score"] = evidence_score(fact.pop("reinforcement"), fact.pop("reinforced_at"), now)
        return facts

    def touch(self, fact_ids):
        """Mark the active versions as used now; not a write the revision counts."""
        fact_ids = list(fact_ids)
        with self.lock:
            self.db.execute(f"UPDATE facts SET last_used_at = ? WHERE state = 'active'"
                            f" AND fact_id IN ({', '.join('?' * len(fact_ids))})", (self.clock(), *fact_ids))
            self.db.commit()

    def text(self, fact_id):
        """The active version's text; None once the fact is deleted."""
        with self.lock:
            row = self.db.execute("SELECT text FROM facts WHERE fact_id = ? AND state = 'active'",
                                  (fact_id,)).fetchone()
        return None if row is None else row[0]

    def record_uses(self, uses, line_id, mode):
        """uses: (fact_id, version) pairs line_id carried ("injected") or said again ("mentioned")."""
        at = self.clock()
        with self.lock:
            self.db.executemany("INSERT INTO fact_uses (fact_id, version, line_id, used_at, mode)"
                                " SELECT ?,?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM fact_uses"
                                " WHERE fact_id=? AND version=? AND line_id=? AND mode=?)",
                                [(fact_id, version, line_id, at, mode, fact_id, version, line_id, mode)
                                 for fact_id, version in uses])
            self.db.commit()

    def lines(self, fact_id):
        """The line_ids whose reply said the fact again, oldest first."""
        with self.lock:
            rows = self.db.execute("SELECT line_id FROM fact_uses WHERE fact_id = ? AND mode = 'mentioned'"
                                   " ORDER BY rowid", (fact_id,)).fetchall()
        return list(dict.fromkeys(line_id for line_id, in rows))

    def uses(self, now=None):
        """fact_id -> uses_today (lines since local midnight), use_count (lines ever), last_injected_at,
        last_mentioned_at and its RECENT_USES latest {line_id, at, mode}, for every fact with a use."""
        now = self.clock() if now is None else now
        midnight = localtime.midnight(now)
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
        """A value saved in memory_settings by set_setting, or None."""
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

    def cleared(self, scope="facts", owner=None):
        """The fact_ids clear(scope, owner) would delete."""
        with self.lock:
            return self._cleared(*_clears(scope, owner))

    def _cleared(self, where, args):
        """Under lock: the fact_ids the _clears clause where picks."""
        return [fact_id for fact_id, in self.db.execute(f"SELECT DISTINCT fact_id FROM facts{where}", args)]

    def _said(self, where, args):
        return {line_id for line_id, in self.db.execute("SELECT DISTINCT line_id FROM fact_uses"
                f" WHERE mode = 'mentioned' AND fact_id IN (SELECT fact_id FROM facts{where})", args)}

    def references(self, scope="facts", owner=None):
        """The fact_ids clear(scope, owner) would delete and the IDs of the lines that mentioned them."""
        where, args = _clears(scope, owner)
        with self.lock:
            return set(self._cleared(where, args)), self._said(where, args)

    def clear(self, scope="facts", owner=None, *, recorded=None):
        """scope "facts" keeps the user's name and birthday; "all" deletes every row. owner, as in active(): only
        that character's facts. "shared" selects the shared ones, "character:<id>" selects a literal private owner.
        recorded: the (fact_ids, line_ids) of references() its caller has persisted; when what clear would delete is not
        all among them, it deletes nothing and returns None. Returns how many active or candidate facts it deleted."""
        where, args = _clears(scope, owner)
        with self.lock, self.db:
            deleted = self.db.execute(f"SELECT COUNT(DISTINCT fact_id) FROM facts{where or ' WHERE 1'}"
                                      " AND state IN ('active', 'candidate')", args).fetchone()[0]
            cleared = set(self._cleared(where, args))
            if not cleared and owner is not None and owner.startswith(CHARACTER_OWNER_PREFIX):
                return 0
            if recorded is not None and not (cleared <= recorded[0] and self._said(where, args) <= recorded[1]):
                return None
            self._tombstone(list(cleared), cleared)
            self._redact_agent_journal()
            self.db.execute("DELETE FROM fact_uses" + (f" WHERE fact_id IN (SELECT fact_id FROM facts{where})" if where else ""),
                            args)
            if where:
                self.db.execute(f"DELETE FROM facts_fts WHERE rowid IN (SELECT id FROM facts{where})", args)
            else:
                self.db.execute("DELETE FROM facts_fts")
            self.db.execute(f"DELETE FROM facts{where}", args)
            self.db.execute("DELETE FROM fact_marks WHERE fact_id NOT IN (SELECT fact_id FROM facts)")
            self.db.commit()
            self.revision += 1
        return deleted

    def versions(self, fact_id):
        """Every kept version of an active or candidate fact the lists do not hide, oldest first, the current one last;
        KeyError otherwise, or when they hide the current one. by is None for a version written before agentd recorded
        who wrote it."""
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
        """mark "locked": consolidation and her memory tool leave the fact alone; "quiet": it stays searchable but no
        turn carries it unasked. KeyError when the fact is not active or a candidate."""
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
        """Under lock."""
        row = self.db.execute("SELECT locked FROM fact_marks WHERE fact_id = ?", (fact_id,)).fetchone()
        return row is not None and row[0] == 1

    def _paused(self):
        row = self.db.execute("SELECT value FROM memory_settings WHERE key = 'paused'").fetchone()
        return row is not None and row[0] == "1"

    def _insert(self, fact_id, version, kind, text, source, evidence, occurred_at, reinforcement=0, reinforced_at=None,
                state="active", owner=None, *, by):
        """by: who wrote this version: "user" (the memory page), "character" (her memory tool), "pipeline"
        (consolidation) or "integration" (a proposal from POST /integration/memory)."""
        row_id = self.db.execute("INSERT INTO facts (fact_id, version, kind, text, source, evidence, occurred_at, recorded_at,"
                        " state, reinforcement, reinforced_at, owner, changed_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                        (fact_id, version, kind, text, source, evidence, occurred_at, self.clock(), state,
                         reinforcement, reinforced_at, owner, by)).lastrowid
        if text and state in ("active", "candidate"):
            self.db.execute("INSERT INTO facts_fts (rowid, body) VALUES (?, ?)", (row_id, " ".join(terms(text))))

    def _revise(self, fact_id, text, *, expected_version=None):
        """Supersede the active version with one the user has touched; text None keeps the old text."""
        if text is not None and not text.strip():
            raise ValueError("blank text")
        with self.lock:
            row = self.db.execute("SELECT id, version, kind, text, source, evidence, occurred_at, reinforcement,"
                                  " reinforced_at, owner FROM facts WHERE fact_id = ? AND state IN ('active','candidate')",
                                  (fact_id,)).fetchone()
            if row is None:
                raise KeyError(fact_id)
            row_id, version, kind, old_text, source, evidence, occurred_at, reinforcement, reinforced_at, owner = row
            if expected_version is not None and version != expected_version:
                raise VersionConflict(version)
            if source in ("inferred_hypothesis", "observed_context") or text is None:
                source = "confirmed_by_user"
            if text is not None:
                self._retire_fact(fact_id)
                # The user's replacement claim cannot cite an episode summary.
                evidence = json.dumps([ref for ref in json.loads(evidence) if not _episode(ref)])
            self.db.execute("UPDATE facts SET state = 'corrected' WHERE id = ?", (row_id,))
            self.db.execute("DELETE FROM facts_fts WHERE rowid = ?", (row_id,))
            if text is not None: self._redact_agent_journal()
            # A corrected text is a new claim; confirming keeps the signals the same words already had.
            kept = (reinforcement, reinforced_at) if text is None else ()
            self._insert(fact_id, version + 1, kind, old_text if text is None else text, source, evidence,
                         occurred_at, *kept, owner=owner, by="user")
            self.db.commit()
            self.revision += 1
        return version + 1
