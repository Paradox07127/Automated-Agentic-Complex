import datetime
import re

from character_agent.routes import served
from infra.localtime import day_span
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


_records = served(lambda server: server.worklog, 'worklog_unavailable')
_reports = served(lambda server: getattr(server.character_agent, 'worklog', None), 'worklog_unavailable')


@_reports
def reports(h, service):
    written, attempts = service.reports()
    return 200, {'settings': service.settings(), 'reports': written, 'attempts': attempts}


@_reports
def report_settings(h, service):
    return 200, service.settings()


@_reports
def change_report_settings(h, service, body):
    try:
        return 200, service.configure(body)
    except ValueError as error:
        return 400, {'error': str(error)}


@_reports
def write_report(h, service, body):
    try:
        date = body.get('date') and _date(body['date']).isoformat()
        return 202, service.request(PERIODS[body.get('period', 'daily')], date)
    except ValueError as error:
        return 409 if str(error) == 'brief_busy' else 400, {'error': str(error)}


@_records
def dismiss_report(h, work, ident):
    period, _, date = ident.partition('-')
    service = getattr(h.server.character_agent, 'worklog', None)
    try:
        (work.dismiss_day if service is None else service.dismiss)(_date(date).isoformat(), PERIODS[period])
    except ValueError as error:
        return 400, {'error': str(error)}
    return 200, {'id': ident, 'state': 'dismissed'}


@_records
def projects(h, work):
    return 200, {'projects': _projects([], []) if h.server.observation_paused() else _projects(work.sessions(), work.days())}


@_records
def sessions(h, work):
    if 'project' in h.query:
        day, rows = None, [row for row in reversed(work.sessions()) if _project(row) == h.query['project'][0]]
    else:
        try:
            day = _date(h.query.get('day', [datetime.date.today().isoformat()])[0]).isoformat()
        except ValueError as error:
            return 400, {'error': str(error)}
        rows = [row for row in work.sessions_on(day) if row['state'] == 'completed']
    return 200, {'day': day, 'sessions': [] if h.server.observation_paused() else [_session(row) for row in rows]}
