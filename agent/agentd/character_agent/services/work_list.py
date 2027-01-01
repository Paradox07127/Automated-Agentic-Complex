"""Her work as one list: background jobs, what Claude Code and Codex do for her among them, the chat turns that wrote a file or used the
desktop, the coding sessions the user began here, and the tasks and deliveries of chats an earlier version wrote. The words and the stop
a piece takes, and the `work` event that tells it changed.

Each store is read under its own lock alone, one after the other: some callers hold SessionManager's or the run store's."""
import base64
import json
from itertools import islice, takewhile
from pathlib import Path

from brain.egress import redact
from brain.markers import unmarked
from character_agent.runtime import undone
from character_agent.services.interactions import asked_text, said_before
from character_agent.services.jobs import DONE_BEFORE, adopter, job_record
from infra import plugins

OPEN = ('waiting', 'running', 'queued')
STATES = {'waiting_user': 'waiting', 'running': 'running', 'queued': 'queued',
          **dict.fromkeys(('succeeded', 'completed', *DONE_BEFORE), 'done'), 'failed': 'failed',
          **dict.fromkeys(('cancelled', 'interrupted'), 'stopped')}
SESSION_STATES = {**dict.fromkeys(('accepted', 'thinking', 'running', 'running_tool', 'subagent'), 'running'),
                  **dict.fromkeys(('awaiting_approval', 'awaiting_input'), 'waiting'), **dict.fromkeys(('done', 'idle'), 'done'), 'error': 'failed',
                  'interrupted': 'stopped'}
CLOSED = 'state NOT IN (' + ','.join(repr(state) for state, shown in STATES.items() if shown in OPEN) + ')'
SUMMARY = 4000  # characters
LISTED = 50  # pieces her model reads
AMONG = ' IN (SELECT value FROM json_each(?))'
# An earlier version kept a task of a job's own files too, named after the run that began it.
ROWS = f"""SELECT closed,-(CASE WHEN closed THEN updated_at ELSE created_at END) AS place,id,kind FROM (
    SELECT 'job' AS kind,job_id AS id,{CLOSED} AS closed,created_at,updated_at,conversation_id AS conversation FROM personal_jobs
    UNION ALL
    SELECT 'task',task_id,{CLOSED},created_at,updated_at,NULL FROM tasks
    WHERE substr(task_id,11) NOT IN (SELECT run_id FROM personal_job_runs))"""
OF_CHATS = "run_id NOT GLOB 'bg-*'"
# In the run store: the turns of one piece have its id as their task_id, and the last of them tells its state.
CHATS = f"""SELECT closed,-(CASE WHEN closed THEN ended_at ELSE began END) AS place,id,'chat' AS kind FROM (
    SELECT id,{CLOSED} AS closed,ended_at,began,conversation_id AS conversation FROM character_runs JOIN (
        SELECT task_id AS id,MAX(rowid) AS last,MIN(started_at) AS began FROM character_runs WHERE task_id IS NOT NULL AND {OF_CHATS} GROUP BY task_id)
    ON character_runs.rowid=last)"""


class WorkError(ValueError):
    def __init__(self, code, status=409):
        super().__init__(code)
        self.code, self.status = code, status


def read_cursor(cursor, scope):
    """The key write_cursor() put in the cursor of the same list; None without one."""
    if not cursor: return None
    try:
        value = json.loads(base64.urlsafe_b64decode(cursor.encode()))
        key = value['after']
        if value['v'] != 1 or value['scope'] != scope or not isinstance(key, list) or len(key) != 3 \
                or key[0] not in (0, 1) or not isinstance(key[1], (int, float)) or not isinstance(key[2], str):
            raise ValueError()
        return key[0], float(key[1]), key[2]
    except (KeyError, TypeError, ValueError, OverflowError):
        raise WorkError('invalid_cursor', 400) from None


def write_cursor(scope, key):
    return base64.urlsafe_b64encode(json.dumps({'v': 1, 'scope': scope, 'after': key}, separators=(',', ':')).encode()).decode()


def _read(store, sql, *args):
    """store: what has the database and its lock. A list among args is one for AMONG."""
    with store.lock:
        return store.db.execute(sql, [json.dumps(arg) if isinstance(arg, list) else arg for arg in args]).fetchall()


