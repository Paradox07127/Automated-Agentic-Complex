"""Dispatched results enter a read-only role turn, with live session consent."""
from pathlib import Path
import sys
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import test_dispatch_tool


class DispatchReportTests(unittest.TestCase):
    setUp = test_dispatch_tool.DispatchToolTests.setUp
    factory = test_dispatch_tool.DispatchToolTests.factory
    settled = test_dispatch_tool.DispatchToolTests.settled

    def task(self, task_id):
        self.server.tasks.create(task_id, 'codex', str(self.project), '修 HostLink 断线', 'read_only',
            requested_by={'kind': 'agent', 'character_id': self.server.character})
        for step in ('approved', 'running', 'succeeded'):
            self.server.tasks.transition(task_id, step)
        return self.server.tasks.get(task_id)

    def announcement(self, task):
        return {'kind': 'dispatch_done', 'level': 'P2', 'headline': 'codex 做完了',
                'origin': task['task_id'], 'session_id': None, 'project': task['cwd'], 'detail': '修复了重连，断线后会自动恢复。'}

    def ready(self):
        self.server.share_agent_sessions = True
        self.server.sync_privacy()
        self.server.speech = SimpleNamespace(busy=lambda: False, cancel=lambda *args: None,
                                             interrupted=lambda: False, epoch='test', language=None,
                                             engine=SimpleNamespace(provider='gsv_api'))
        self.server._voice_announcement = Mock()
        self.server.gate.admit = Mock(return_value=(True, None))
        self.server.gate.check = Mock(return_value=None)
        patcher = patch.object(self.server, '_text_only', side_effect=lambda source, language=True: source != 'announce')
        patcher.start()
        self.addCleanup(patcher.stop)

    def report_lines(self):
        return [e['data'] for e in self.server.feed.since(0) if e['event'] == 'line'
                and (e['data'].get('reason') or {}).get('code') == 'dispatch_report']

    def test_revoked_session_consent_passes_no_material_and_reads_headline(self):
        self.ready()
        task = self.task('report-task')
        self.server.announce(self.announcement(task))
        self.settled()
        lines = self.report_lines()
        self.assertTrue(lines, 'no dispatch_report line was published')
        self.assertFalse(lines[-1].get('error'), lines[-1])
        self.server.tasks.transition(task['task_id'], 'running')
        self.server.announce(self.announcement(self.server.tasks.transition(task['task_id'], 'succeeded')))
        self.settled()
        self.assertEqual(len([x for x in self.report_lines() if x['final'] and not x.get('error')]), 2)
        self.server.share_agent_sessions = False
        task = self.task('revoked-task')
        self.server.announce(self.announcement(task))
        self.settled()
        self.assertEqual(len([x for x in self.report_lines() if x['final']]), 2)
        self.assertEqual(self.server._voice_announcement.call_args.args[1], self.announcement(task)['headline'])
