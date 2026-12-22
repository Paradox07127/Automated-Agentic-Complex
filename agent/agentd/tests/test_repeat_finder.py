import json
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from brain.egress import EgressPolicy  # noqa: E402
from character.repeat_finder import find  # noqa: E402


class FakeSemantic:
    """SemanticService.run as the finder sees it: the reply parsed as the service parses it, checked by validate_output."""

    def __init__(self):
        self.calls = []
        self.answer = dict(found=True, what='整理日报', kind='schedule', cadence='daily', evidence=['a', 'b', 'c'])
        self.error = None
        self.language = 'zh-Hans'
        self.waiting = None  # called while the run waits for its slot, before valid is checked

    def reply(self):
        return self.language

    def run(self, purpose, instructions, evidence, *, valid=lambda: True, validate_output=None, **_):
        if self.waiting is not None:
            self.waiting()
        if not valid():
            raise ValueError('semantic_cancelled')
        self.calls.append({'purpose': purpose, 'instructions': instructions, 'evidence': evidence})
        if self.error:
            raise self.error
        try:
            value = json.loads(self.answer) if isinstance(self.answer, str) else json.loads(json.dumps(self.answer))
        except ValueError:
            raise ValueError('invalid_semantic_json') from None
        if validate_output is not None:
            validate_output(value)
        return {'run_id': 'semantic-1', 'value': value, 'backend': 'codex', 'model': 'fake-model'}


class RepeatFinderTest(unittest.TestCase):
    def setUp(self):
        self.client = FakeSemantic()
        self.summaries = [dict(id=ident, day=f'2026-11-0{day}', title='日报',
                               body={'goal': '整理供应商日报', 'task_hint': '整理日报', 'outcome': '整理好了'})
                          for ident, day in (('a', 1), ('b', 2), ('c', 3))]

    def test_three_days_accepted_in_one_repeat_semantic_run(self):
        self.assertEqual(find(self.summaries, self.client, egress=EgressPolicy()), self.client.answer)
        [call] = self.client.calls
        self.assertEqual(call['purpose'], 'repeat')
        content = call['evidence']['material']
        for row in self.summaries:
            self.assertIn(row['id'], content)
            self.assertIn(row['day'], content)
        self.assertIn('整理供应商日报', content)
        self.assertNotIn('整理好了', content)  # the goal and task, not the whole summary

    def test_two_days_or_duplicate_evidence_are_rejected(self):
        self.summaries[2]['day'] = self.summaries[1]['day']
        self.assertIsNone(find(self.summaries, self.client, egress=EgressPolicy()))
        self.client.answer['evidence'] = ['a', 'a', 'b']
        self.assertIsNone(find(self.summaries, self.client, egress=EgressPolicy()))

    def test_invalid_json_schema_and_unknown_evidence_are_rejected(self):
        for changes in ({'evidence': ['a', 'b', 'missing']}, {'evidence': 'abc'}, {'what': '长' * 31},
                        {'what': ''}, {'kind': 'other'}, {'cadence': 'weekly'}, {'found': 1}, {'found': False}):
            with self.subTest(changes=changes):
                self.client.answer = dict(found=True, what='整理日报', kind='skill', cadence=None,
                                          evidence=['a', 'b', 'c'])
                self.client.answer.update(changes)
                self.assertIsNone(find(self.summaries, self.client, egress=EgressPolicy()))
        self.client.answer = 'not JSON'
        self.assertIsNone(find(self.summaries, self.client, egress=EgressPolicy()))

    def test_a_run_no_longer_valid_sends_nothing(self):
        self.assertIsNone(find(self.summaries, self.client, egress=EgressPolicy(), valid=lambda: False))
        self.assertEqual(self.client.calls, [])