def rows(server, *, after=None, ident=None, conversation_id=None, sessions=True, hers=True, size=LISTED + 1):
    """The pieces in the order of the list, read from the stores size at a time; after: the key of the last one had.
    sessions: with those the user began; hers: with all else."""
    of_id = ([], []) if ident is None else (['id=?'], [ident])
    of_chat, of_store = ([], []), ([], [])
    if conversation_id is not None:
        if not hers: return
        tasks = [row[0] for row in _read(server.runs,
            'SELECT task_id FROM character_runs r WHERE task_id IS NOT NULL AND conversation_id=? AND rowid='
            '(SELECT rowid FROM character_runs WHERE task_id=r.task_id ORDER BY started_at DESC,rowid DESC LIMIT 1)', conversation_id)]
        of_chat = ['conversation=?'], [conversation_id]
        of_store = ["(conversation=? OR kind='task' AND id" + AMONG + ')'], [conversation_id, tasks]
    own = sorted(_own_sessions(server, ident), key=lambda row: row['key']) if sessions and conversation_id is None else []
    while True:
        found = []
        for store, select, (where, args) in ((server.memory, ROWS, of_store), (server.runs, CHATS, of_chat)) if hers else ():
            page = of_id[0] + where + (['(closed,place,id)>(?,?,?)'] if after else [])
            found += map(tuple, _read(store, select + (' WHERE ' + ' AND '.join(page) if page else '') + ' ORDER BY closed,place,id LIMIT ?',
                                      *of_id[1], *args, *(after or ()), size))
        found.sort()
        end = found[size - 1][:3] if len(found) >= size else None
        if end: found = [row for row in found if row[:3] <= end]  # a task and its chat turn, of one key, stay together
        yield from sorted(_pieces(server, found) + [row for row in own if (not after or row['key'] > tuple(after)) and (not end or row['key'] <= end)],
                          key=lambda row: row['key'])
        if end is None: return
        after = end


def _own_sessions(server, ident):
    """Those without a job: the user began them, or their job went with its conversation."""
    if server.sessions is None: return []
    idents = _read(server.memory, 'SELECT session_id FROM own_sessions WHERE (origin IS NULL OR origin NOT IN (SELECT job_id FROM personal_jobs))'
                   + (' AND session_id=?' if ident is not None else ''), *([ident] if ident is not None else []))
    found = []
    for session in filter(None, (server.sessions.sessions.get(row[0]) for row in idents)):
        state = SESSION_STATES[session.state]
        closed = state not in OPEN
        found.append(_piece((int(closed), -(session.updated_at if closed else session.started_at), session.session_id), 'session',
                            title=session.title, stored=session.state, state=state, created_at=session.started_at, at=session.updated_at,
                            started_at=session.started_at, engine=session.target, session_id=session.session_id, cwd=session.cwd,
                            once=session.origin is None))
    return found


def _piece(key, kind, **values):
    """runs: those of its run_id, oldest first; attempts: all of its runs, the last first, then the chat turn a job took over from; run: the row of its last one.
    once: a coding engine works without a lasting yes to its folder, by the user's own hand or their yes to this work alone."""
    return {'key': key, 'id': key[2], 'kind': kind, 'engine': None, 'session_id': None, 'cwd': None, 'conversation_id': None,
            'character_id': None, 'scope_id': None, 'result': {}, 'runs': [], 'attempts': [], 'run': None, 'started_at': None, 'once': None, **values}


