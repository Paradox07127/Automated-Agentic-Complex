import datetime
import re
from urllib.parse import parse_qs, urlparse

from character_agent.routes import service_or_refusal
from infra.localtime import day_span
from personal.worklog import WorkLog, work_row_allowed
from route_registry import BRIEF_PATH
from sessions.registry import APPS

SESSION_FIELDS = ('id', 'kind', 'agent', 'project', 'title', 'start', 'end', 'status')
PERIODS = {'daily': 'day', 'weekly': 'week'}  # the reports' name -> day_summaries'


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


def _project(row):
    return row['body'].get('project') or row['project'] or ''


def _projects(sessions, days):
    """Newest first: what the reports say of each day, how many sessions, and what the last of them left to do."""
    found = {}

    def of(name, at):
        entry = found.setdefault(name, {'project': name, 'last_at': at, 'sessions': 0, 'next_steps': [], 'days': []})
        entry['last_at'] = max(entry['last_at'], at)
        return entry
    for row in sessions:
        entry = of(_project(row), row['end'])
        entry['sessions'] += 1
        entry['next_steps'] = [step['text'] for step in row['body'].get('next_steps', [])]
    for row in days:
        for part in row['body'].get('projects', []):
            if part['project']:
                entry = of(part['project'], day_span(datetime.date.fromisoformat(row['date']))[0])
                entry['days'].append({'date': row['date'], 'summary': part['summary']})
    return sorted(found.values(), key=lambda entry: -entry['last_at'])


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

    query = parse_qs(urlparse(handler.path).query, keep_blank_values=True)
    if path == '/memory/projects':
        return reply(200, {'projects': _projects([row for row in work.sessions() if allowed(row)],
                                                 [row for row in work.days() if allowed(row)])})
    if 'project' in query:
        day, rows = None, [row for row in reversed(work.sessions()) if _project(row) == query['project'][0]]
    else:
        try:
            day = _date(query.get('day', [datetime.date.today().isoformat()])[0]).isoformat()
        except ValueError as error:
            return reply(400, {'error': str(error)})
        rows = [row for row in work.sessions_on(day) if row['state'] == 'completed']
    return reply(200, {'day': day, 'sessions': [_session(row) for row in rows if allowed(row)]})
