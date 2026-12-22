"""packaged_e2e.py's verdicts and report against stubbed pages, processes and events; no app is launched."""
import base64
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
        event('speech.requested', 600, speech_id='a'), event('speech.first_audio', 900), event('speech.finished', 1000, speech_id='a'),
        event('playback.started', 1100), event('playback.interrupted', 1300, status='cancelled', reason='stalled'),
        event('model.finished', 1400), event('turn.settled', 1500, state='completed')]


class FakePage:
    def __init__(self, hash_now):
        self.hash_now = hash_now

    def send(self, method, params=None, timeout=60):
        return dict(data=base64.b64encode(b'png').decode()) if method == 'Page.captureScreenshot' else {}

    def evaluate(self, expression, timeout=60):
        if expression == 'location.hash': return self.hash_now
        if expression.startswith('document.visibilityState'): return 'visible focused'
        return ''


class PackagedE2ETest(unittest.TestCase):
    def setUp(self):
        self.root = Path(tempfile.mkdtemp(prefix='ace2e-test-'))
        self.addCleanup(lambda: subprocess.run(['rm', '-rf', str(self.root)]))

    def test_a_trace_read_failure_is_a_failure_not_an_empty_table(self):
        run = make_run(self.root)
        run.support = self.root / 'support'
        (run.support / 'agentd').mkdir(parents=True)
        (run.support / 'agentd/agentd.sqlite').write_bytes(b'not a sqlite database' * 100)
        with self.assertRaises(P.Failure) as caught:
            run.last_trace_row()
        self.assertIn('trace read', str(caught.exception))

    def test_the_characters_are_the_library_s_default_then_the_next_two_in_its_order(self):
        library = self.root / 'lib'
        library.mkdir()
        doc = dict(schema='endfield-character-library/v2', default_character='c',
                   characters=[dict(id=cid, package='packages/%s.acchar' % cid) for cid in ('a', 'b', 'c', 'd')])
        (library / 'current.json').write_text(json.dumps(doc), encoding='utf-8')
        self.assertEqual(P.library_characters(library), ('c', 'a', 'b'))
        for name, change in (('default missing', dict(default_character='z')),
                             ('nothing to switch to', dict(characters=[dict(id='c', package='p')]))):
            with self.subTest(name):
                (library / 'current.json').write_text(json.dumps({**doc, **change}), encoding='utf-8')
                with self.assertRaises(P.Failure):
                    P.library_characters(library)

    def test_a_busy_port_with_a_new_out_directory_is_written_to_the_report(self):
        run = make_run(self.root)
        with mock.patch.object(P, 'port_listening', return_value='python3 1234'), \
                mock.patch.object(P, 'VOICE_BASE', self.root / 'no-voice-base'):
            code = run.run()
        self.assertEqual(code, 1)
        result = json.loads((self.root / 'out/result.json').read_text(encoding='utf-8'))
        self.assertIn('port 1 is in use', result['error'])

    def test_quit_fails_when_the_app_exits_with_a_nonzero_code(self):
        run = make_run(self.root)
        run.t0, run.support = time.time(), self.root / 'support'
        run.bridge = mock.Mock(side_effect=P.Failure('DevTools connection closed'))
        run.proc = subprocess.Popen([sys.executable, '-I', '-c', 'import sys; sys.exit(3)'])
        run.quit()
        row = run.result['steps'][-1]
        self.assertEqual((row['name'], row['exit_code']), ('quit', 3))
        self.assertFalse(row['ok'])

    def test_speech_fails_when_playback_is_interrupted_or_never_ends(self):
        stalled = [e for e in TURN if e['kind'] != 'playback.interrupted']
        ended = [event('playback.ended', 1300) if e['kind'] == 'playback.interrupted' else e for e in TURN]
        for name, events, error in (('ended', ended, None), ('interrupted', TURN, 'playback end {"kind": "playback.interrupted"'),
                                    ('stalled', stalled, 'playback end null')):
            with self.subTest(name):
                run = make_run(self.root)
                run.t0 = time.time()
                run.last_trace_row = lambda: 0
                run.bridge = lambda call, timeout=60: dict(status=202)
                run.turn_events = lambda after, events=events: events
                turn = run.say('first_1', 'a', wait_s=0.1)
                self.assertEqual(turn['ok'], error is None, turn)
                if error:
                    self.assertIn(error, turn['error'])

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

    def test_a_route_that_lands_on_another_hash_fails(self):
        run = make_run(self.root)
        (self.root / 'out/shots').mkdir(parents=True)
        run.t0, run.out, run.page = time.time(), self.root / 'out', FakePage('#/home')
        with mock.patch.object(P, 'ROUTES', ('/chat',)), mock.patch.object(P.time, 'sleep'):
            run.routes()
        self.assertFalse(run.result['routes'][0]['ok'], run.result['routes'][0])


if __name__ == '__main__':
    unittest.main()