def _pieces(server, keys):
    """What the stores hold of these keys of ROWS and CHATS, without the chat turns a job goes on with."""
    if not keys: return []
    store, runs, made = server.memory, {}, []
    by_kind = {kind: [key[2] for key in keys if key[3] == kind] for kind in ('job', 'task', 'chat')}
    chats = by_kind['task'] + by_kind['chat']
    jobs = {job['job_id']: job for job in (job_record(row, private=True) for row in _read(
        store, 'SELECT * FROM personal_jobs WHERE job_id' + AMONG, by_kind['job']))}
    tasks = {row[0]: dict(zip(('title', 'stored', 'created_at', 'at', 'result'), (*row[1:5], json.loads(row[5] or '{}')))) for row in _read(
        store, 'SELECT task_id,title,state,created_at,updated_at,result_json FROM tasks WHERE task_id' + AMONG, chats)}
    attempts, of_task, goals, begun, sessions, taken = {}, {}, {}, {}, {}, set()
    for job_id, run_id in _read(store, 'SELECT job_id,run_id FROM personal_job_runs WHERE job_id' + AMONG + ' ORDER BY generation DESC', by_kind['job']):
        attempts.setdefault(job_id, []).append(run_id)
    columns = 'SELECT run_id,task_id,conversation_id,character_id,scope_id,state,result,started_at,ended_at FROM character_runs WHERE '
    if jobs:
        runs = {row['run_id']: row for row in _read(server.runs, columns + 'run_id' + AMONG, [
            run_id for job in jobs.values() for run_id in (job['run_id'], (job['payload'] or {}).get('resume_run_id')) if run_id])}
        begun = dict(_read(store, "SELECT job_id,MAX(at) FROM personal_job_events WHERE state='running' AND job_id" + AMONG + ' GROUP BY job_id',
                           list(jobs)))
        sessions = dict(_read(store, 'SELECT origin,session_id FROM own_sessions WHERE origin' + AMONG, list(jobs)))
    if chats:
        for row in _read(server.runs, columns + OF_CHATS + ' AND task_id' + AMONG + ' ORDER BY rowid', chats):
            of_task.setdefault(row['task_id'], []).append(row)
        goals = dict(_read(server.runs, "SELECT run_id,json_extract(data,'$.goal') FROM character_checkpoints WHERE run_id" + AMONG,
                           [own[-1]['run_id'] for own in of_task.values()]))
        adopters = {adopter(run['run_id']): run['run_id'] for own in of_task.values() for run in own}
        taken = {adopters[row[0]] for row in _read(store, 'SELECT job_id FROM personal_jobs WHERE job_id' + AMONG, list(adopters))}
        if tasks.keys() & set(chats):  # an earlier version named the turn a job goes on with in its payload alone
            taken |= {value for row in _read(store, "SELECT json_extract(payload,'$.resume_run_id'),json_extract(result,'$.task_id') "
                                             "FROM personal_jobs WHERE instr(payload,'\"resume_run_id\"')") for value in row}
    for *key, kind in keys:
        key = tuple(key)
        if kind == 'job':
            if (job := jobs.get(key[2])) is None: continue  # deleted meanwhile
            payload, run, result = job['payload'] or {}, runs.get(job['run_id']), job['result'] or {}
            engine = payload.get('engine')
            tried = attempts.get(job['job_id'], [job['run_id']]) + [run_id for run_id in (payload.get('resume_run_id'),) if run_id in runs]
            made.append(_piece(key, kind, engine=engine, session_id=sessions.get(job['job_id']), cwd=payload.get('folder'), once=payload.get('once'),
                               title=job['title'], stored=job['state'], state=STATES[job['state']], created_at=job['created_at'],
                               at=job['updated_at'], conversation_id=job['conversation_id'], character_id=payload.get('character_id'),
                               scope_id=payload.get('scope_id'), result=result, runs=[job['run_id']], attempts=[] if engine else tried, run=run,
                               started_at=begun.get(job['job_id']) if engine else run and run['started_at']))
            continue
        task = tasks.get(key[2])
        shared = task and {**task, 'state': STATES[task['stored']]}
        own = of_task.get(key[2], [])
        idents, last = [run['run_id'] for run in own], own[-1] if own else None
        if taken & {key[2], key[2].removeprefix('character-'), *idents}: continue
        # An earlier version's row tells how its work ended, and nothing once a turn went on with it.
        old = task and shared['state'] not in OPEN and (last is None or last['started_at'] <= task['at'])
        if not (last or old) or bool(old) != (kind == 'task'): continue
        if not old:
            result = json.loads(last['result'] or 'null') or {}
            shared = dict(title=redact(goals.get(last['run_id']) or '', contacts=False)[0][:200], stored=last['state'], created_at=own[0]['started_at'],
                          state='failed' if result.get('ok') is False else STATES[last['state']], at=last['ended_at'] or last['started_at'],
                          result={**result, 'reason': result.get('error')})
        made.append(_piece(key, 'task', runs=idents, attempts=idents[::-1], run=last, **(dict(
            conversation_id=last['conversation_id'], character_id=last['character_id'], scope_id=last['scope_id'],
            started_at=last['started_at']) if last else {}), **shared))
    return made


