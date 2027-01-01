"""A job's state and its event commit together."""
from collections import Counter
from contextlib import contextmanager, nullcontext
import hashlib
import json
import logging
from pathlib import Path
import threading
import time
import traceback
import uuid

from brain.egress import redact
from infra.fault import fault, slip


def encode(value):
    return json.dumps(value, ensure_ascii=False, allow_nan=False)


LOG = logging.getLogger(__name__)
WORD = '\nThe user adds this time: '  # before each word added to a request
PAUSES = ('shutdown', 'plugin_off')  # reasons that stop only what runs, for it to go on
DONE_BEFORE = ('needs_review', 'accepted', 'rejected')  # how earlier versions stored finished work
PUBLISH_RETRY = 5  # seconds before a job event nobody took is sent again
JOB_COLUMNS = ('job_id', 'goal_id', 'title', 'state', 'run_id', 'previous_run_id',
               'payload', 'result', 'created_at', 'updated_at', 'conversation_id', 'source_turn_id', 'generation')


def job_record(row, private=False):
    if row is None:
        return None
    result = dict(zip(JOB_COLUMNS, row))
    if result['state'] in DONE_BEFORE: result['state'] = 'succeeded'
    del result['goal_id']
    # A finished job that goes on keeps its result until its engine has the new words: _unresume() gives it back.
    result['result'] = json.loads(result['result']) if result['result'] and result['state'] not in ('queued', 'running') else None
    if private:
        payload = result['payload'] = json.loads(result['payload']) if result['payload'] else None
        if payload:
            payload['users_words'] = users_words(payload)
            if added := payload.get('added'):
                payload['original_request'] = payload['user_request']
                payload['user_request'] += ''.join(WORD + word['said'] for word in added)
                if payload.get('engine'): payload['instruction'] += revisions(added)
    else:
        result.pop('payload')
    return result


def users_words(payload):
    """What the user said for a job with this stored payload, without what a button of hers sent and did not show. The instruction of
    timed work may be hers."""
    asked = [payload.get('shown', payload['user_request'])] if payload.get('source_run_id') or payload.get('own_words') else []
    return [words for words in (*asked, *(word.get('shown', word['said']) for word in payload.get('added', ()))) if words]


def typed_words(job):
    """[(when, words)] of what the user wrote at a job itself, not in a chat, whose history has those. A word of an earlier version has no time."""
    payload = job['payload'] or {}
    asked = [(job['created_at'], payload.get('shown', payload.get('original_request', payload['user_request'])))] if payload.get('own_words') else []
    return [(at, words) for at, words in (*asked, *((word['at'], word.get('shown', word['said'])) for word in payload.get('added', ())
                                                    if word['run_id'] is None and 'at' in word)) if words]


def named_files(payload):
    """The files the user asked for by name, by their last word about them."""
    return next((word['files'] for word in reversed(payload.get('added', ())) if 'files' in word), payload.get('named_files', ()))


def adopter(run_id):
    """The id of the job that goes on with a chat turn, so that the turn alone finds it."""
    return hashlib.sha256(('goes on with ' + run_id).encode()).hexdigest()[:32]


def session_jobs(memory, since):
    """The newest job from each session, among open jobs and those that ended since."""
    with memory.lock:
        return dict(memory.db.execute("SELECT json_extract(payload,'$.from_session') AS source,job_id FROM personal_jobs "
                                      "WHERE (state IN ('queued','running','waiting_user') OR updated_at>=?) AND source IS NOT NULL "
                                      "ORDER BY created_at,rowid", (since,)))


def revisions(added):
    """The user's additions, each with the main session's explanation or the question it answers."""
    return ''.join(WORD + word['said'] + ('\n' + word['meant'] if word['meant'] and word['meant'] != word['said'] else '')
                   for word in added)


def _add(payload, said, meant, run_id, shown, files, at):
    """run_id: the turn that said it. Its id; unread until a run takes the job up or reads it under way."""
    word = {'id': uuid.uuid4().hex, 'run_id': run_id, 'said': said, 'meant': meant, 'unread': True, 'at': at}
    if shown is not None: word['shown'] = shown
    if files is not None: word['files'] = files
    payload['added'] = [*payload.get('added', ()), word]
    return word['id']


