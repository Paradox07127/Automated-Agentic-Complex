"""packaged_e2e.py's verdicts and report against stubbed pages, processes and events; no app is launched."""
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import types
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
import packaged_e2e as P


def make_run(root):
    args = types.SimpleNamespace(app=str(root / 'app.app'), out=str(root / 'out'), port=1, cdp_port=2, library=root / 'lib',
                                 keep=False, quit_after=600)
    return P.Run(args)


def event(kind, ms, status='ok', **attrs):
    return dict(kind=kind, trace_id='t', span_id='s1' if kind.startswith('model') else None, producer='agentd', producer_epoch=1,
                t_mono_ms=ms, t_wall='2026-12-10T00:00:00+00:00', status=status, attrs=dict(call='character_agent', **attrs))


TURN = [event('input.received', 0), event('model.started', 10), event('model.first_token', 500),
        event('speech.requested', 600, clause_id='a'), event('speech.first_audio', 900, clause_id='a'), event('speech.finished', 1000, clause_id='a'),
        event('playback.started', 1100, clause_id='a'),
        event('playback.interrupted', 1300, status='cancelled', clause_id='a', reason='stalled'),
        event('model.finished', 1400), event('turn.settled', 1500, state='completed')]


class PackagedE2ETest(unittest.TestCase):
    def setUp(self):
        self.root = Path(tempfile.mkdtemp(prefix='ace2e-test-'))
        self.addCleanup(lambda: subprocess.run(['rm', '-rf', str(self.root)]))

    def test_quit_fails_when_the_app_exits_with_a_nonzero_code(self):
        run = make_run(self.root)
        run.t0, run.support = time.time(), self.root / 'support'
        run.bridge = mock.Mock(side_effect=OSError('websocket closed'))
        run.proc = subprocess.Popen([sys.executable, '-I', '-c', 'import sys; sys.exit(3)'])
        run.quit()
        row = run.result['steps'][-1]
        self.assertEqual((row['name'], row['exit_code']), ('quit', 3))
        self.assertFalse(row['ok'])

    def test_speech_fails_when_playback_is_interrupted_or_never_ends(self):
        stalled = [e for e in TURN if e['kind'] != 'playback.interrupted']
        ended = [event('playback.ended', 1300, clause_id='a') if e['kind'] == 'playback.interrupted' else e for e in TURN]
        two = [*ended, event('speech.requested', 700, clause_id='b')]
        failed = [*two, event('speech.finished', 1600, status='failed', clause_id='b')]
        for name, events, error in (('ended', ended, None), ('the second clause stalled', two, 'playback end null'),
                                    ('the second clause failed', failed, 'playback end null'),
                                    ('both ended', [*two, event('playback.ended', 1700, clause_id='b')], None), ('interrupted', TURN, 'playback end {"kind": "playback.interrupted"'),
                                    ('stalled', stalled, 'playback end null')):
            with self.subTest(name):
                run = make_run(self.root)
                run.t0 = time.time()
                run.last_trace_row = lambda: 0
                run.bridge = lambda call: dict(status=202)
                run.turn_events = lambda after, events=events: events
                run.say('first_1', 'a', wait_s=0.1)
                turn = run.result['turns'][-1]
                self.assertEqual(run.turn_done(events, True), name not in ('stalled', 'the second clause stalled'))
                self.assertEqual(turn['ok'], error is None, turn)
                if error:
                    self.assertIn(error, turn['error'])

    def test_a_report_that_cannot_be_made_keeps_the_others_and_the_first_error(self):
        run = make_run(self.root)

        def prepare():
            run.out.mkdir()
            run.work = self.root / 'work'
            run.support = run.work / 'support'
            (run.support / 'logs').mkdir(parents=True)
            (run.support / 'logs/companion.log').write_text('a line\n', encoding='utf-8')
            (run.support / 'agentd').mkdir()
            (run.support / 'agentd/activity.sqlite').write_bytes(b'no database' * 99)
            run.voices_before = run.voice_manifests()
            raise P.Failure('agentd did not start')
        run.prepare = prepare
        with mock.patch('builtins.print'), mock.patch.object(run, 'leftover', return_value=[]):
            self.assertEqual(run.run(), 1)
        result = json.loads((run.out / 'result.json').read_text(encoding='utf-8'))
        self.assertEqual(result['error'], 'agentd did not start')
        self.assertEqual([s['name'] for s in result['steps'] if not s['ok']], ['setup', 'usage'])
        self.assertTrue((run.out / 'logs/companion.log').is_file())
        self.assertFalse(run.work.exists())

    def test_a_voice_manifest_the_run_changes_or_removes_fails_the_run(self):
        base = self.root / 'voice-base'
        manifests = [base / ('g%d/voices/v/manifest.json' % i) for i in range(3)]
        for m in manifests:
            m.parent.mkdir(parents=True)
            m.write_text('{"ar": "/kept"}', encoding='utf-8')
        run = make_run(self.root)
        run.work = self.root / 'work'
        with mock.patch.object(P, 'VOICE_BASE', base):
            run.voices_before = run.voice_manifests()
            run.voice_base_report()
            self.assertEqual((run.result['voice_base_changed'], run.result['steps']), ([], []))
            manifests[0].unlink()
            manifests[1].write_text('{"ar": "%s/lib"}' % run.work, encoding='utf-8')
            run.voice_base_report()
        self.assertEqual([(c['manifest'], c['removed'], c['into_run']) for c in run.result['voice_base_changed']],
                         [(str(manifests[0]), True, False), (str(manifests[1]), False, True)])
        self.assertEqual([(s['name'], s['ok']) for s in run.result['steps']], [('voice_base', False)])

    def test_a_value_over_its_limit_or_not_measured_is_named(self):
        run = make_run(self.root)
        run.cold_starts = [9.0, 2.0, 2.5]
        run.idle = dict(idle_cpu=30.0, private_memory=sum(P.private_bytes([P.os.getpid()]).values()) / 1e9)
        run.result['turns'] = [dict(ok=True, first_token_s=1.0, first_audio_s=5.0)]
        with mock.patch('builtins.print'):
            self.assertFalse(run.budget_report())
        self.assertGreater(run.idle['private_memory'], 0)
        self.assertEqual({row['what']: row['verdict'] for row in run.result['budget']}, dict(
            cold_start='within', first_text='within', first_sound='over', character_switch='not measured', idle_cpu='within',
            private_memory='within'))


if __name__ == '__main__':
    unittest.main()