def _wait_for_a_card(server, found):
    """Running work that waits for the user's yes waits."""
    running = [row for row in found if row['state'] == 'running']
    # The broker asks the run store under its own lock, and the end of a run is told under the run store's.
    asking = {card['work']['run_id'] if card['work'] else (card['source'], card['session_id']) for card in server.broker.pending()} if running else ()
    for row in running:
        session = row['session_id'] and server.sessions and server.sessions.sessions.get(row['session_id'])
        # A hook of Claude Code asks under the CLI's own session id.
        if asking & set(row['runs']) or session and (session.state == 'awaiting_approval' or asking & {
                (row['engine'], session.session_id), (row['engine'], session.native_id)}):
            row['state'] = 'waiting'
    return found


def page(server, *, cursor=None, limit=50, conversation_id=None):
    if not 1 <= limit <= 100: raise WorkError('invalid_limit', 400)
    scope = ['work', conversation_id]
    after = read_cursor(cursor, scope)
    found = list(islice(rows(server, after=after, conversation_id=conversation_id, hers=plugins.on('personal_agent'), size=limit + 1), limit + 1))
    return {'work': _items(server, _wait_for_a_card(server, found[:limit])),
            'next_cursor': write_cursor(scope, found[limit - 1]['key']) if len(found) > limit else None}


def run_files(server, run_ids, of_jobs=()):
    """{run id: its files}, without those of a run whose words, or whose folder, the user took back. Of a run kept no longer only
    an earlier version's delivery tells that, or its job (of_jobs: the runs whose job tells it was not)."""
    workspace = server.character_agent.workspace
    if workspace is None or not run_ids: return {}
    delivered = dict(_read(server.memory, 'SELECT run_id,redacted FROM personal_deliveries WHERE run_id' + AMONG, list(run_ids)))
    known = {row[0] for row in _read(server.runs, 'SELECT run_id FROM character_runs WHERE run_id' + AMONG, list(run_ids))}
    with server.runs.lock:
        kept = [run_id for run_id in run_ids if run_id not in server.runs._redacted_runs and not 
                delivered.get(run_id, run_id not in known and run_id not in of_jobs)]
    return workspace.written(kept)


def _files(row, written):
    """Those of its last run, or of the last one that wrote any."""
    return next((written[run_id] for run_id in row['attempts'] if run_id in written), [])


