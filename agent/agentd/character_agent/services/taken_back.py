from character_agent.services.deliveries import DeliveryService
from character_agent.services.jobs import JobStore


def blank_titles(server, run_ids, reason, *, jobs=None, interrupted=False):
    """What quotes these runs goes from the jobs, tasks and work cards they made. jobs: the coordinator, None while no
    background work runs. Returns the ids of the runs of jobs they sent."""
    run_ids, quoted, dispatched = set(run_ids) - {None}, [], set()
    memory, tasks, work = server.memory, server.tasks, server.worklog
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
            store.db.execute("UPDATE personal_jobs SET title='',result=json_set(result,'$.reply','') WHERE job_id=?", (job['job_id'],))
            if sent:
                store.db.execute("UPDATE personal_jobs SET payload=json_set(payload,'$.instruction','','$.user_request','') "
                                 "WHERE job_id=?", (job['job_id'],))
                dispatched |= runs
        store.db.commit()
    owned = run_ids.union(*(runs for _, runs, _ in quoted))
    with server.runs.lock:
        task_ids = {task_id for run_id, task_id in server.runs.db.execute(
            'SELECT run_id,task_id FROM character_runs WHERE task_id IS NOT NULL') if run_id in owned}
    task_ids.update((job['result'] or {}).get('task_id') for job, _, _ in quoted)
    task_ids.discard(None)
    with memory.lock:
        generated = {}
        for task_id in task_ids:
            row = memory.db.execute('SELECT title FROM tasks WHERE task_id=?', (task_id,)).fetchone()
            generated[task_id] = (row and row[0] or '')[:40] or None
        memory.db.executemany("UPDATE tasks SET title='' WHERE task_id=?", [(task_id,) for task_id in task_ids])
        memory.db.executemany("UPDATE personal_deliveries SET title='' WHERE canonical_task_id=?",
            [('job:' + job['job_id'],) for job, _, _ in quoted] + [('task:' + task_id,) for task_id in task_ids])
        memory.db.commit()
    DeliveryService(memory, None, None, None, validate_scope=None,
                    emit=lambda event: server.feed.publish('delivery', event)).revoke(run_ids | dispatched)
    with work.lock:
        # A title the user wrote is not the taken-back words': it stays unless it is still the generated one.
        work.db.executemany("UPDATE task_cards SET title=CASE WHEN edited=0 OR ? IS NULL OR title=? THEN '' ELSE title END,"
                            "progress='',revision=revision+1 WHERE id=?",
                            [(generated[task_id], generated[task_id], 'task-role-' + task_id) for task_id in task_ids])
        work.db.commit()
    cards = {'task-role-' + task_id for task_id in task_ids}
    work.forget_days(lambda source: source in cards)
    for job, _, _ in quoted:
        current = store.get(job['job_id']) or job
        server.feed.publish('background_job', {'job_id': job['job_id'], 'state': current['state'],
            'source': 'task_notice', 'not_user_authorization': True, 'run_id': current['run_id'],
            'conversation_id': current['conversation_id']})
    for task_id in task_ids:
        task = tasks.get(task_id)
        server.feed.publish('task', {'task_id': task_id, 'state': task['state'] if task else None})
    return dispatched
