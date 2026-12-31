import datetime as dt
import json
import logging
import threading
import time
import uuid

from character_agent.services.jobs import typed_words
from personal.episodes import _body
from personal.memory import TRUSTED, WINDOWS, normalized_text
from personal.quotes import QUOTE, quoted
from infra.canonical_json import digest
from infra.localtime import day_span
from infra.schema import TEXT, array_of, closed, nullable
from infra.loop_failures import LoopFailures
from observation.timeline import SEGMENT_S
from personal.history import COLUMNS, SELECT

FAILURES = LoopFailures(logging.getLogger(__name__))
# The model was reached and could do nothing with this material: it ends after its tries.
MATERIAL = frozenset(("context_too_long", "output_truncated", "refusal", "request_rejected",
                      "invalid_semantic_json", "semantic_object_required"))

INSTRUCTIONS = '''Write down what happened in sources. The reader is the character days or weeks from now, who relies on it to carry on the user's work. Empty lines like "you are using some app" or "opened some page" are of no use to it.
projects keep the project's goal, constraints, decisions and their reasons, actual results, commits, test results, temporary paths, open issues and next steps. Write each project so whoever takes it over can continue directly, such as "the export endpoint now pages because a single request timed out; the paged version passes its tests, the front end is not wired yet", not "worked on the export". Leave fields without evidence empty.
A conversation that states preferences, habits, agreements or facts about the user is a matter too: put them in its summary and its project as the user said them.
Do not widen time ranges: one "Friday" cannot become "every Friday", and one agreement cannot become periodic, daily or a lasting habit; keep a period only when the source states it.
When sources contradict each other, recent outweighs old, and the user's own words beat the assistant's words and observations.
When the user asks in sources not to remember something or to forget it, do as they ask: keep nothing of it, what they said just before included when that is what they mean, and do not mention the request or that something was left out. Only a request about the character's memory is one: "no need to save the draft" or "don't save yet", said of their work, is not.
Do not record credentials such as passwords, tokens, keys, verification codes or ID numbers, nor other people's private matters. Do not guess personality, health or mood.
Return JSON: {"title":"concrete matter","summary":"informative complete summary",
"projects":[{"subject":"matter","goal":"goal","constraints":["constraint"],
"decisions":[{"decision":"decision","reason":"reason"}],"outcome":"result",
"unresolved":["open issue"],"next_steps":["next step"],"evidence":["source_id"]}],
"no_new_knowledge":false}.
Projects cite ids from sources. When brief activity has no lasting value, return no_new_knowledge=true, projects=[].
Otherwise title, summary and projects all need content, and each project gives at least one of goal, constraints, decisions, unresolved or next_steps, or it is dropped.'''


# A batch call waits for BATCH_MIN sources, a source BATCH_WAIT_S old, or QUIET_S after the last pending conversation line.
BATCH_MIN = 6
BATCH_CHARS = 40000
BATCH_WAIT_S = 3600
QUIET_S = 600

DAY_DUE_S = 4 * 3600  # the previous local day is read from 04:00
DAY_CHARS = 60000  # source text one daily pass reads, about 20k tokens
DAY_EPISODES = 2
DAY_CATCH_UP = 7  # days back a daily pass still reads a day the app was off for

DAY_INSTRUCTIONS = '''Read one whole day of the user's activity and conversation with the character, and write down what the character should remember about the user from now on. The reader is the character in later conversations: memories tell the character who the user is, what they are working on, what they like and dislike, how they want things done, and what they agreed on with the character.
sources are that day's ten-minute summaries (what the user did on screen, often with the user's own typed words), conversation turns, and what the user wrote at a task of the character's, whose title is in task; existing are the memories the character already has.
episodes are the one or two matters of the day worth telling months from now: a thing finished, decided, begun or gone wrong, not routine work. Take them from the summaries only and none when the day has nothing of the kind; title names the concrete matter, summary says in one to three sentences what it was about, what came of it and what stayed open, and sources lists the ids of the summaries it is drawn from.
Keep what a good assistant would note after a day beside the user, even when it was said or seen only once:
- who the user is and what they work on: role, projects and their purpose, tools and languages they use, people they mention;
- preferences, dislikes and taste, including design and wording judgments such as "the home screen must not be a pile of buttons";
- how they want things done, decisions they stated with their reasons, plans with dates;
- agreements with the character, and how they ask to be called.
Keep a memory only when it would still help in an unrelated conversation a month from now. Do not keep as a memory: task progress, counts of items done, commits and test results; an instruction or judgment that applies to one task, such as "push this build without asking", unless it shows a general taste, which you then write in general terms; a window title, a one-off command or temporary path; credentials, other people's private matters, or guesses about personality, health or mood.
When the user asks in sources not to remember something or to forget it, do as they ask: keep nothing of it, what they said just before included when that is what they mean, and do not mention the request or that something was left out. Only a request about the character's memory is one: "no need to save the draft" or "don't save yet", said of their work, is not.
Write each memory as one plain statement about the user, specific enough to use without the source, such as "prefers capsule-shaped buttons in the app's UI", not "worked on buttons".
When a memory means the same as one in existing, return its fact_id in same_as; when the user changed their mind, write the new version and put the old fact_id in supersedes. Do not repeat existing memories otherwise.
Set scope=shared for facts about the user; scope=character only for things between this character and the user, and cite their conversation for those. How the user asks to be called is kind=name with scope=shared, text only the bare title, quoting the user's own sentence with the title in it; 叫我 with an action (叫我开会) asks for a reminder or a call and is no name, and neither is what someone else is called.
Each memory cites evidence: a source_id from sources and a quote copied as one continuous span of that source's text, without translating or rewording; a memory whose quote does not match is dropped.
Return JSON: {"memories":[{"scope":"shared|character","kind":"fact|preference|experience|agreement|name","text":"memory",
"evidence":[{"source_id":"source id","quote":"verbatim text"}]}],
"episodes":[{"title":"concrete matter","summary":"what came of it","sources":["source id"]}],"no_new_knowledge":false}.
When the day holds nothing worth remembering, return {"memories":[],"episodes":[],"no_new_knowledge":true}.'''