def _items(server, found):
    """The rows as GET /work gives them."""
    if not found: return []
    attempts = [run_id for row in found for run_id in row['attempts']]
    delivered = {row[0]: (row[1], json.loads(row[2])) for row in _read(
        server.memory, 'SELECT run_id,redacted,payload FROM personal_deliveries WHERE run_id' + AMONG, attempts)}
    opened = {file.get('artifact_id') for _, payload in delivered.values() for file in payload.get('artifacts', ()) if file.get('opened_at')}
    opened.update(row[0] for row in _read(server.runs, "SELECT value FROM character_runs,json_each(NULLIF(result,'null'),'$.opened') WHERE run_id" + AMONG, attempts))
    written = run_files(server, attempts, {run_id for row in found if row['kind'] == 'job' and row['title'] for run_id in row['attempts']})
    hidden, revoked, made = server._session_rules(), _revoked_scopes(server), []
    for row in found:
        last, ended = row['attempts'][0] if row['attempts'] else None, row['state'] not in OPEN
        redacted, payload = delivered.get(last, (False, {}))
        with server.runs.lock:
            # A run kept no longer leaves its blank title.
            taken_back = ended and not row['title'] and row['run'] is None and row['kind'] != 'session' or \
                not server.runs._redacted_runs.isdisjoint(row['attempts']) and server.runs.continues_taken_back(last)
        withdrawn = bool(taken_back or redacted or row['scope_id'] in revoked or _folder_revoked(server, row, revoked))
        secret, summary, active = False, '', None
        if row['engine']:
            session = server.sessions and server.sessions.sessions.get(row['session_id'])
            secret = hidden({'source': row['engine'], 'cwd': row['cwd'], 'session_id': session and session.native_id or row['session_id'] or ''})
            active = session and session.busy and session.run
        elif not ended and row['kind'] == 'job':
            runtime = server.character_agent._background_runtimes.get(last, (None, None))[1]
            active = runtime and runtime.active
        if ended and not withdrawn and not secret:
            summary = _handed_in(server, row, payload)
        made.append({'id': row['id'], 'title': '' if taken_back else row['title'], 'state': row['state'], 'reason': _reason(row),
                     **({'waiting_for_agents': active.waiting_for_agents} if active and active.waiting_for_agents and not ended else {}),
                     'engine': row['engine'], 'folder': None if secret else row['cwd'], 'session_id': row['session_id'],
                     'conversation_id': row['conversation_id'], 'run_id': last, 'created_at': row['created_at'], 'started_at': row['started_at'],
                     'ended_at': row['at'] if ended else None, 'summary': summary, 'withdrawn': withdrawn,
                     'files_missing': not withdrawn and bool((row['result'].get('validation') or {}).get('missing')),
                     'files': [] if withdrawn else [{key: file[key] for key in ('run_id', 'path', 'absolute_path', 'version')} | {
                         'opened': file['artifact_id'] in opened} for file in _files(row, written)]})
    return made


def _reason(row):
    if row['state'] not in ('stopped', 'failed'): return None
    return row['result'].get('reason') or ('restart' if row['stored'] == 'interrupted' else None)


def _handed_in(server, row, payload):
    if row['kind'] == 'session':
        said = _read(server.memory, "SELECT text FROM own_session_lines WHERE session_id=? AND role IN ('agent','error') ORDER BY seq DESC LIMIT 1",
                     row['session_id'])
        return said[0][0][:SUMMARY] if said else ''
    said = row['result'].get('reply') if row['kind'] == 'job' else payload.get('summary') or row['run'] and '\n\n'.join(filter(None, (
        *undone(row['result'], server.word_language()), server.runs.answer(row['run']['run_id']))))
    return unmarked((said or '')[:SUMMARY])


def item(server, ident):
    """The piece as GET /work gives it, None once it is gone."""
    return next(iter(_items(server, list(rows(server, ident=ident, size=2)))), None)


def ended_since(server, at):
    """What she did herself and brought to an end from then on, for the desktop's cards."""
    ended = [row for row in takewhile(lambda row: row['at'] >= at, rows(server, after=(1, float('-inf'), ''), sessions=False))
             if row['state'] in ('done', 'failed') and (row['run'] or row['engine'])]
    return [{**work, 'kind': row['kind'], 'run_id': row['runs'][-1]} for row, work in zip(ended, _items(server, ended))]


def _opening(controller, work, run_id, started_at):
    """What the run said before its first tool: how it understood the work. None without a tool, as the words are then the result,
    and once the user added words to the run, which may correct it."""
    said = _read(controller.store, "SELECT text FROM character_run_items i WHERE run_id=? AND kind='assistant_text' AND status='completed' AND seq<"
                 "(SELECT MIN(seq) FROM character_run_items WHERE run_id=i.run_id AND kind='tool_call') ORDER BY seq", run_id)
    if _read(controller.server.memory, "SELECT 1 FROM personal_jobs,json_each(payload,'$.added') WHERE job_id=? AND json_extract(value,'$.at')>=?",
             work['id'], started_at): return None
    return '\n\n'.join(filter(None, (unmarked(text) for text, in said))) or None


