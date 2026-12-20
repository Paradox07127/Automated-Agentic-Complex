"""Work-memory routes through Handler, without binding a socket."""
import io
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from api.handler import Handler
from daemon.agentd_server import AgentdServer
from support import enable_plugins
from infra.store import open_store
from personal.worklog import WorkLog

FIXTURES = Path(__file__).resolve().parents[3] / 'protocol/C6-agentd-api/fixtures'
DAY = '2026-11-04'


def fixture(name):
    return json.loads((FIXTURES / f'memory-{name}.json').read_text(encoding='utf-8'))


def stored(session):
    """A C6 session row as the summarizer stores it: next steps carry an owner."""
    return {**session, 'next_steps': [{'text': text, 'owner': ''} for text in session['next_steps']]}


def seed_worklog(server, db):
    work = server.worklog = WorkLog(db, lambda: server.character, clock=lambda: 1793808000)
    card = fixture('tasks')['tasks'][0]
    work.upsert_task({**card, 'status_authority': 'inferred', 'requires': []})
    session = fixture('sessions')['sessions'][0]
    ident = work.add_segment(session['kind'], 'session-1', session['start'], session['end'],
                             input_sha256='fixture', requires=[], sources=['source-1'],
                             agent=session['agent'], project=session['project'])
    work.complete_segment(ident, stored(session))
    work.assign(ident, card['id'])
    day = fixture('days')['days'][0]
    work.put_day('day', DAY, {**day, 'timezone': 'America/New_York', 'body': day, 'inject': day['headline'],
                              'sources': ['source-1'], 'requires': []})
    return ident


class WorklogHTTPTest(unittest.TestCase):
    def setUp(self):
        enable_plugins(self, "daily_brief")
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.db = open_store(Path(self.tmp.name) / 'agentd.sqlite')
        self.addCleanup(self.db.close)
        with patch.object(AgentdServer, 'server_bind'), patch.object(AgentdServer, 'server_activate'):
            self.server = AgentdServer(('127.0.0.1', 48810), 'hook-token', 'ui-token', events_token='events-token')
        self.server.server_port = 48810
        self.addCleanup(self.server.server_close)
        self.session_id = seed_worklog(self.server, self.db)
        self.work = self.server.worklog
        self.task_id = fixture('tasks')['tasks'][0]['id']

    def request(self, method, path, body=None, token='ui-token'):
        payload = b'' if body is None else json.dumps(body).encode()
        auth = '' if token is None else f'Authorization: Bearer {token}\r\n'
        raw = (f'{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:48810\r\n{auth}'
               f'Content-Type: application/json\r\nContent-Length: {len(payload)}\r\n\r\n').encode() + payload
        handler = Handler.__new__(Handler)
        handler.server = self.server
        handler.rfile, handler.wfile = io.BytesIO(raw), io.BytesIO()
        handler.handle_one_request()
        headers, response = handler.wfile.getvalue().split(b'\r\n\r\n', 1)
        return int(headers.split()[1]), json.loads(response)

    def test_session_and_task_fixtures(self):
        status, body = self.request('GET', f'/memory/sessions?day={DAY}')
        self.assertEqual(status, 200)
        expected = fixture('sessions')
        self.assertRegex(self.session_id, r'^ses-[0-9a-f]{32}$')
        expected['sessions'][0]['id'] = self.session_id
        self.assertEqual(body, expected)
        status, body = self.request('GET', f'/memory/tasks/{self.task_id}')
        self.assertEqual(status, 200)
        expected_task = fixture('task')
        expected_task['sessions'][0]['id'] = self.session_id
        self.assertEqual(body, expected_task)

    def test_day_fixtures(self):
        status, body = self.request('GET', f'/memory/days?from={DAY}&to={DAY}')
        self.assertEqual(status, 200)
        self.assertEqual(body, fixture('days'))

    def test_consent_filters_all_rows_and_counts(self):
        for table in ('session_summaries', 'task_cards', 'day_summaries'):
            self.db.execute(f'UPDATE {table} SET requires=?', ('["page_text"]',))
        self.db.commit()
        status, body = self.request('GET', '/memory/tasks')
        self.assertEqual(status, 200)
        self.assertEqual(body, {'tasks': [], 'counts': dict.fromkeys(('active', 'done', 'parked', 'uncertain'), 0)})
        self.assertEqual(self.request('GET', f'/memory/sessions?day={DAY}'), (200, {'day': DAY, 'sessions': []}))
        self.assertEqual(self.request('GET', f'/memory/days?from={DAY}&to={DAY}'), (200, {'days': []}))
        for method in ('GET', 'PATCH'):
            self.assertEqual(self.request(method, f'/memory/tasks/{self.task_id}', {'expected_revision': 1})[0], 404)
        self.server.share_page_text = True
        self.assertEqual(len(self.request('GET', '/memory/tasks')[1]['tasks']), 1)
        self.assertEqual(len(self.request('GET', f'/memory/sessions?day={DAY}')[1]['sessions']), 1)
        self.assertEqual(len(self.request('GET', f'/memory/days?from={DAY}&to={DAY}')[1]['days']), 1)

    def test_pause_hides_even_rows_without_requires(self):
        self.server.set_paused_until(self.server.clock() + 60)
        self.assertEqual(self.request('GET', f'/memory/sessions?day={DAY}'), (200, {'day': DAY, 'sessions': []}))
        self.assertEqual(self.request('GET', '/memory/tasks')[1]['tasks'], [])
        self.assertEqual(self.request('GET', f'/memory/days?from={DAY}&to={DAY}'), (200, {'days': []}))
        self.assertEqual(self.request('GET', f'/memory/tasks/{self.task_id}')[0], 404)
        self.assertEqual(self.request('PATCH', f'/memory/tasks/{self.task_id}', {'expected_revision': 1, 'title': '改名'})[0], 404)

    def test_patch_revision_and_user_authority(self):
        path = f'/memory/tasks/{self.task_id}'
        status, card = self.request('PATCH', path, {'expected_revision': 1, 'goal': '保留会话', 'status': 'done', 'title': '已恢复'})
        self.assertEqual(status, 200)
        self.assertEqual((card['goal_authority'], card['edited'], card['revision']), ('user_corrected', True, 2))
        self.assertEqual((card['title'], card['goal'], card['status']), ('已恢复', '保留会话', 'done'))
        self.assertEqual(self.work.tasks()[0]['status_authority'], 'user_corrected')
        self.assertEqual(self.request('PATCH', path, {'expected_revision': 1, 'title': '覆盖'}),
                         (409, {'error': 'revision_conflict', 'task': card}))
        self.assertEqual(self.request('PATCH', '/memory/tasks/missing', {'expected_revision': 1, 'title': '未知'})[0], 404)
