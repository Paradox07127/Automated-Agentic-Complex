import json

from character_agent.services.jobs import JobStore
from character_agent.services.knowledge import DERIVED, GIVEN


def forget_extractions(server, conversation_id):
    """Conversations.delete holds both locks and still knows which turns and jobs belong to the conversation."""
    db = server.history.db
    sources = {f"history:{turn or ident}" for ident, turn in db.execute(
        "SELECT h.id,h.turn_id FROM history_turns h JOIN conversation_turns t USING(event_id) WHERE t.conversation_id=?",
        (conversation_id,))}
    sources.update(f"job:{job}" for job, in db.execute("SELECT job_id FROM personal_jobs WHERE conversation_id=?", (conversation_id,)))
    if sources:
        server.runs.redact_extractions(sources)


def revoke_deliveries(memory, run_ids=(), scope_id=None):
    """What an earlier version kept of the results of these runs, or of the work in a folder, goes."""
    with memory.lock:
        found = [row[0] for row in memory.db.execute(
            'SELECT delivery_id FROM personal_deliveries WHERE NOT redacted AND (scope_id=? OR run_id IN (SELECT value FROM json_each(?)))',
            (scope_id, json.dumps(list(run_ids))))]
        memory.db.executemany("UPDATE personal_deliveries SET title='',payload='{}',redacted=1,revision=revision+1 WHERE delivery_id=?",
                              [(ident,) for ident in found])
        memory.db.commit()


def stop_readers(server, found, reason, jobs, *, interrupted=True):
    """End the jobs of found, from JobStore.take_back(), whose run has read a word it took back, and drop the lines she has
    written and not said; returns those runs.
    Call it with no store lock held. jobs: as in blank_runs()."""
    if server.thoughts is not None:
        server.thoughts.unword()
    stopped = set()
    for job, _, read in found:
        if not read: continue
        if jobs is None:
            JobStore(server.memory).settle(job['job_id'], 'interrupted' if interrupted else 'cancelled', {'reason': reason}, from_states=('waiting_user',))
        else:
            jobs.cancel(job['job_id'], reason, interrupted=interrupted, run_id=job['run_id'], generation=job['generation'])
        stopped.add(job['run_id'])
    return stopped


def seen_runs(server, kinds, since):
    """The runs that were given one of kinds and, unless since is None, those that were given or read anything seen. since: only those under way or ended later."""
    given = server.runs_that_read(kinds) - {None}
    if since is None:
        return given
    earlier = {run_id for run_id in given if (run := server.runs.get(run_id)) and run['ended_at'] is not None and run['ended_at'] < since}
    return server.runs.readers((*DERIVED, GIVEN), since=since) | given - earlier


def blank_runs(server, run_ids, reason, *, jobs=None, interrupted=False, screen=False):
    """The words of these runs and of those that go on from them go, from the jobs, tasks and reports they made too. jobs: the
    coordinator, None while no background work runs. screen: as in redact_items(). Returns all those runs, with the runs of jobs they sent."""
    run_ids, quoted, dispatched = run_ids | server.runs.continuations(run_ids), [], set()
    memory = server.memory
    store = jobs.store if jobs else JobStore(memory)
    with store.lock:
        attempts = {}
        for job_id, run_id in store.db.execute('SELECT job_id,run_id FROM personal_job_runs'):
            attempts.setdefault(job_id, set()).add(run_id)
    for job in store.list(limit=None, private=True):
        runs = attempts.get(job['job_id'], set()) | {job['run_id'], job['previous_run_id']}
        sent = bool({job['source_turn_id'], (job['payload'] or {}).get('source_run_id')} & run_ids)
        if runs & run_ids or sent:
            quoted.append((job, runs - {None}, sent))
    if jobs is None:
        # Back on, the worker would take a queued one up with no instructions.
        for job, _, _ in quoted:
            store.settle(job['job_id'], 'interrupted' if interrupted else 'cancelled', {'reason': reason},
                         from_states=('queued', 'running', 'waiting_user') + (() if interrupted else ('interrupted',)))
    with store.lock:
        for job, runs, sent in quoted:
            store.db.execute("UPDATE personal_jobs SET title='',result=json_remove(json_set(result,'$.reply',''),'$.validation.missing') "
                             "WHERE job_id=?", (job['job_id'],))
            if sent:
                store.db.execute("UPDATE personal_jobs SET payload=json_set(payload,'$.instruction','','$.user_request','','$.shown','','$.added',json('[]'),"
                                 "'$.named_files',json('[]')) "
                                 "WHERE job_id=?", (job['job_id'],))
                dispatched |= runs
        store.db.commit()
    with server.runs.lock, store.lock, store.db:
        found = store.take_back(run_ids, server.runs)
    renamed = {task_id for _, own, _ in found for task_id in own}
    stopped = stop_readers(server, found, reason, jobs, interrupted=interrupted)
    server.runs.redact_items(stopped, checkpoints=False)  # the job goes on from there, without the words
    owned = run_ids.union(*(runs for _, runs, _ in quoted))
    with server.runs.lock:
        task_ids = {task_id for run_id, task_id in server.runs.db.execute(
            'SELECT run_id,task_id FROM character_runs WHERE task_id IS NOT NULL') if run_id in owned}
    task_ids.update((job['result'] or {}).get('task_id') for job, _, _ in quoted)
    task_ids.discard(None)
    with memory.lock:
        memory.db.executemany("UPDATE tasks SET title='' WHERE task_id=?", [(task_id,) for task_id in task_ids])
        memory.db.executemany("UPDATE personal_deliveries SET title='' WHERE canonical_task_id=?",
            [('job:' + job['job_id'],) for job, _, _ in quoted] + [('task:' + task_id,) for task_id in task_ids])
        memory.db.commit()
    revoke_deliveries(memory, run_ids | dispatched)
    server.stack_view.forget_runs(owned)
    jobs_of = {job['job_id'] for job, *_ in (*quoted, *found)}
    server.worklog.forget_days({'task-role-' + ident for ident in (*task_ids, *renamed, *jobs_of)}.__contains__)
    server.runs.redact_items(run_ids | dispatched, screen=screen)
    return run_ids | dispatched