class JobStore:
    def __init__(self, memory, clock=time.time):
        self.db, self.lock, self.clock = memory.db, memory.lock, clock
        self.changed = threading.Condition()
        self.revision = 0

    def _remember_run(self, job_id, run_id, generation, conversation_id, payload, at):
        self.db.execute('INSERT OR IGNORE INTO personal_job_runs VALUES(?,?,?,?,?,?,?,0)',
            (job_id, run_id, generation, conversation_id, payload.get('character_id'), payload.get('source_run_id'), at))

    def notify(self):
        with self.changed:
            self.revision += 1
            self.changed.notify_all()

    def _event(self, ident, state):
        seq = self.db.execute('SELECT COALESCE(MAX(seq),0)+1 FROM personal_job_events WHERE job_id=?', (ident,)).fetchone()[0]
        self.db.execute('INSERT INTO personal_job_events(event_id,job_id,seq,state,at) VALUES(?,?,?,?,?)',
                        (uuid.uuid4().hex, ident, seq, state, self.clock()))
        self.notify()  # a waiting worker reads after this transaction, since it needs self.lock

    def submit(self, title, payload, *, conversation_id=None, source_turn_id=None, require_conversation=False, stored=lambda job_id: None,
               state='queued'):
        """stored(job_id) writes in the job's transaction; what it raises takes the job back. state: 'waiting_user' for one the user has yet to allow()."""
        if not 1 <= len(title.strip()) <= 200:
            raise ValueError('invalid_job')
        resumed = payload.get('resume_run_id')
        ident, run, now = adopter(resumed) if resumed else uuid.uuid4().hex, 'bg-' + uuid.uuid4().hex, self.clock()
        with self.lock, self.db:
            if require_conversation and self.db.execute(
                    'SELECT 1 FROM conversations WHERE id=?', (conversation_id,)).fetchone() is None:
                raise ValueError('conversation_unavailable')
            if resumed and self.db.execute("SELECT 1 FROM personal_jobs WHERE instr(payload,'\"resume_run_id\"') AND "
                    "json_extract(payload,'$.resume_run_id')=?", (resumed,)).fetchone():
                raise ValueError('job_not_resumable')  # another job goes on with it
            self.db.execute("INSERT INTO personal_jobs(job_id,title,state,run_id,payload,created_at,updated_at,conversation_id,source_turn_id) "
                            "VALUES(?,?,?,?,?,?,?,?,?)",
                            (ident, title, state, run, encode(payload), now, now, conversation_id, source_turn_id))
            self._remember_run(ident, run, 0, conversation_id, payload, now)
            self._event(ident, state)
            stored(ident)
        return self.get(ident)

    def allow(self, ident, **chosen):
        """The user lets a job that was submitted waiting begin; chosen: what they chose for it. False once it no longer waits."""
        with self.lock, self.db:
            found = self.db.execute("UPDATE personal_jobs SET state='queued',payload=json_patch(payload,?),updated_at=? "
                                    "WHERE job_id=? AND state='waiting_user'", (encode(chosen), self.clock(), ident)).rowcount
            if found: self._event(ident, 'queued')
        return bool(found)

    def sends(self, ident, run_id):
        """The run's words go to a coding session now; False once the run is over."""
        with self.lock, self.db:
            return bool(self.db.execute("UPDATE personal_jobs SET result=NULL WHERE job_id=? AND run_id=? AND state='running'", (ident, run_id)).rowcount)

    def heard(self, ident, run_id, word_ids):
        """The engine of a coding session has read the assignment of its job, and these of the words added to it."""
        with self.lock, self.db:
            row = self.db.execute('SELECT payload FROM personal_jobs WHERE job_id=? AND run_id=?', (ident, run_id)).fetchone()
            if row is None: return
            payload = json.loads(row[0])
            payload['begun'] = True
            for word in payload.get('added', ()):
                if word['id'] in word_ids: word['sent'] = True
            self.db.execute('UPDATE personal_jobs SET payload=? WHERE job_id=?', (encode(payload), ident))

    def get(self, ident, private=False):
        with self.lock:
            row = self.db.execute('SELECT * FROM personal_jobs WHERE job_id=?', (ident,)).fetchone()
        return job_record(row, private)

    def by_run(self, run_id, private=False):
        """The job whose current run this is; None for a run it has been resumed from."""
        with self.lock:
            row = self.db.execute('SELECT j.* FROM personal_job_runs r JOIN personal_jobs j ON j.job_id=r.job_id '
                                  'WHERE r.run_id=? AND j.run_id=r.run_id', (run_id,)).fetchone()
        return job_record(row, private)

    def list(self, *, conversation_id=None, states=None, limit=100, private=False, coding=True):
        """coding: with what the user's own Claude Code or Codex does."""
        clauses, args = [], []
        if not coding: clauses.append("json_extract(payload,'$.engine') IS NULL")
        if conversation_id is not None:
            clauses.append('conversation_id=?'); args.append(conversation_id)
        if states is not None:
            if not states: return []
            if 'succeeded' in states: states = (*states, *DONE_BEFORE)
            clauses.append('state IN (' + ','.join('?' for _ in states) + ')'); args.extend(states)
        sql = 'SELECT * FROM personal_jobs'
        if clauses: sql += ' WHERE ' + ' AND '.join(clauses)
        sql += ' ORDER BY created_at DESC,rowid DESC'
        if limit is not None:
            sql += ' LIMIT ?'; args.append(limit)
        with self.lock:
            rows = self.db.execute(sql, args).fetchall()
        return [job_record(row, private) for row in rows]

    def results_since(self, cutoff, states=('succeeded', 'failed')):
        states = (*states, *DONE_BEFORE)
        with self.lock:
            rows = self.db.execute('SELECT * FROM personal_jobs WHERE updated_at>=? AND state IN (' + ','.join('?' for _ in states) + ') ORDER BY updated_at DESC, '
                "(SELECT MAX(e.rowid) FROM personal_job_events e WHERE e.job_id = personal_jobs.job_id) DESC",
                (cutoff, *states)).fetchall()
        return [job_record(row, private=True) for row in rows]

    def claim(self, coding=False):
        """The next in line; coding: of those the user's own Claude Code or Codex does, else of the others."""
        queued = "SELECT job_id FROM personal_jobs WHERE state='queued' AND json_extract(payload,'$.engine') IS " \
            + ('NOT ' if coding else '') + "NULL ORDER BY created_at,rowid LIMIT 1"
        with self.lock:
            if self.db.execute(queued).fetchone() is None:
                return None
            with self.db:
                self.db.execute('BEGIN IMMEDIATE')
                row = self.db.execute(queued).fetchone()
                if row is None:
                    return None
                payload = json.loads(self.db.execute('SELECT payload FROM personal_jobs WHERE job_id=?', row).fetchone()[0])
                for word in payload.get('added', ()): word['unread'] = False
                self.db.execute("UPDATE personal_jobs SET state='running',payload=?,result=IIF(?,result,NULL),updated_at=? WHERE job_id=?",
                                (encode(payload), coding, self.clock(), row[0]))
                self._event(row[0], 'running')
                claimed = self.db.execute('SELECT * FROM personal_jobs WHERE job_id=?', (row[0],)).fetchone()
        return job_record(claimed, private=True)

    def settle(self, ident, state, result=None, *, from_states=('running',), expected_run_id=None, expected_generation=None):
        with self.lock, self.db:
            sql = 'UPDATE personal_jobs SET state=?,result=?,updated_at=? WHERE job_id=? AND state IN (' + ','.join('?' for _ in from_states) + ')'
            args = [state, encode(result) if result is not None else None, self.clock(), ident, *from_states]
            if expected_run_id is not None:
                sql += ' AND run_id=?'; args.append(expected_run_id)
            if expected_generation is not None:
                sql += ' AND generation=?'; args.append(expected_generation)
            changed = self.db.execute(sql, args).rowcount
            if changed:
                self._event(ident, state)
        return bool(changed)

    def told(self, ident, run_id):
        """She told the user how this run of the job came out."""
        with self.lock, self.db:
            self.db.execute("UPDATE personal_jobs SET result=json_set(COALESCE(result,'{}'),'$.told_at',?) WHERE job_id=? AND run_id=?",
                            (self.clock(), ident, run_id))

    def add(self, ident, run_id, said, meant, said_in=None, shown=None, files=None):
        """The user's word for a job that has not ended: a running one goes on with it once run_id ends.
        (the job's state, the word's id); the state is None once it has ended."""
        with self.lock, self.db:
            row = self.db.execute("SELECT state,payload FROM personal_jobs WHERE job_id=? AND run_id=? AND state IN ('queued','running')",
                                  (ident, run_id)).fetchone()
            if row is None: return None, None
            payload = json.loads(row[1])
            word_id = _add(payload, said, meant, said_in, shown, files, self.clock())
            self.db.execute('UPDATE personal_jobs SET payload=? WHERE job_id=?', (encode(payload), ident))
        return row[0], word_id

    def mark_read(self, run_id, word_id, read):
        """Whether run_id, while it is under way, has read a word added to its job."""
        with self.lock, self.db:
            row = self.db.execute("SELECT job_id,payload FROM personal_jobs WHERE run_id=? AND state='running'", (run_id,)).fetchone()
            if row is None: return
            payload = json.loads(row[1])
            for word in payload['added']:
                if word['id'] == word_id: word['unread'] = not read
            self.db.execute('UPDATE personal_jobs SET payload=? WHERE job_id=?', (encode(payload), row[0]))

    def take_back(self, run_ids, runs=None):
        """Forget the words these turns added and what the job's runs in the run store `runs` keep of them;
        of a task that goes on from one of these turns, also what it was to do. A finished job that was to go on with these words alone,
        and whose engine has none of them, is finished again. Of each job that held some: (the job, the tasks of an
        earlier version renamed for that, whether the run under way has read one). The caller, who holds both locks, commits."""
        found = []
        with (runs.lock if runs is not None else nullcontext()), self.lock:
            went_on = runs.continuations(run_ids) if runs is not None else set()
            if went_on: self._rename('task', runs.unsay(went_on, goal=True), '')
            went_on |= set(run_ids)
            for ident, title, state, run_id, raw, result in self.db.execute(
                    "SELECT job_id,title,state,run_id,payload,result FROM personal_jobs WHERE json_valid(payload)").fetchall():
                payload = json.loads(raw)
                took_over = payload.get('resume_run_id') in went_on
                gone = [word for word in payload.get('added', ()) if word['run_id'] in run_ids]
                if not gone and not took_over: continue
                payload['added'] = [word for word in payload.get('added', ()) if word not in gone]
                finished = result and state in ('queued', 'running') and not took_over and \
                    not any(not word.get('sent') if payload.get('engine') else word['unread'] for word in payload['added'])
                # The run a finished job was to go on with ends here, so only what an engine was sent counts.
                read, tasks = took_over or any(word.get('sent') if finished and payload.get('engine') else not word['unread'] for word in gone), set()
                if finished: state, run_id = 'succeeded', self._unresume(ident, run_id, payload)
                if took_over:  # what is left of it is the user's answer
                    payload['instruction'] = payload['user_request']
                    self._rename('job', [ident], title and redact(payload['user_request'], contacts=False)[0][:200])
                if read:
                    unsaid = self._unsay(payload, ident, state, run_id)
                    if runs is not None: tasks = runs.unsay(unsaid)
                self.db.execute('UPDATE personal_jobs SET payload=? WHERE job_id=?', (encode(payload), ident))
                job = self.get(ident)
                # A run names its task by the whole request, the taken-back words with it.
                self._rename('task', tasks, job['title'])
                found.append((job, tasks, read and state in ('running', 'waiting_user')))
            if found: self.db.unread_from = [0]  # one finished again has its earlier end
            if found and runs is not None: runs.redact_extractions({'job:' + job['job_id'] for job, *_ in found})
        return found

    def _unresume(self, ident, run_id, payload):
        """Takes resume() of a finished job back. The id of the run that finished it."""
        [last] = self.db.execute("UPDATE personal_jobs SET state='succeeded',run_id=previous_run_id,previous_run_id=NULL,generation=generation-1,updated_at="
                                 "COALESCE((SELECT MAX(at) FROM personal_job_events WHERE job_id=?1 AND state='succeeded'),updated_at) WHERE job_id=?1 "
                                 "RETURNING run_id", (ident,)).fetchone()
        self.db.execute('DELETE FROM personal_job_runs WHERE run_id=?', (run_id,))
        if not payload['end_handled']: self._event(ident, 'succeeded')
        return last

    def _unsay(self, payload, ident, state, run_id):
        """What the job's runs said, one that waits in line aside, may repeat what is gone: no model reads it again. Those runs."""
        payload['unsaid'] = [row[0] for row in self.db.execute('SELECT run_id FROM personal_job_runs WHERE job_id=?', (ident,))
                             if state != 'queued' or row[0] != run_id]
        for word in payload.get('added', ()): word['meant'] = ''  # it may repeat a question about it
        return payload['unsaid']

    def forget_facts(self, fact_ids, readers, runs):
        """The memories fact_ids, which the runs readers have read, are deleted: their jobs go on without them, with every word of the
        user's. Returns what take_back() does."""
        found = []
        with runs.lock, self.lock, self.db:
            for ident, state, run_id, raw in self.db.execute(
                    "SELECT job_id,state,run_id,payload FROM personal_jobs WHERE json_valid(payload)").fetchall():
                payload = json.loads(raw)
                own = {row[0] for row in self.db.execute('SELECT run_id FROM personal_job_runs WHERE job_id=?', (ident,))}
                if readers.isdisjoint(own | {payload.get('resume_run_id')}): continue
                runs.drop_facts(self._unsay(payload, ident, state, run_id), fact_ids)
                self.db.execute('UPDATE personal_jobs SET payload=? WHERE job_id=?', (encode(payload), ident))
                found.append((self.get(ident), set(), state in ('running', 'waiting_user')))
        return found

    def _rename(self, kind, idents, title):
        for ident in idents:
            self.db.execute(f"UPDATE {'personal_jobs' if kind == 'job' else 'tasks'} SET title=? WHERE {kind}_id=?", (title, ident))
            self.db.execute('UPDATE personal_deliveries SET title=? WHERE canonical_task_id=?', (title, f'{kind}:{ident}'))

    def resume(self, ident, *, text='', meant='', said_in=None, shown=None, files=None, config=None, consent_epoch=None):
        if len(text) > 8000: raise ValueError('invalid_job_revision')
        with self.lock, self.db:
            row = self.db.execute('SELECT state,run_id,payload,previous_run_id FROM personal_jobs WHERE job_id=?', (ident,)).fetchone()
            if row is None: raise ValueError('unknown_job')
            if row[0] not in ('interrupted', 'failed', 'cancelled', 'waiting_user', 'succeeded', *DONE_BEFORE) or row[2] is None: raise ValueError('job_not_resumable')
            payload = json.loads(row[2])
            # A taken-back turn's words were blanked from what it dispatched: only the user's new words can go on.
            if not payload.get('user_request') and not text.strip(): raise ValueError('job_not_resumable')
            if text.strip(): _add(payload, text, meant, said_in, shown, files, self.clock())
            if config is not None: payload['config'] = config
            if consent_epoch is not None: payload['consent_epoch'] = consent_epoch
            previous = row[1]
            if row[0] in ('cancelled', 'interrupted') and not payload.get('engine'):
                # A revision stopped before claim() has no work of its own.
                last = self.db.execute("SELECT state FROM personal_job_events WHERE job_id=? AND state IN ('queued','running') "
                                       "ORDER BY seq DESC LIMIT 1", (ident,)).fetchone()
                if last == ('queued',): previous = row[3]
            payload['end_handled'] = bool(text.strip())  # without words of its own it is the end's own event that resumes it
            self.db.execute("UPDATE personal_jobs SET state='queued',previous_run_id=?,run_id=?,generation=generation+1,result=IIF(?,result,NULL),updated_at=? WHERE job_id=?",
                            (previous, 'bg-' + uuid.uuid4().hex, row[0] in ('succeeded', *DONE_BEFORE), self.clock(), ident))
            self.db.execute('UPDATE personal_jobs SET payload=? WHERE job_id=?', (encode(payload), ident))
            current = self.db.execute('SELECT run_id,generation,conversation_id FROM personal_jobs WHERE job_id=?', (ident,)).fetchone()
            self._remember_run(ident, current[0], current[1], current[2], payload, self.clock())
            self._event(ident, 'queued')
        return self.get(ident)

    def consent_from(self, epoch):
        """agentd starts: what the user takes back counts from epoch again, for the jobs in line too."""
        with self.lock, self.db:
            self.db.execute("UPDATE personal_jobs SET payload=json_set(payload,'$.consent_epoch',?) WHERE state='queued' AND instr(payload,'\"consent_epoch\"')", (epoch,))

    def retag_last_shutdown(self, reason, *, since):
        with self.lock, self.db:
            last = self.db.execute("SELECT COALESCE(MAX(at),0) FROM personal_job_events WHERE state!='interrupted'").fetchone()[0]
            for job_id, result in self.db.execute("SELECT job_id,result FROM personal_jobs WHERE state='interrupted' AND updated_at>=?",
                                                  (max(last, since),)).fetchall():
                if result and json.loads(result).get('reason') == 'shutdown':
                    self.db.execute('UPDATE personal_jobs SET result=? WHERE job_id=?', (encode({'reason': reason}), job_id))

    def pending_events(self):
        with self.lock:
            rows = self.db.execute('SELECT event_id,job_id,seq,state,at FROM personal_job_events WHERE delivered=0 ORDER BY at,rowid').fetchall()
        return [dict(zip(('event_id', 'job_id', 'seq', 'state', 'at'), row)) for row in rows]

    def acknowledged(self, event_id):
        with self.lock, self.db:
            self.db.execute('UPDATE personal_job_events SET delivered=1 WHERE event_id=?', (event_id,))



