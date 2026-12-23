import datetime
import re
from urllib.parse import parse_qs, urlparse

from character_agent.routes import service_or_refusal
from personal.worklog import WorkLog, work_row_allowed
from route_registry import BRIEF_PATH, MEMORY_TASK_PATH
from sessions.registry import APPS

STATUSES = ('active', 'done', 'parked', 'uncertain')
SESSION_FIELDS = ('id', 'kind', 'agent', 'project', 'title', 'start', 'end', 'status', 'task_id')
PERIODS = {'daily': 'day', 'weekly': 'week'}  # the reports' name -> day_summaries'
TASK_FIELDS = ('id', 'project', 'title', 'goal', 'status', 'progress', 'next_step', 'last_at', 'sessions',
               'revision')


def _date(value):
    if not re.fullmatch(r'\d{4}-\d{2}-\d{2}', value):
        raise ValueError('invalid_date')
    try:
        return datetime.date.fromisoformat(value)
    except ValueError:
        raise ValueError('invalid_date') from None


def _session(row):
    return {**{key: row[key] for key in SESSION_FIELDS}, 'agent_name': APPS.get(row['agent'], row['agent']),
            **{key: row['body'].get(key, '') for key in ('goal', 'outcome')},
            'did': [{'text': item['text']} for item in row['body'].get('did', [])],
            'next_steps': [step['text'] for step in row['body'].get('next_steps', [])]}


def _report(handler, method, path, reply):
    server, match = handler.server, BRIEF_PATH.fullmatch(path)
    refused, service = service_or_refusal(server, getattr(server.character_agent, 'worklog', None), 'worklog_unavailable')
    if match:
        refused, work = service_or_refusal(server, server.stored_worklog(), 'worklog_unavailable')
        if refused: return reply(*refused)
        (work.dismiss_day if service is None else service.dismiss)(_date(match[2]).isoformat(), PERIODS[match[1]])
        return reply(200, {'id': path.rpartition('/')[2], 'state': 'dismissed'})
    if refused: return reply(*refused)
    if path == '/observation/briefs/settings':
        return reply(200, service.settings() if method == 'GET' else service.configure(handler.body()))
    if method == 'GET':
        reports, attempts = service.reports()
        return reply(200, {'settings': service.settings(), 'reports': reports, 'attempts': attempts})
    body = handler.body()
    date = body.get('date')
    return reply(202, service.request(PERIODS[body.get('period', 'daily')], date and _date(date).isoformat()))


def route(handler, method, path):
    task_match = MEMORY_TASK_PATH.fullmatch(path)
    server = handler.server

    def reply(code, body):
        handler.json(code, body)
        return True

    if path.startswith('/observation/briefs'):
        try:
            return _report(handler, method, path, reply)
        except ValueError as error:
            return reply(409 if str(error) == 'brief_busy' else 400, {'error': str(error)})
    refused, work = service_or_refusal(server, server.worklog or WorkLog(
        server.memory.db, lambda: server.character, lock=server.memory.lock, blacklist=server.stored_blacklist()),
        'worklog_unavailable')
    if refused: return reply(*refused)

    def allowed(row):
        return row is not None and work_row_allowed(server, row)

    def sessions(rows):
        return [_session(row) for row in rows if row['state'] == 'completed' and allowed(row)]

    def shown(task):
        return {key: task[key] for key in TASK_FIELDS}

    query = parse_qs(urlparse(handler.path).query, keep_blank_values=True)
    today = datetime.date.today().isoformat()
    try:
        if task_match:
            task = work.task(task_match[1])
            if not allowed(task): return reply(404, {'error': 'task_not_found'})
            if method == 'GET':
                return reply(200, {'task': shown(task), 'sessions': sessions(work.sessions_for_task(task['id']))})
            body = handler.body()
            if body['expected_revision'] < 0 or not set(body).intersection(('status', 'title', 'goal')) \
                    or any(not body[key].strip() for key in ('title', 'goal') if key in body):
                raise ValueError('invalid_payload')
            result, card = work.edit_task(task['id'], **body)
            if result == 'missing' or not allowed(card): return reply(404, {'error': 'task_not_found'})
            if result == 'conflict': return reply(409, {'error': 'revision_conflict', 'task': shown(card)})
            return reply(200, shown(card))
        if path == '/memory/sessions':
            day = _date(query.get('day', [today])[0]).isoformat()
            return reply(200, {'day': day, 'sessions': sessions(work.sessions_on(day))})
        statuses = query['status'][0].split(',') if 'status' in query else STATUSES
        if any(status not in STATUSES for status in statuses): raise ValueError('invalid_status')
        cards = [row for row in work.tasks() if allowed(row)]
        return reply(200, {'tasks': [shown(row) for row in cards if row['status'] in statuses],
                           'counts': {status: sum(row['status'] == status for row in cards) for status in STATUSES}})
    except ValueError as error:
        return reply(400, {'error': str(error)})
