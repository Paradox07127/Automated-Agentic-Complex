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

SCHEMAS = Path(__file__).resolve().parents[3] / 'protocol/C6-agentd-api/schemas'
DAY = '2026-11-04'


def fixture(name):
    return json.loads((SCHEMAS / f'memory-{name}.json').read_text(encoding='utf-8'))['examples'][0]


def stored(session):
    """A C6 session row as the summarizer stores it: next steps are {text} objects."""
    return {**session, 'next_steps': [{'text': text} for text in session['next_steps']]}


def seed_worklog(server, db):
    work = server.worklog = WorkLog(db, lambda: server.character, clock=lambda: 1793808000)
    session = fixture('sessions')['sessions'][0]
    ident = work.add_segment(session['kind'], 'session-1', session['start'], session['end'],
                             input_sha256='fixture', requires=[], sources=['source-1'],
                             agent=session['agent'], project=session['project'])
    work.complete_segment(ident, stored(session))
    work.put_day('day', DAY, {'headline': '断线重连修好了', 'body': {'projects': [
        {'project': day['project'], 'summary': day['summary']} for day in (
            {'project': project['project'], **project['days'][0]} for project in fixture('projects')['projects'])],
        'open_loops': []}, 'inject': '', 'partial': False, 'sources': [ident], 'requires': []})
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
        seed_worklog(self.server, self.db)
        self.work = self.server.worklog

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

    def both(self):
        return self.request('GET', '/memory/projects')[1]['projects'], self.request('GET', f'/memory/sessions?day={DAY}')[1]['sessions']

    def test_the_users_own_page_shows_what_is_kept_whatever_may_be_read_now_and_a_pause_hides_it(self):
        for table in ('session_summaries', 'day_summaries'):
            self.db.execute(f'UPDATE {table} SET requires=?', ('["window_text"]',))
        self.db.commit()
        self.assertFalse(self.server.kept_allowed(['window_text']))
        self.assertEqual([len(rows) for rows in self.both()], [1, 1])
        self.server.set_quiet_until(self.server.clock() + 60)
        self.assertEqual(self.both(), ([], []))

    def test_a_day_with_two_projects_shows_both_with_their_days_sessions_and_what_is_left(self):
        end = fixture('sessions')['sessions'][0]['end']
        ident = self.work.add_segment('agent_session', 'session-2', end + 600, end + 1200, input_sha256='h', requires=[],
                                      sources=['source-2'], agent='codex', project='网站')
        self.work.complete_segment(ident, stored({'title': '换首页图片', 'status': 'ongoing', 'project': '', 'next_steps': ['压缩图片']}))
        self.work.put_day('day', DAY, {'headline': '修好重连，开始换首页', 'body': {'projects': [
            {'project': 'Endfield', 'summary': '断线重连修好了'}, {'project': '网站', 'summary': '首页换了一半'}], 'open_loops': []},
            'inject': '', 'partial': True, 'sources': [], 'requires': []})
        projects, sessions = self.both()
        self.assertEqual([(p['project'], p['days'], p['sessions'], p['next_steps']) for p in projects],
                         [('网站', [{'date': DAY, 'summary': '首页换了一半'}], 1, ['压缩图片']),
                          ('Endfield', [{'date': DAY, 'summary': '断线重连修好了'}], 1, fixture('sessions')['sessions'][0]['next_steps'])])
        self.assertEqual({s['project'] for s in sessions}, {'Endfield', '网站'})
        [one] = self.request('GET', '/memory/sessions?project=%E7%BD%91%E7%AB%99')[1]['sessions']
        self.assertEqual(one['title'], '换首页图片')