class JobCoordinator:
    def __init__(self, store, execute, cancel_runner, emit=lambda e: None, concurrency=4):
        self.store, self.execute, self.cancel_runner, self.emit = store, execute, cancel_runner, emit
        self.concurrency = concurrency
        self.lock = threading.RLock(); self.stopped = threading.Event()
        self.workers, self.cancels = [], {}
        self.asking = Counter()  # run id: its open approval cards

    def start(self):
        with self.lock:
            if not self.workers and not self.stopped.is_set():  # stopped, a job in line goes on at the next start
                for _ in range(self.concurrency): self._hire()
                # Coding work only begins on its worker, so it neither takes one of the others nor waits for it.
                self._hire(coding=True)
            self.store.notify()

    def _hire(self, coding=False):
        worker = threading.Thread(target=self._work, args=(coding,), name='personal-job', daemon=True)
        self.workers.append(worker)
        worker.start()

    @contextmanager
    def waiting(self, run_id):
        """While the run waits for the user's yes another job has its place."""
        with self.lock:
            lends = run_id in self.cancels and not self.stopped.is_set()
            if lends:
                self.asking[run_id] += 1
                if self.asking[run_id] == 1: self._hire()
        try: yield
        finally:
            if lends:
                with self.lock:
                    self.asking[run_id] -= 1
                    if not self.asking[run_id]: del self.asking[run_id]
                self.store.notify()

    def publish(self):
        """False when an event is left to send again."""
        held = set()
        with self.lock:
            for event in self.store.pending_events():
                if event['job_id'] in held: continue
                try: self.emit(event)
                except Exception as error:  # durable event remains pending for retry
                    LOG.info('job event not told yet: %s', type(error).__name__, extra=slip(error))
                    held.add(event['job_id'])
                else: self.store.acknowledged(event['event_id'])
        return not held

    def ended(self, job_id, run_id, state, value):
        """How a run that execute() left under way came out."""
        with self.lock:
            changed = self.store.settle(job_id, state, value, expected_run_id=run_id)
        self.publish()
        return changed

    def _work(self, coding):
        unsettled = None  # a claimed job whose end is not written yet
        while not self.stopped.is_set():
            try:
                if unsettled:
                    self.store.settle(unsettled['job_id'], 'interrupted', {'reason': 'process_restarted'},
                                      expected_run_id=unsettled['run_id'])
                    unsettled = None
                seen = self.store.revision
                published = self.publish()
                with self.lock:
                    if not coding and len(self.workers) > 1 + self.concurrency + len(self.asking):
                        return self.workers.remove(threading.current_thread())  # the run whose place it had goes on
                    job = self.store.claim(coding) if not self.stopped.is_set() else None
                    if job:
                        cancel = threading.Event(); self.cancels[job['run_id']] = (job['job_id'], cancel)
                if job is None:
                    with self.store.changed:
                        if self.store.revision == seen and not self.stopped.is_set():
                            self.store.changed.wait(None if published else PUBLISH_RETRY)
                    continue
                unsettled = job
                try:
                    try:
                        value = self.execute(job, cancel)  # None: it goes on, and ended() tells its end
                        state = value and value.pop('job_state')
                    except Exception as exc:
                        # Exception messages can contain user material or credentials.
                        state, value = 'failed', {'error': type(exc).__name__, 'reason': None}
                        LOG.error('job %s failed: %s at %s', job['job_id'], type(exc).__name__, ' < '.join(
                            f'{Path(f.filename).name}:{f.lineno} {f.name}' for f in reversed(traceback.extract_tb(exc.__traceback__))),
                            extra=fault(exc, stage='job'))
                        with self.store.lock: self.store.db.rollback()
                        self.stopped.wait(.25)
                    if state:
                        with self.lock:
                            self.store.settle(job['job_id'], state, value, expected_run_id=job['run_id'])
                    unsettled = None
                finally:
                    with self.lock: self.cancels.pop(job['run_id'], None)
                self.publish()
            except Exception:
                LOG.exception('job worker step failed')
                with self.store.lock: self.store.db.rollback()
                self.stopped.wait(.25)

    def cancel(self, ident, reason='user_cancelled', *, interrupted=False, run_id=None, generation=None):
        with self.lock, self.store.lock:
            changed = self.store.settle(ident, 'interrupted' if interrupted else 'cancelled', {'reason': reason},
                from_states=('queued', 'running', 'waiting_user') if run_id is not None else ('running',) if reason in PAUSES else ('queued', 'running', 'interrupted', 'waiting_user'),
                expected_run_id=run_id, expected_generation=generation)
            for active_run, (job_id, cancel) in self.cancels.items():
                if job_id == ident and (run_id is None or changed and active_run == run_id):
                    # The reason and outcome before the event the worker waits on.
                    cancel.reason, cancel.interrupted = reason, interrupted
                    cancel.set()
            stopped = self.store.get(ident, private=True) if changed else None
        if stopped: self.cancel_runner(stopped)  # as it was stopped: it can have been resumed or deleted since
        self.publish(); self.store.notify()
        return changed

    def cancel_all(self, reason, made_from=()):
        """made_from: runs whose words go; unless it is a pause, a coding engine's work ends only when its run is among them."""
        for job in self.store.list(states=('queued', 'running', 'interrupted', 'waiting_user'), limit=None, private=True):
            if reason in PAUSES:
                if job['state'] in ('queued', 'waiting_user'): continue
            elif (job['payload'] or {}).get('engine') and job['run_id'] not in made_from: continue
            self.cancel(job['job_id'], reason, interrupted=reason in PAUSES)

    def pause(self, reason):
        """Nothing more begins, and what runs is stopped for one of PAUSES."""
        with self.lock:
            if self.stopped.is_set(): return
            self.stopped.set(); self.store.notify()
        self.cancel_all(reason)

    def close(self, reason='shutdown'):
        self.pause(reason)
        until = time.monotonic() + 3
        for worker in self.workers.copy(): worker.join(max(0, until - time.monotonic()))
