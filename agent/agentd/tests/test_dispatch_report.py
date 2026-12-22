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
    line = test_dispatch_tool.DispatchToolTests.line

    def task(self, task_id='report-task', state='needs_review', *, owner=None, now=None):
        self.server.tasks.create(task_id, 'codex', str(self.project), '修 HostLink 断线', 'read_only', now=now,
            requested_by=owner or {'kind': 'agent', 'character_id': self.server.character})
        for step in ('approved', 'running', 'returned', 'verifying', state):
            self.server.tasks.transition(task_id, step, now=now)
            if step == state:
                break
        return self.server.tasks.get(task_id)

    def announcement(self, task, detail='修复了重连；请确认断线后能自动恢复。'):
        return {'kind': 'dispatch_review', 'level': 'P2', 'headline': 'codex 回话了，结果待你确认',
                'origin': task['task_id'], 'session_id': None, 'project': task['cwd'], 'detail': detail}

    def ready(self):
        self.server.share_agent_sessions = True
        self.server.sync_privacy()
        self.server.speech = SimpleNamespace(busy=lambda: False, cancel=lambda *args: None,
                                             interrupted=lambda: False, epoch='test', language=None,
                                             engine=SimpleNamespace(provider='gsv_remote'))
        self.server._voice_announcement = Mock()
        self.server.gate.admit = Mock(return_value=(True, None))
        self.server.gate.check = Mock(return_value=None)
        patcher = patch.object(self.server, '_text_only', side_effect=lambda source: source != 'announce')
        patcher.start()
        self.addCleanup(patcher.stop)

    def report_lines(self):
        return [e['data'] for e in self.server.feed.since(0) if e['event'] == 'line'
                and (e['data'].get('reason') or {}).get('code') == 'dispatch_report']

    def report(self, task=None):
        task = task or self.task()
        self.server.announce(self.announcement(task))
        self.settled()
        lines = self.report_lines()
        self.assertTrue(lines, 'no dispatch_report line was published')
        self.assertFalse(lines[-1].get('error'), lines[-1])
        return lines

    def test_revoked_session_consent_passes_no_material_and_reads_headline(self):
        self.ready()
        self.report()
        self.server.share_agent_sessions = False
        task = self.task('revoked-task')
        self.server.announce(self.announcement(task))
        self.settled()
        self.assertEqual(len([x for x in self.report_lines() if x['final']]), 1)
        self.assertEqual(self.server._voice_announcement.call_args.args[1], self.announcement(task)['headline'])

    def test_recheck_rejects_a_new_consent_epoch_even_when_permission_is_restored(self):
        self.ready()
        self.report()
        with patch.object(self.server, 'claim_line', return_value=True) as claim:
            self.server.announce(self.announcement(self.task('epoch-task')))
        recheck = claim.call_args.args[2]
        self.assertTrue(recheck())
        self.server.consent.revoke({'agent_sessions'})
        self.assertFalse(recheck())

    def test_recheck_of_a_p0_report_fails_once_the_screen_locks(self):
        self.ready()
        task = self.task('locked-task', state='succeeded')
        with patch.object(self.server, 'claim_line', return_value=True) as claim:
            self.server.announce({**self.announcement(task), 'kind': 'dispatch_done', 'level': 'P0'})
        recheck = claim.call_args.args[2]
        self.assertTrue(recheck())
        self.server.user_now.coarse({'ts': self.server.clock(), 'idle_s': 0, 'edge': 'lock'})
        self.assertFalse(recheck())

    def test_revocation_during_material_build_never_passes_material_to_claim(self):
        self.ready()
        self.report()
        from character import dispatch_report
        build = dispatch_report.build

        def revoke(*args):
            result = build(*args)
            self.server.consent.revoke({'agent_sessions'})
            return result

        with patch.object(dispatch_report, 'build', side_effect=revoke), \
                patch.object(self.server, 'claim_line', return_value=True) as claim:
            self.server.announce(self.announcement(self.task('build-race')))
        claim.assert_not_called()
        self.server._voice_announcement.assert_called_once()