def steps(controller, work):
    """What the page of a piece shows beyond its row; none of the plan or failure of a run whose words were taken back."""
    store = controller.store
    if work['kind'] in ('question', 'session'): return {'run_ids': work['runs'], 'opening': None, 'steps': [], 'failed': None}
    runs = _read(store, 'SELECT run_id,state,result,started_at FROM character_runs WHERE run_id' + AMONG + ' ORDER BY rowid DESC', work['attempts'])
    plan, opening, failed = [], None, None
    if runs and not store.continues_taken_back(runs[0]['run_id']):
        plan = _read(store, 'SELECT steps FROM character_run_items JOIN character_runs USING(run_id) WHERE run_id' + AMONG +
                     " AND kind='plan' AND steps IS NOT NULL ORDER BY character_runs.rowid DESC,updated_at DESC LIMIT 1", work['attempts'])
        if work['kind'] == 'job' and work['scope_id'] not in _revoked_scopes(controller.server):
            opening = _opening(controller, work, runs[0]['run_id'], runs[0]['started_at'])
        result = json.loads(runs[0]['result'] or 'null')
        if runs[0]['state'] == 'failed' and result: failed = {'error': result.get('error'), 'failure': result.get('failure')}
    if work['kind'] == 'job' and work['state'] == 'failed' and work['run'] is None and work['result'].get('error'):
        failed = {'error': work['result']['error'], 'failure': None}  # it ended before its run began
    return {'run_ids': [run['run_id'] for run in runs], 'opening': opening, 'steps': json.loads(plan[0][0]) if plan else [], 'failed': failed}


def _revoked_scopes(server):
    """{scope id: its folders} of those the user took back."""
    workspace = server.character_agent.workspace
    return {ident: [root['path'] for root in json.loads(data)['roots']] for ident, data in _read(
        workspace, 'SELECT id,data FROM scopes WHERE revoked')} if workspace else {}


def _folder_revoked(server, row, revoked):
    """Whether a coding engine worked by the user's yes to its folder, which they took back; a yes to the work alone stays."""
    return row['engine'] and not row['once'] \
        and any(Path(row['cwd']).is_relative_to(root) for roots in revoked.values() for root in roots) \
        and server.character_agent.workspace.folder_scope(row['cwd'], moded=True) is None


def works(controller, work_id=None, *, everyone=False):
    """Her jobs, her coding sessions and the file tasks of a chat, the open ones first, then the last changed.
    card: the approval one waits for; question: her question one waits for, a piece of its own ('question') when the chat turn that
    asked it had no task. everyone: with another character's, those the user took back and the sessions the user began, these alone while her tasks are off."""
    server = controller.server
    cards = {card['run_id']: card for card in controller.approvals.pending(None if everyone else server.character)}
    tasks_on = not everyone or plugins.on('personal_agent')
    questions = {row['run_id']: row for row in controller.interactions.list() if tasks_on and (everyone or row['data']['character_id'] == server.character)}
    hers = (row for row in rows(server, ident=work_id, sessions=everyone, hers=tasks_on) if everyone or row['title'] and
            (row['kind'] != 'task' or row['runs']) and (row['kind'] != 'job' or controller.jobs) and
            (row['kind'] == 'job' or row['character_id'] in (None, server.character)))
    found = _wait_for_a_card(server, list(islice(hers, LISTED)))
    for work in found:
        work['card'] = next((cards[run_id] for run_id in work['runs'] if run_id in cards), None)
        if work['card']: work['state'] = 'waiting'
        work['question'] = next((questions.pop(run_id) for run_id in work['runs'] if run_id in questions), None)
    for run_id, row in questions.items():
        if work_id in (None, run_id) and not row['data']['job_id'] and not (controller.store.get(run_id) or {}).get('task_id'):
            found.append({**_piece((0, -row['created_at'], run_id), 'question', state='waiting', at=row['created_at'], runs=[run_id],
                                   title=' / '.join(question['question'] for question in row['data']['questions']),
                                   conversation_id=row['conversation_id'], character_id=row['data']['character_id']), 'card': None, 'question': row})
    return sorted(found, key=lambda work: (work['state'] not in OPEN, -work['at']))


def stop(controller, work):
    """Ends open work: a job, a chat turn or a coding session. Whether that ended it."""
    c = controller
    if work['kind'] == 'job':
        return c.jobs.cancel(work['id'])
    if work['kind'] == 'task':
        return c.cancel_task(work['id'])
    if work['kind'] == 'question':
        return c.cancel_run(work['id'], c.store.get(work['id'])['generation'])[0] == 202
    return c.server.sessions.interrupt(work['session_id']) == 'interrupted'