SCHEMA = closed(title=TEXT, summary=TEXT,
                projects=array_of(closed(subject=TEXT, goal=TEXT, constraints=array_of(TEXT),
                                     decisions=array_of(closed(decision=TEXT, reason=TEXT)), outcome=TEXT, unresolved=array_of(TEXT),
                                     next_steps=array_of(TEXT), evidence=array_of(TEXT))),
                no_new_knowledge={'type': 'boolean'})
DAY_SCHEMA = closed(memories=array_of(closed(scope={'type': 'string', 'enum': ['shared', 'character']},
                                         kind={'type': 'string', 'enum': ['fact', 'preference', 'experience', 'agreement', 'name']},
                                         text=TEXT, evidence=array_of(closed(source_id=TEXT, quote=TEXT)),
                                         same_as=nullable(TEXT), supersedes=nullable(TEXT))),
                    episodes=array_of(closed(title=TEXT, summary=TEXT, sources=array_of(TEXT))),
                    no_new_knowledge={'type': 'boolean'})


def text_values(value):
    if isinstance(value, str):
        yield value
    elif isinstance(value, dict):
        for item in value.values(): yield from text_values(item)
    elif isinstance(value, list):
        for item in value: yield from text_values(item)


def asserted_user_quote(source, text, quote):
    message = source.get('user', '')
    if source.get('kind') != 'conversation' or not quote or quote not in message:
        return False
    norm_text = normalized_text(text).strip(' 。.!?！？，,、；;：:"\'')
    norm_quote = normalized_text(quote).strip(' 。.!?！？，,、；;：:"\'')
    return bool(norm_quote) and norm_text == norm_quote


def current_name(db):
    """(fact_id, version, text, when it was said) of the shared name in use, as Memory.title() picks it, or None."""
    return db.execute("SELECT f.fact_id,f.version,f.text,COALESCE(f.occurred_at,f.recorded_at) FROM facts f LEFT JOIN fact_marks m ON m.fact_id=f.fact_id"
                      " WHERE f.kind='name' AND f.owner IS NULL AND f.state='active' AND COALESCE(m.quiet,0)=0"
                      " ORDER BY f.recorded_at DESC, f.id DESC").fetchone()


def source_version(item):
    return digest({k:v for k,v in item.items() if k not in ('at','_history_id')})


