from datetime import date, datetime
import json
from pathlib import Path
import tempfile
import unittest
from types import SimpleNamespace
from unittest.mock import patch

import support
from api.handler import Handler
from character.desk_log import DeskLog
from infra import plugins
from infra.localtime import wall
from infra.store import open_store
from observation.attention import AttentionStore
from observation.blacklist import Blacklist
from personal.episodes import Episodes
from personal.history import History
from personal.memory import Memory
from sessions.registry import Registry
from traces.trace_store import TraceStore, new_trace_id


class BriefDayTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = self.tmp_root = Path(tmp.name)
        self.day = date(2026, 11, 20)
        self.start = datetime.combine(self.day, datetime.min.time()).timestamp()
        self.now = self.start + 12 * 3600
        self.db = open_store(root / 'agentd.sqlite')
        self.addCleanup(self.db.close)
        self.permissions = dict.fromkeys(('window_text', 'page_text', 'screenshots', 'background_screenshots', 'agent_sessions'), False)
        self.server = SimpleNamespace(
            clock=lambda: self.now, character='aster', memory=Memory(self.db),
            consent=SimpleNamespace(snapshot=lambda: (self.permissions, 0)), muted=False,
            observation_paused=lambda: False, character_voice_enabled=True, speech=None, character_agent=None, registry=Registry(),
            attention=None, spatial=SimpleNamespace(running=lambda: []),
            history_retention=lambda: None,
            characters=SimpleNamespace(package=lambda cid: SimpleNamespace(root=root / 'no-package')))
        self.switches = patch.dict(plugins.resolved, dict.fromkeys(plugins.DEFAULTS, False))
        self.switches.start()
        self.addCleanup(self.switches.stop)
        self.at = self.now
        self.history = History(self.db, clock=lambda: self.at, character_id="birch")
        self.trace = TraceStore(self.db, 1, clock=lambda: self.at, retention=lambda: None)
        self.server.desk = DeskLog(self.db, clock=lambda: self.at)
        self.attention = AttentionStore(root / 'attention.sqlite', Blacklist(support.deny_blacklist(root / 'blacklist.json')),
                                        clock=lambda: self.at)
        self.addCleanup(self.attention.close)
        self.server.attention = self.server.tally = self.attention
        self.handler = Handler.__new__(Handler)
        self.handler.server = self.server
        self.handler.json = lambda code, body: (code, body)

    def brief(self):
        from personal.brief_day import brief_day
        return brief_day(self.server, self.day, self.now)

    def clock(self, hours, day=0):
        return self.start + day * 86400 + hours * 3600

    def test_the_days_memories_leave_out_one_drawn_from_an_episode_the_lists_hide_until_they_let_it(self):
        lists = Blacklist(support.deny_blacklist(self.tmp_root / 'blacklist.json'))
        memory = self.server.memory
        memory.clock, memory.blacklist = (lambda: self.at), lists
        secret = support.add_episode(Episodes(self.db), self.clock(9), self.clock(10), '在写东西', apps=['Secret'])
        self.at = self.clock(10)
        memory.add('周末在写长篇小说', 'observed_context', evidence=[f'episode:{secret}@2026-11-20'])
        memory.add('周末在写长篇日记', 'asserted_by_user')
        texts = lambda: [m['text'] for m in self.brief()['memories']]
        self.assertEqual(texts(), ['周末在写长篇小说', '周末在写长篇日记'])
        lists.add('app_names', 'secret')
        self.assertEqual(texts(), ['周末在写长篇日记'])
        lists.remove('app_names', 'secret')
        self.assertEqual(texts(), ['周末在写长篇小说', '周末在写长篇日记'])

    def test_an_app_blacklisted_since_is_not_in_the_focus(self):
        plugins.resolved.update(screen_awareness=True, screen_reading=True)
        t = self.start + 3600
        for bucket, offset, duration, data in (
                ('afk', 0, 120, {'status': 'not-afk'}),
                ('window', 0, 60, {'app': 'Notes', 'bundle_id': 'com.apple.Notes'}),
                ('window', 60, 60, {'app': 'Diary', 'bundle_id': 'x.diary'}),
                ('window', 60, 30, {'app': 'Mail', 'bundle_id': 'com.apple.mail', 'title': 'Bank statement'})):
            self.attention.db.execute('INSERT INTO events(bucket,start,duration,data) VALUES(?,?,?,?)',
                                      (bucket, t + offset, duration, json.dumps(data)))
        self.assertEqual([app['name'] for app in self.brief()['focus']['apps']], ['Notes', 'Diary', 'Mail'])  # control
        self.attention.blacklist.add('bundle_ids', 'x.diary')
        self.attention.blacklist.add('title_patterns', 'Bank')
        self.assertEqual(self.brief()['focus']['apps'], [{'name': 'Notes', 'minutes': 1}])

    def test_do_not_disturb_is_one_span_from_its_start_to_its_end(self):
        plugins.resolved.update(screen_awareness=True)
        for hours, on, until in ((-1, True, 1), (2, True, None), (3, True, 5), (4, False, None), (6, True, None)):
            self.at = self.clock(hours)
            self.trace.emit('quiet.changed', new_trace_id(), attrs={'on': on, 'until': until and wall(self.clock(until))})
        self.trace.flush()
        self.assertEqual(self.brief()['focus']['quiet'], [
            {'start': self.clock(a), 'end': self.clock(b)} for a, b in ((0, 1), (2, 4), (6, 12))])

    def test_an_error_of_a_coding_session_names_no_reason_it_does_not_know(self):
        plugins.resolved.update(coding_sessions=True)
        self.permissions['agent_sessions'] = True
        self.db.execute("INSERT INTO own_sessions (session_id, target, cwd, title, state, started_at, updated_at)"
                        " VALUES ('own:1', 'codex', '/w', '修测试', 'error', ?, ?)", (self.clock(8), self.clock(9)))
        self.server.registry.outcomes.append({'ts': self.clock(10), 'source': 'claude', 'session_id': 'A', 'kind': 'error'})
        self.assertEqual({(e['kind'], e['title'], e['reason']) for e in self.brief()['errors']},
                         {('session', '修测试', None), ('session', None, None)})

    def test_masks_are_recorded_by_kind_and_count_only(self):
        from brain.egress import EgressPolicy
        from daemon.switches import SwitchesMixin
        self.permissions['screenshots'] = True
        shell = SimpleNamespace(_trace=lambda kind, trace_id, **fields: self.trace.emit(kind, trace_id, **fields))
        egress = EgressPolicy()
        egress.on_masked = lambda counts: SwitchesMixin.egress_masked(shell, counts)
        self.at = self.clock(8)
        egress.observed('mail a@example.com or b@example.com, key sk-ant-abcdefabcdef')
        egress.observed('nothing here')
        [checked] = [e for e in self.trace.events()[0] if e['kind'] == 'egress.checked']
        self.assertEqual(checked['attrs'], {'result': 'pass', 'category': 'email', 'redactions': 3,
                                            'kinds': {'key': 1, 'email': 2}})
        self.assertNotIn('example', json.dumps(self.trace.turn(checked['trace_id'], with_text=True)))
        body = self.brief()
        self.assertEqual(body['items']['mask']['today'], 3)
        self.assertEqual(body['masked'], [{'key': 'email', 'count': 2}, {'key': 'key', 'count': 1}])

    def test_without_screen_awareness_the_day_keeps_her_stances_and_clips_and_no_screen_data(self):
        plugins.resolved.update(daily_brief=True)
        code = {'app': 'Code', 'bundle_id': 'com.microsoft.VSCode', 'pid': 1, 'window_id': 2, 'title': 'x'}
        for n in range(601):
            self.attention.ingest({'ts': self.clock(8) + n, 'front': code, 'mouse': None, 'idle_s': 0.0,
                                   'locked': False, 'asleep': False, 'secure_input': False})
            if n % 60 == 0:
                self.attention.her(self.clock(8) + n, 'sit')
        self.attention.clip(self.clock(8), 'wave', 2.0)
        self.handler.path = f'/brief/range?from={self.day}&to={self.day}'
        for attention in (self.attention, None):  # None: how a start with the plug-in off leaves it
            with self.subTest(attention=attention):
                self.server.attention = attention
                body = self.brief()
                self.assertEqual((body['her']['states']['sit'], body['her']['state_hours']['sit'][8]), (10, 10))
                self.assertEqual([(c['key'], c['plays']) for c in body['her']['clips']], [('wave', 1)])
                self.assertFalse(body['focus']['enabled'])
                _, week = self.handler._brief_range_get()
                self.assertEqual((week['states']['sit'], week['apps'], week['days'][0]['recorded'],
                                  week['days'][0]['total']['active_min']), (10, [], True, 0))