def send(controller, work, said, meant='', *, said_in=None, shown=None, files=None, **submit):
    """The user's words into work, whatever it does now: (a key of services.work.SENT, the id of the work that has them). They answer
    her question, never an approval card. said_in: the chat turn that heard them, which goes on itself with an answer no task can take
    ('here'); None: they were typed at the work. shown: as in Message. files: those it must write from now on; None: as before.
    submit: how a job begins that goes on with the task of a chat."""
    c, server = controller, controller.server
    if work['kind'] == 'job':
        return c.job_runner.send(work['id'], said, meant, said_in=said_in, shown=shown, files=files), work['id']
    if work['kind'] == 'session':
        if not work['once']: c.job_runner.may_work_in(work['cwd'], server.sessions.sessions[work['session_id']].mode)
        with server._announce_lock:  # before the turn starts, so its own end is not forgotten
            server._ended.pop(work['session_id'], None)
        sent = server.sessions.message(work['session_id'], server.egress.without_keys('\n'.join(filter(None, (said, meant)))))
        if sent not in ('started', 'joined'): raise ValueError(sent if sent == 'archived' else 'session_' + sent)
        return 'resumed' if sent == 'started' else sent, work['id']
    asked = work['question']
    if not asked and work['stored'] == 'running':
        return c.job_runner.join_chat(work['runs'], '\n'.join(filter(None, (said, meant)))), work['id']
    if not work['title']: raise ValueError('job_not_resumable')
    if asked:
        if c.interactions.claim(asked['request_id'], 'pending') is None: raise ValueError('already_answered')
        meant = '\n'.join(filter(None, (meant, said_before(asked), asked_text(asked))))
    elif any(card['run_id'] in work['runs'] for card in c.interactions.held(resuming=True)): raise ValueError('already_answered')
    try:
        if asked and c.resumable(asked['run_id']) is None:
            if said_in is None: raise ValueError('checkpoint_missing')
            c.end_lost_task(asked['run_id'])
            sent, ident = 'here', work['id']
        else:
            job = c.job_runner.adopt_task(work, said, meant or said, source_run_id=said_in, shown=shown, named_files=files or (),
                                          own_words=said_in is None, **submit)
            sent, ident = 'answered' if asked else 'resumed', job['job_id']
            server.feed.publish('work', {'id': work['id'], 'state': None, 'run_id': None, 'conversation_id': work['conversation_id']})
    except ValueError as error:
        if asked: c.interactions.give_back(asked['request_id'], 'resuming', getattr(error, 'code', str(error)))
        raise
    if asked: c.interactions.settle(asked['request_id'])
    return sent, ident


def opened(controller, work, path):
    """The user opened one of its files."""
    file = next((file for file in _files(work, run_files(
        controller.server, work['attempts'], work['attempts'] if work['title'] else ())) if file['path'] == path), None)
    if file is None: raise WorkError('unknown_artifact', 404)
    controller.store.opened(file['run_id'], file['artifact_id'])


def changed(server, ident):
    """Tells what a piece of work is now, its state null once it is gone. Call it with neither the shared store's lock nor the broker's."""
    row = next(rows(server, ident=ident, size=2), None)
    if row: _wait_for_a_card(server, [row])
    server.feed.publish('work', {'id': ident, 'state': row and row['state'], 'run_id': row and next(iter(row['attempts']), None),
                                 'conversation_id': row and row['conversation_id']})


def session_changed(server, session):
    """What a coding session waits for changed, or the state of one without a job."""
    [has_job] = _read(server.memory, 'SELECT EXISTS (SELECT 1 FROM personal_jobs WHERE job_id=?)', session.origin)
    changed(server, session.origin if has_job[0] else session.session_id)


def many_changed(server):
    """Tells that any of the work may have been taken back or deleted: one event, as the feed keeps only the last few hundred."""
    server.feed.publish('work', dict.fromkeys(('id', 'state', 'run_id', 'conversation_id')))