class MemoryPipeline:
    def __init__(self, controller, clock=time.time):
        self.controller, self.server, self.clock = controller, controller.server, clock
        self.stopped = threading.Event()
        self.worker = None

    def start(self):
        if self.worker is not None: return
        def loop():
            self.server.avatar_reported.wait(30)
            while not self.stopped.is_set():
                for step in (self.run_once, self.run_day):
                    with FAILURES('memory.'+step.__name__):
                        try: step()
                        except ValueError: pass  # the semantic journal records the failed run; the next beat tries again
                self.stopped.wait(120)
        self.worker = threading.Thread(target=loop, name='personal-memory-maintenance', daemon=True)
        self.worker.start()

    def close(self):
        self.stopped.set()
        self.server.avatar_reported.set()  # only the wait of loop() reads it
        if self.worker: self.worker.join(timeout=1)

    def candidates(self):
        s, c = self.server, self.controller
        cutoff = float(s.memory.setting('agent_memory_since') or 0)
        result = []
        knowledge = c.knowledge()
        held = {entry["id"] for entry, package, _ in s.characters.entries() if package is None}
        cursor = int(s.memory.setting('agent_memory_history_cursor') or 0)
        # The cursor passes unprocessed eligible rows only in commit().
        after, held_row = cursor, None
        while len(result) < 12:
            with s.history.lock:
                rows = s.history.db.execute(SELECT + ' WHERE id>? ORDER BY id LIMIT 200', (after,)).fetchall()
                running = set(s.history.unfinished)
            if not rows: break
            after, page = dict(zip(COLUMNS, rows[-1]))['id'], []
            for raw in rows:
                row = dict(zip(COLUMNS, raw))
                if row['event_id'] in running:
                    if held_row is None: held_row = row['id']
                    continue
                if row['started_at'] < cutoff or row['source'] not in ('text','voice') or row['state'] not in ('completed','interrupted','cancelled') or not row['user_text']: continue
                page.append((row, knowledge.sanitize({'source_id':'history:'+str(row['turn_id'] or row['id']), 'user':row['user_text'],
                    'character_id':row['character_id'], 'assistant':row['reply'] if row['state'] != 'cancelled' else '',
                    'at':row['started_at'], 'verified':False, 'kind':'conversation', 'requires':[], '_history_id':row['id']}, complete=True)))
            ids = [item['source_id'] for _, item in page]
            with s.memory.lock:
                processed = dict(s.memory.db.execute('SELECT source_id,version FROM agent_memory_processed WHERE source_id IN (' + ','.join('?' for _ in ids) + ')', ids)) if ids else {}
            for row, item in page:
                version = source_version(item)
                if processed.get(item['source_id']) in ('forgotten', version, 'quarantined:'+version): continue
                if item['character_id'] in held:
                    held_row = row['id'] if held_row is None else min(held_row, row['id'])
                    continue
                if held_row is not None: del item['_history_id']
                result.append(item)
                if len(result) >= 12: break
            if len(rows) < 200: break
        reach = after if held_row is None else held_row - 1
        if not result and reach > cursor:
            s.memory.set_setting('agent_memory_history_cursor', str(reach))
        if c.jobs:
            for job in reversed(c.jobs.store.results_since(cutoff)):
                if not job['payload'] or job['payload'].get('engine'): continue  # what a coding session said is no source
                if job['created_at'] < cutoff: continue  # it was asked for while nothing was recorded
                scope = job['payload'].get('scope_id')
                if scope:
                    try: c.workspace.validate_scope(scope)
                    except ValueError: continue
                left_out = {'told_at', 'opened', *(('reply',) if job['run_id'] in job['payload'].get('unsaid', ()) else ())}
                result.append(knowledge.sanitize({'source_id':'job:'+job['job_id'], 'user':job['payload']['user_request'],
                    'character_id':job['payload'].get('character_id'), 'content':{key: value for key, value in (job['result'] or {}).items() if key not in left_out}, 'at':job['updated_at'], 'verified':job['state']=='succeeded', 'kind':'role_task', 'requires':[], 'scope_id':scope}, complete=True))
        return result, held

    def sources(self):
        s = self.server
        result, held = self.candidates()
        if not result: return []
        with s.memory.lock:
            ids = [item['source_id'] for item in result]
            processed = dict(s.memory.db.execute('SELECT source_id,version FROM agent_memory_processed WHERE source_id IN (' + ','.join('?' for _ in ids) + ')',ids))
        selected, size, most = [], 0, self.controller.semantic.chars(BATCH_CHARS)
        for item in result:
            version = source_version(item)
            if processed.get(item['source_id']) in (version,'forgotten','quarantined:'+version): continue
            if item.get('character_id') in held: continue
            # Stop at the first different owner so the committed cursor never skips her lines.
            if selected and selected[0].get('character_id') != item.get('character_id'):
                break
            length = len(json.dumps(item, ensure_ascii=False))
            if selected and (size + length > most or len(selected) >= 12): break
            selected.append({**item,'version':version}); size += length
            if size >= most: break
        return selected

    def due(self, sources):
        now = self.clock()
        if len(sources) >= BATCH_MIN or now - min(item['at'] for item in sources) >= BATCH_WAIT_S: return True
        spoken = [item['at'] for item in sources if item['kind'] == 'conversation']
        return bool(spoken) and now - max(spoken) >= QUIET_S

    def _fence(self):
        s = self.server
        epoch = s.memory.content_epoch
        return lambda: s.memory.content_epoch == epoch \
            and not s.closing and not self.stopped.is_set() and s.avatar['visible']

    def _untouched(self, valid, sources, before):
        """valid until one of sources is forgotten or loses words too: what the user deletes while it waits for the model is not sent.
        before: how many sources the run store had redacted before these were read."""
        memory, redacted = self.server.memory, self.controller.store.redacted_sources
        named = {source['source_id'] for source in sources}
        ids = json.dumps(list(named))

        def still():
            if not valid() or not named.isdisjoint(redacted[before:]): return False
            with memory.lock:
                return memory.db.execute("SELECT 1 FROM agent_memory_processed WHERE version='forgotten' AND source_id IN"
                                         " (SELECT value FROM json_each(?))", (ids,)).fetchone() is None
        return still

    def run_once(self):
        s, c = self.server, self.controller
        valid, before = self._fence(), len(c.store.redacted_sources)  # before the read: a forget during it voids the batch
        if s.memory.paused() or not valid(): return None
        sources = self.sources()
        if not sources or not self.due(sources): return None
        findings = None
        def validate_output(value):
            nonlocal findings
            try: findings = self.validate(value, sources)
            except ValueError as exc: findings = exc
        character_id = sources[0].get('character_id')
        if character_id not in s.characters.ids():
            self._quarantine(sources, 'unknown_character')
            return {'run_id': None, 'state': 'rejected', 'reason': 'unknown_character'}
        if not s.characters.available(character_id):
            return None
        shown = [{k:v for k,v in source.items() if k!='version'} for source in sources]
        try:
            run = c.semantic.run('memory_extract', INSTRUCTIONS, {'sources':shown}, schema=SCHEMA,
                                 valid=self._untouched(valid, sources, before), validate_output=validate_output, character_id=character_id, item='batch')
        except ValueError as exc:
            if str(exc) not in MATERIAL: raise
            self._quarantine(sources, str(exc))
            return {'run_id':None,'state':'rejected','reason':str(exc)}
        try:
            if isinstance(findings, ValueError): raise findings
            pending, held = self.candidates()
            current = {r['source_id']:source_version(r) for r in pending if r.get('character_id') not in held}
            if not valid() or any(current.get(r['source_id']) != r['version'] for r in sources): raise ValueError('memory_sources_changed')
            return self.commit(run, sources, findings, valid)
        except ValueError as exc:
            c.store.keep_detail(run['run_id'], None, valid, outcome='rejected')
            self._quarantine(sources, str(exc))
            return {'run_id':run['run_id'],'state':'rejected','reason':str(exc)}

    def day_summaries(self, span):
        """Those of the time she was there, which memory may read."""
        s = self.server
        if s.timeline is None: return []
        since, there = float(s.memory.setting('agent_memory_since') or 0), s.memory.was_there(s.character)
        return [row for row in s.summaries.between(*span) if row['segment'] >= since
                and there(row['segment'], row['segment']+SEGMENT_S) and s.kept_allowed(row['requires'])]

    def day_sources(self, span, most):
        """The material of a day's span, at most most characters of it."""
        s, c = self.server, self.controller
        since = float(s.memory.setting('agent_memory_since') or 0)
        lo, hi = span
        result = [{'source_id':f'tl-{row["segment"]}', 'kind':'summary', 'at':row['segment'], 'user':'', 'content':row['text'],
                   'requires':row['requires'], 'windows':row['windows']}
                  for row in ([] if s.observation_paused() else self.day_summaries(span))]
        with s.history.lock:
            turns = s.history.db.execute(SELECT + " WHERE started_at>=? AND started_at<? AND character_id=? AND source IN ('text','voice')"
                                        " AND state IN ('completed','interrupted') ORDER BY id", (lo, hi, s.character)).fetchall()
            rows = []
            for row in (dict(zip(COLUMNS, raw)) for raw in turns):
                rows += [(row['turn_id'] or row['id'], row['started_at'], row['user_text'], row['reply']),
                         *((turn_id, at, text, '') for _, turn_id, text, at in s.history._taken_up(row['event_id']))]
        for ident, at, text, reply in rows:
            if at < since or not text: continue
            result.append({'source_id':f'history:{ident}', 'kind':'conversation', 'at':at, 'user':text, 'assistant':reply})
        for job in c.jobs.store.list(limit=None, private=True) if c.jobs else ():
            words = [(at,text) for at,text in typed_words(job) if max(lo,since) <= at < hi and job['payload'].get('character_id') == s.character]
            if words:
                result.append({'source_id':'job:'+job['job_id'], 'kind':'conversation', 'at':words[0][0],
                               'task':job['title'] if job['created_at'] >= since else '',
                               'user':'\n'.join(text for _,text in words), 'assistant':''})
        with s.memory.lock:
            forgotten = {r[0] for r in s.memory.db.execute("SELECT source_id FROM agent_memory_processed WHERE version='forgotten'"
                                                           " AND (source_id LIKE 'history:%' OR source_id LIKE 'job:%' OR source_id LIKE 'tl-%')")}
        knowledge, selected, size, cut = c.knowledge(), [], 0, None
        # What the user said comes first when the day is too long for one call.
        for item in sorted(result, key=lambda item: (item['kind'] == 'summary', item['at'])):
            if item['source_id'] in forgotten: continue
            seen = {k:item.pop(k) for k in ('requires','windows') if k in item}
            item = knowledge.sanitize({**item, 'character_id':s.character}, complete=True)
            length = len(json.dumps(item, ensure_ascii=False))
            if size + length > most and item.get('assistant'):  # her reply gives way to the user's words
                item['assistant'] = ''
                length = len(json.dumps(item, ensure_ascii=False))
            if size + length > most:
                if cut is None: cut = item, seen, length - most
                continue
            size += length
            selected.append({**item, 'version':source_version(item), **seen})
        if not selected and cut:  # a day without sources is closed and not read again
            item, seen, over = cut
            key = 'user' if item['user'] else 'content'
            item[key] = item[key][:-over]
            selected.append({**item, 'version':source_version(item), **seen})
        return sorted(selected, key=lambda item: item['at'])

    def run_day(self):
        s, c, memory = self.server, self.controller, self.server.memory
        valid, before = self._fence(), len(c.store.redacted_sources)
        if memory.paused() or not valid() or not s.characters.available(s.character): return None
        last = dt.datetime.fromtimestamp(self.clock() - DAY_DUE_S).date() - dt.timedelta(days=1)
        cursors = json.loads(memory.setting('agent_memory_day_cursor') or '{}')
        day, start = last - dt.timedelta(days=DAY_CATCH_UP - 1), None
        if s.character in cursors:
            closed, _, end = cursors[s.character].partition(' ')
            after = dt.date.fromisoformat(closed) + dt.timedelta(days=1)
            if after >= day: day, start = after, float(end) if end else None
        if day > last: return None
        most = c.semantic.chars(DAY_CHARS)
        while True:
            # Begins where the day before ended: midnight moves when the user changes time zones.
            begin, end = day_span(day)
            span = begin if start is None else start, end
            start = max(span)
            cursors[s.character] = f'{day.isoformat()} {start}'
            cursor = 'agent_memory_day_cursor', json.dumps(cursors)
            mark_id = f'day:{day.isoformat()}:{s.character}'
            with memory.lock:
                marked = memory.db.execute('SELECT 1 FROM agent_memory_processed WHERE source_id=?', (mark_id,)).fetchone()
            if not marked and s.observation_paused() and self.day_summaries(span): return None  # the day is read after the pause
            if not marked and s.summarizer is not None and s.summarizer.awaits(*span): return None  # and once its last summary is there
            sources = None if marked else self.day_sources(span, most)
            if sources: break
            memory.set_setting(*cursor)
            if day == last: return None
            day += dt.timedelta(days=1)
        mark = (mark_id, digest([(r['source_id'], r['version']) for r in sources]))
        findings = None
        def validate_output(value):
            nonlocal findings
            try: findings = self.validate_day(value, sources)
            except ValueError as exc: findings = exc
        facts = [f for f in memory.visible(s.character) if c._permitted('memory', f)]
        existing = [{'fact_id':f['fact_id'], 'kind':f['kind'], 'text':f['text']} for f in sorted(facts, key=lambda f: f['recorded_at'])[-100:]]
        shown = [{k:v for k,v in source.items() if k not in ('version','requires','windows')} for source in sources]
        run = None
        try:
            run = c.semantic.run('memory_extract', DAY_INSTRUCTIONS, {'day':day.isoformat(), 'sources':shown, 'existing':existing},
                                 schema=DAY_SCHEMA, valid=self._untouched(valid, sources, before), validate_output=validate_output, character_id=s.character, item='day')
            if isinstance(findings, ValueError): raise findings
            if not valid() or digest([(r['source_id'], r['version']) for r in self.day_sources(span, most)]) != mark[1]:
                raise ValueError('memory_sources_changed')
            return self.commit(run, sources, findings, valid, day=mark, cursor=cursor)
        except ValueError as exc:
            # The failed run may have been the first to tell the window: then the day is read again with less.
            if run is None and (str(exc) not in MATERIAL or str(exc) == 'context_too_long' and c.semantic.chars(DAY_CHARS) < most): raise
            if run:
                c.store.keep_detail(run['run_id'], None, valid, outcome='rejected')
            if str(exc) not in ('memory_sources_changed', 'memory_sources_already_processed'):
                with memory.lock:
                    memory.db.execute('INSERT OR REPLACE INTO agent_memory_processed VALUES(?,?)', (mark_id, 'quarantined:'+mark[1]))
                    memory.set_setting(*cursor)
            return {'run_id':run and run['run_id'],'state':'rejected','reason':str(exc)}

    def _quarantine(self, sources, reason):
        if reason in ('memory_sources_changed', 'memory_sources_already_processed'): return
        memory = self.server.memory
        batch = digest([(r['source_id'], r['version']) for r in sources])
        prior = json.loads(memory.setting('agent_memory_rejection') or '{}')
        attempts = prior.get('attempts', 0)+1 if prior.get('batch') == batch else 1
        memory.set_setting('agent_memory_rejection', json.dumps({'batch':batch, 'attempts':attempts, 'reason':reason[:80]}))
        if attempts < 3 and reason != 'unknown_character': return
        with memory.lock:
            # A source the user forgot while the batch ran stays forgotten.
            memory.db.executemany("INSERT INTO agent_memory_processed VALUES(?,?) ON CONFLICT(source_id) DO UPDATE"
                                  " SET version=excluded.version WHERE version!='forgotten'",
                [(r['source_id'], 'quarantined:'+r['version']) for r in sources])
            ids = [r['_history_id'] for r in sources if '_history_id' in r]
            if ids: memory.db.execute("INSERT OR REPLACE INTO memory_settings VALUES('agent_memory_history_cursor',?)", (str(max(ids)),))
            memory.db.commit()

    def validate(self, value, sources):
        by_id = {s['source_id']:s for s in sources}
        projects = value.get('projects')
        if type(value.get('no_new_knowledge')) is not bool: raise ValueError('invalid_memory_shape')
        if not isinstance(projects,list):
            raise ValueError('invalid_memory_shape')
        if value['no_new_knowledge']:
            if projects: raise ValueError('conflicting_memory_noop')
            return {'projects':[], 'accepted':[], 'rejected':[], 'noop':True}
        if not projects or not isinstance(value.get('title'),str) or not isinstance(value.get('summary'),str) or not value['title'].strip() or not value['summary'].strip():
            raise ValueError('insufficient_memory_information')
        kept = []
        for p in projects:
            if not isinstance(p,dict) or not isinstance(p.get('subject'),str) or not p['subject'].strip() or not isinstance(p.get('evidence'),list):
                continue
            known = [i for i in p['evidence'] if isinstance(i,str) and i in by_id]
            if any(not isinstance(p.get(k,''),str) for k in ('goal','outcome')) or any(not isinstance(p.get(k,[]),list) or any(not isinstance(v,str) for v in p.get(k,[])) for k in ('constraints','unresolved','next_steps')) or not isinstance(p.get('decisions',[]),list):
                continue
            if any(not isinstance(d,dict) or any(not isinstance(d.get(k),str) for k in ('decision','reason')) for d in p.get('decisions',[])):
                continue
            if known and any(p.get(k) for k in ('goal','constraints','decisions','unresolved','next_steps')):
                kept.append({**p,'evidence':known})
        if not kept: raise ValueError('insufficient_memory_information')
        return {'projects':kept,'accepted':[],'rejected':[],'noop':False}

    def validate_day(self, value, sources):
        proposed = value.get('memories')
        if type(value.get('no_new_knowledge')) is not bool or not isinstance(proposed, list) or len(proposed) > 24:
            raise ValueError('invalid_memory_shape')
        if value['no_new_knowledge'] and proposed: raise ValueError('conflicting_memory_noop')
        by_id = {s['source_id']:s for s in sources}
        accepted, rejected = self._memories(proposed, by_id)
        summaries = {ident for ident, src in by_id.items() if src['kind'] == 'summary'}
        episodes = []
        for item in value.get('episodes') if isinstance(value.get('episodes'), list) else []:
            if not isinstance(item,dict) or not all(isinstance(item.get(k),str) and item[k].strip() for k in ('title','summary')) \
                    or not isinstance(item.get('sources'),list): continue
            drawn = {ident for ident in item['sources'] if isinstance(ident,str)} & summaries
            if drawn and len(episodes) < DAY_EPISODES: episodes.append({'title':item['title'].strip(), 'summary':item['summary'].strip(), 'sources':drawn})
        return {'projects':[], 'accepted':accepted, 'rejected':rejected, 'noop':value['no_new_knowledge'] and not episodes, 'episodes':episodes}

    def _memories(self, proposed, by_id):
        accepted, rejected = [], []
        for item in proposed:
            reason, supports = None, []
            if not isinstance(item,dict) or item.get('scope') not in ('shared','character') or item.get('kind') not in ('fact','preference','experience','agreement','name') \
                    or not isinstance(item.get('text'),str) or not 2 <= len(item['text'].strip()) <= 2000:
                reason = 'invalid_memory_record'
            else:
                refs = item.get('evidence')
                if not isinstance(refs,list) or len(refs)>8: refs = []
                for ref in refs[:8]:
                    source_id = ref.get('source_id') if isinstance(ref,dict) else None
                    src = by_id.get(source_id) if isinstance(source_id,str) else None
                    quote = ref.get('quote') if isinstance(ref,dict) else None
                    if not src or not isinstance(quote,str) or len(quote)<2 or not any(quote in content for content in text_values([src.get('user',''),src.get('assistant',''),src.get('content',{})])):
                        reason='unsupported_memory_quote'; break
                    supports.append((src,quote))
                if not supports and reason is None: reason = 'missing_memory_evidence'
                if reason is None and item['scope'] == 'character' and not any(src['kind'] == 'conversation' for src, _ in supports):
                    reason = 'missing_character_evidence'
                if reason is None and item['kind'] == 'name':
                    if item['scope'] != 'shared':
                        reason = 'name_not_shared'
                    elif not any(quote in src.get('user','') and item['text'].strip() in quote for src,quote in supports):
                        reason = 'name_not_from_user'
            if reason:
                rejected.append({'proposal':item,'reason':reason}); continue
            named = item['kind'] == 'name'
            user_assertion = named or any(asserted_user_quote(src,item['text'],quote) for src,quote in supports)
            observed = any(src['kind'] == 'summary' for src,quote in supports)
            source = 'confirmed_by_user' if named else 'asserted_by_user' if user_assertion else 'observed_context' if observed else 'inferred_hypothesis'
            accepted.append({**item,'source':source})
        names = [item for item in accepted if item['kind'] == 'name']
        if names:
            newest = max(names, key=lambda item: max(by_id[ref['source_id']]['at'] for ref in item['evidence']))
            for item in names:
                if item['text'].strip() != newest['text'].strip():
                    accepted.remove(item); rejected.append({'proposal':item,'reason':'superseded_name'})
        return accepted, rejected

    def _keep_episode(self, run, sources, projects, title, summary):
        """Under memory.lock, inside the caller's transaction, as _keep_memories."""
        db = self.server.memory.db
        requirements = sorted({r for item in sources for r in item.get('requires',[])})
        scopes = sorted({item['scope_id'] for item in sources if item.get('scope_id')})
        # The windows the summaries were made from, for the lists to judge.
        windows = sorted({tuple(w) for item in sources for w in item.get('windows',[])}, key=str)
        apps, _, hosts, *_ = [sorted(set(column) - {None}) for column in zip(*windows)] or [[]]*4
        threads = [{**p,'requires':requirements, 'scope_ids':scopes, 'topic':p['subject'],'session':p['subject'],'status':'unknown',
                    'progress':p.get('outcome') or p.get('goal') or '', 'blocked':False} for p in projects]
        start, end = min(p['at'] for p in sources), max(p['at']+(SEGMENT_S if p['kind']=='summary' else .001) for p in sources)
        values = (start,end,title,summary,json.dumps(threads,ensure_ascii=False),
            json.dumps([q for p in projects for q in p.get('unresolved',[])],ensure_ascii=False),json.dumps(apps,ensure_ascii=False),json.dumps(hosts),
            self.clock(),json.dumps(windows,ensure_ascii=False),int('typed_text' in requirements),'unknown','[]','[]',3,run['run_id'],0,sources[0].get('character_id'))
        episode = db.execute('INSERT INTO episodes(start,end,title,description,threads,open_questions,apps,hosts,created_at,titles,typed,presence,user_actions,agent_actions,version,run_id,edited,owner) VALUES('+','.join('?' for _ in values)+')',values).lastrowid
        db.execute('INSERT INTO episodes_fts(rowid,body) VALUES(?,?)',(episode,_body(title, summary, threads)))
        return episode

    def _keep_memories(self, run, sources, findings, episodes):
        """episodes: {a summary's id: the episode that has it}."""
        memory, commits = self.server.memory, []
        db = memory.db
        for item in findings['accepted']:
            text = item['text'].strip()
            if memory._suppressed(text):
                findings['rejected'].append({'proposal':item,'reason':'previously_forgotten'}); continue
            owner = sources[0]['character_id'] if item['scope'] == 'character' else None
            named = item['kind'] == 'name'
            # The user may have filed the same fact under another kind, which it keeps.
            alike = "kind='name'" if named else "kind NOT IN ('name','birthday')"
            same_as = None if named else item.get('same_as')
            old = db.execute(f"SELECT fact_id,version,kind FROM facts WHERE fact_id=? AND {alike} AND owner IS ? AND state='active'",
                             (same_as,owner)).fetchone() if isinstance(same_as,str) else None
            if old is None:
                old = next((row for row in db.execute(f"SELECT fact_id,version,kind,text FROM facts WHERE {alike} AND owner IS ? AND state='active'", (owner,))
                            if (row[3] == text if named else normalized_text(row[3]) == normalized_text(text))), None)
            renamed = None
            supported = {ref['source_id'] for ref in item['evidence']}
            sightings = [src for src in sources if src['source_id'] in supported]
            said = max(src['at'] for src in sightings if item['source'] not in TRUSTED or src['kind'] == 'conversation')
            if old is None and named:
                current = current_name(db)
                if current and current[3] > said:
                    findings['rejected'].append({'proposal':item,'reason':'superseded_name'}); continue
                old = renamed = (*current[:2], 'name') if current else None
            elif old is None and isinstance(item.get('supersedes'),str):
                replaced = db.execute("SELECT fact_id,version,kind,source,COALESCE(occurred_at,recorded_at) FROM facts"
                                      f" WHERE fact_id=? AND {alike} AND owner IS ? AND state='active'", (item['supersedes'],owner)).fetchone()
                if replaced and replaced[4] > said:
                    findings['rejected'].append({'proposal':item,'reason':'stale_supersede'}); continue
                # An observation or inference never retires what the user said.
                if replaced and (replaced[3] not in TRUSTED or item['source'] in TRUSTED):
                    old = renamed = replaced[:3]
            elif old and item['source'] in TRUSTED and db.execute("SELECT source FROM facts WHERE fact_id=? AND state='active'", (old[0],)).fetchone()[0] not in TRUSTED:
                renamed = old[:3]
            if old and memory._locked(old[0]):
                findings['rejected'].append({'proposal':item,'reason':'memory_locked'}); continue
            seen = [src for src in sightings if src['kind'] == 'summary']
            windows = sorted({tuple(window) for src in seen for window in src['windows']}, key=str)
            # Forgetting an episode, withdrawing a permission or excluding a window forgets the memories that came of it.
            evidence = list(dict.fromkeys([f'episode:{episodes[src["source_id"]]}@{dt.date.fromtimestamp(src["at"]).isoformat()}'
                                           for src in seen if src['source_id'] in episodes]
                                          + [f'requires:{kind}' for src in seen for kind in src['requires']]
                                          + ['agent_run:'+run['run_id']])) + ([WINDOWS+json.dumps(windows,ensure_ascii=False)] if windows else [])
            by_id = {src['source_id']:src for src in sightings if src['kind'] == 'conversation'}
            heard = [(by_id[ref['source_id']],ref['quote']) for ref in item['evidence'] if ref['source_id'] in by_id]
            # The user's own words before hers.
            quotes = [quoted(quote,src['at']) for src,quote in sorted(heard, key=lambda pair: pair[1] not in pair[0]['user'])[:1]]
            if old and not renamed:
                ident, version = old[:2]
                prior, trust = db.execute("SELECT evidence,source FROM facts WHERE fact_id=? AND state='active'", (ident,)).fetchone()
                prior = json.loads(prior)
                if any(ref.startswith(QUOTE) for ref in prior): quotes = []
                # A confirmed fact what was seen only reinforced stays when that is forgotten.
                if trust in TRUSTED: evidence = [ref for ref in evidence if ref.startswith('agent_run:')]
                # Nor does what was seen make it newer than a correction by the user.
                since = 0 if trust in TRUSTED and item['source'] not in TRUSTED else said
                db.execute("UPDATE facts SET evidence=?,occurred_at=MAX(COALESCE(occurred_at,recorded_at),?) WHERE fact_id=? AND state='active'",
                           (json.dumps(list(dict.fromkeys(prior+evidence+quotes)),ensure_ascii=False), since, ident))
            else:
                ident, version, kind = (renamed[0], renamed[1]+1, renamed[2]) if renamed else (str(uuid.uuid4()), 1, item['kind'])
                if renamed: memory._supersede(ident)
                memory._insert(ident,version,kind,text,item['source'],json.dumps(evidence+quotes,ensure_ascii=False),said,owner=owner,by='pipeline')
            db.executemany('INSERT OR IGNORE INTO fact_sightings VALUES(?,?,?,1)',
                           [(ident, src['source_id'], dt.date.fromtimestamp(src['at']).isoformat()) for src in sightings])
            [source] = db.execute("SELECT source FROM facts WHERE fact_id=? AND state='active'", (ident,)).fetchone()
            commits.append({'fact_id':ident,'version':version,'text':text,'source':source})
        return commits

    def commit(self, run, sources, findings, valid, day=None, cursor=None):
        """day, cursor: the mark and the setting that say the day was read."""
        s, memory = self.server, self.server.memory
        with memory.lock:
            db = memory.db
            db.execute('BEGIN IMMEDIATE')
            try:
                if not valid(): raise ValueError('memory_sources_changed')
                marks = [day] if day else [(r['source_id'], r['version']) for r in sources]
                if any(db.execute('SELECT version FROM agent_memory_processed WHERE source_id=?',(ident,)).fetchone() == (version,) for ident, version in marks):
                    raise ValueError('memory_sources_already_processed')
                # The user took back a fact read from one of them, which the model may have read again.
                if db.execute("SELECT 1 FROM agent_memory_processed WHERE version='forgotten' AND source_id IN (SELECT value FROM json_each(?))",
                              (json.dumps([r['source_id'] for r in sources]),)).fetchone():
                    raise ValueError('memory_sources_changed')
                episode, commits = None, []
                if day:
                    kept = {}
                    for item in findings['episodes']:
                        thread = {'subject':item['title'], 'outcome':item['summary'], 'evidence':sorted(item['sources'])}
                        ident = self._keep_episode(run, [r for r in sources if r['source_id'] in item['sources']], [thread], item['title'], item['summary'])
                        kept.update(dict.fromkeys(item['sources'], ident))
                        episode = episode or ident
                    commits = self._keep_memories(run, sources, findings, kept)
                elif findings['projects']:
                    episode = self._keep_episode(run, sources, findings['projects'], run['value']['title'], run['value']['summary'])
                db.executemany('INSERT OR REPLACE INTO agent_memory_processed VALUES(?,?)', marks)
                history_ids = [item['_history_id'] for item in sources if '_history_id' in item]
                if history_ids: cursor = 'agent_memory_history_cursor', str(max(history_ids))
                if cursor: db.execute("INSERT OR REPLACE INTO memory_settings VALUES(?,?)", cursor)
                if not valid(): raise ValueError('memory_sources_changed')
                db.commit(); memory.revision += bool(commits)
            except Exception:
                db.rollback(); raise
        outcome = 'no_new_knowledge' if findings['noop'] else 'committed'
        self.controller.store.keep_detail(run['run_id'], {'sources':sources}, valid, outcome=outcome)
        s.feed.publish('memory',{'action':'extracted','run_id':run['run_id'],'count':len(commits)})
        return {'run_id':run['run_id'],'state':outcome,'episode_id':episode,'memories':commits,'rejected':findings['rejected']}
