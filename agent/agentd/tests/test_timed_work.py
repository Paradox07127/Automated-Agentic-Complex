"""Work set for later: that each time starts it once, what stops it, and the chat tool that keeps the list."""
from datetime import datetime
from pathlib import Path
import sqlite3
import sys
import tempfile
import threading
import time
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from api.stack import ServerSources, notify
from brain.egress import EgressPolicy
from brain.language import ReplyLanguage
from character_agent.services.orchestration import OrchestrationTurn
from daemon.agentd_server import AgentdServer
from daemon.inbox import Inbox
from daemon.stack_view import StackView
from infra import plugins
from infra.store import open_store
from personal.memory import Memory
from personal.timed import Timed
import support
from support import enable_plugins, fetch

DAILY = {'clock': '18:30', 'days': [1, 2, 3, 4, 5]}
WORK = {'does': 'work', 'text': '日报', 'instruction': '总结今天的工作', **DAILY}


class TimedWorkTests(unittest.TestCase):
    def setUp(self):
        enable_plugins(self, 'personal_agent')
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.db = open_store(Path(self.tmp.name) / 'agentd.sqlite')
        self.addCleanup(self.db.close)
        self.now = time.mktime((2026, 11, 4, 12, 0, 0, 0, 0, -1))
        self.memory = Memory(self.db)
        with patch.object(AgentdServer, 'server_bind'), patch.object(AgentdServer, 'server_activate'):
            self.server = AgentdServer(('127.0.0.1', 48810), 'hook', support.UI, events_token='events')
            support.give_stores(self, self.server)
        self.addCleanup(self.server.server_close)
        self.server._stopped.set()
        self.server._ticker.join(2)
        self.server.server_port = 48810
        self.server.clock = lambda: self.now
        self.server.memory, self.server.egress = self.memory, EgressPolicy()
        self.memory.set_setting('results_told_from', '0')
        self.server.claim_line = Mock(return_value=True)
        self.timed = self.server.timed = Timed(self.db, clock=lambda: self.now)
        self.server.gate.enabled = True
        self.controller =self.server.character_agent = SimpleNamespace(
            jobs=SimpleNamespace(store=SimpleNamespace(get=Mock(return_value=None), results_since=Mock(return_value=[])), pause=Mock()),
            submit_job=Mock(side_effect=self.submit), close=lambda: None,
            settings=SimpleNamespace(snapshot=lambda: {'reply_language': 'zh-Hans', 'scope_id': None}), reply_language=ReplyLanguage())

    def submit(self, *args, stored, **kwargs):
        stored('job-1')
        return {'job_id': 'job-1'}


    def test_each_time_starts_its_work_once_and_a_failed_start_waits_for_the_next_time(self):
        item = self.timed.add(**WORK)
        self.timed.add(**{**WORK, 'state': 'off'})
        for failure in (None, ValueError('unavailable')):
            self.now = self.timed.get(item['id'])['at']
            self.controller.submit_job.reset_mock()
            self.controller.submit_job.side_effect = failure or self.submit
            self.server._timed_due(); self.server._timed_due()
            self.controller.submit_job.assert_called_once()
            kept = self.timed.get(item['id'])
            self.assertEqual((kept['at'], kept['last_job_id'], kept['last_error']),
                             (self.now + 86400, 'job-1', failure and 'unavailable'))
        [told] = [i['data'] for i in self.server.feed.since(0) if i['event'] == 'announce']
        self.assertEqual((told['kind'], told['headline']), ('timed_failed', '「日报」没有做成，原因在任务页'))

    def test_a_time_that_comes_while_tasks_are_off_is_not_caught_up_when_they_are_on_again(self):
        item = self.timed.add(**WORK)
        self.now = item['at']
        with patch.dict(plugins.resolved, {'personal_agent': False}), self.assertNoLogs(level='WARNING'):
            self.server._timed_due()
        self.server._timed_due()
        self.controller.submit_job.assert_not_called()
        kept = self.timed.get(item['id'])
        self.assertEqual((kept['state'], kept['at'], kept['last_error']), ('on', item['at'] + 86400, 'plugin_off'))

    def test_work_waits_for_the_program_that_does_it_or_the_end_of_her_card_game_and_reminders_do_not(self):
        self.timed.add(**{**WORK, 'clock': '12:01'})
        self.timed.add('喝水', at=self.now + 60)
        self.now += 60
        jobs, self.controller.jobs = self.controller.jobs, None
        self.server._timed_due()
        self.controller.submit_job.assert_not_called()
        self.assertEqual([i['data']['kind'] for i in self.server.feed.since(0) if i['event'] == 'announce'], ['reminder_due'])
        self.controller.jobs = jobs
        with patch.object(self.server.spatial, 'at_table', return_value=True):
            self.server._timed_due()
        self.controller.submit_job.assert_not_called()
        self.server._timed_due()
        self.controller.submit_job.assert_called_once()

    def test_work_the_user_changes_while_it_starts_is_not_done_the_old_way(self):
        item = self.timed.add(**WORK)
        self.now = item['at']

        def changed(*args, **kwargs):
            self.timed.update(item['id'], {'instruction': '只看测试'})
            return self.submit(*args, **kwargs)
        self.controller.submit_job.side_effect = changed
        self.server._timed_due()
        kept = self.timed.get(item['id'])
        self.assertEqual((kept['last_job_id'], kept['last_error'], kept['at']), (None, None, item['at']))

    def test_reminders_are_delivered_before_work_starts(self):
        work = self.timed.add(**WORK)
        reminder = self.timed.add('喝水', at=work['at'])
        self.now = work['at']
        announced = []

        def starting(*args, **kwargs):
            announced.extend(i['data']['headline'] for i in self.server.feed.since(0) if i['event'] == 'announce')
            self.timed.snooze(reminder['id'], self.now + 900)
            return self.submit(*args, **kwargs)

        self.controller.submit_job.side_effect = starting
        self.server._timed_due()
        self.assertEqual(announced, ['日程提醒：喝水'])
        self.assertEqual(self.timed.get(reminder['id'])['at'], self.now + 900)

    def test_a_snooze_before_announcement_removes_only_that_firing(self):
        moved = self.timed.add('浇花', at=self.now + 60)
        kept = self.timed.add('喝水', at=self.now + 60)
        self.now += 60
        due = self.timed.due

        def snooze(*args):
            pending = due(*args)
            self.timed.snooze(moved['id'], self.now + 900)
            return pending

        with patch.object(self.timed, 'due', snooze):
            self.server._timed_due()
        [notice] = [i['data'] for i in self.server.feed.since(0) if i['event'] == 'announce']
        self.assertEqual((notice['headline'], list(notice['timed_revisions'])), ('日程提醒：喝水', [kept['id']]))

    def test_waking_delivers_what_fell_due_during_sleep_once(self):
        self.timed.add('喝水', at=self.now + 60)
        self.timed.add('吃药', clock='12:02')
        self.timed.add(**{**WORK, 'clock': '12:03'})
        self.server.user_now.coarse({'ts': self.now, 'edge': 'sleep', 'idle_s': 0})
        self.now += 31 * 3600
        self.server._timed_due()  # the ticker resumed before the wake event arrived
        [notice] = [i['data'] for i in self.server.feed.since(0) if i['event'] == 'announce']
        self.assertEqual((notice['kind'], len(notice['timed_revisions'])), ('reminder_due', 2))
        for ident, revision in notice['timed_revisions'].items():
            self.server.timed.seen(ident, revision)
        self.server.user_now.coarse({'ts': self.now, 'edge': 'wake', 'idle_s': 0})
        self.server._timed_due()
        self.assertEqual(self.controller.submit_job.call_count, 1)
        self.assertGreater(self.server.timed.next_due(), self.now)
        self.timed.add('开会', at=self.now + 60)
        self.now += 1200
        self.server.timed = Timed(self.db, clock=lambda: self.now)
        self.server._timed_due()
        self.assertEqual([i['data']['kind'] for i in self.server.feed.since(0) if i['event'] == 'announce'],
                         ['reminder_due', 'reminder_missed'])

    def test_a_quiet_reminder_survives_restart_before_the_stack_reads_it(self):
        path = Path(self.tmp.name) / 'inbox.json'
        self.server.inbox.keep(path, 'same-shell')
        self.server.avatar['visible'] = True
        self.server.gate.dnd = True
        self.timed.add('喝水', at=self.now + 60)
        self.now += 60
        self.server._timed_due()
        restored = Inbox(self.server.feed.publish)
        restored.keep(path, 'same-shell')
        self.assertEqual([row['text'] for row in restored.view()['recent']], ['日程提醒：喝水'])

        self.enterContext(patch.dict(plugins.resolved, {'personal_agent': False, 'light_ai': False}))
        self.server.inbox = restored
        first = self.timed.add('开会', at=self.now + 60)
        second = self.timed.add('买菜', at=self.now + 120)
        self.now += 1200
        self.server._timed_due()
        missed = [i['data'] for i in self.server.feed.since(0) if i['event'] == 'announce'][-1]
        self.server.stack_view.announce(missed)
        self.assertIn('开会', restored.view()['recent'][0]['text'])
        self.server.delete_timed(first['id'])
        self.assertEqual(restored.view()['recent'][0]['text'], '未触发的提醒：买菜（原定时间：12:03）')
        self.assertEqual([card['title'] for card in self.server.stack_view.view()['cards']], ['买菜（原定时间：12:03）'])
        replay = str(self.server.feed.since(0))
        self.assertNotIn('开会', replay)
        self.assertIn('买菜', replay)
        self.assertNotIn('开会', path.read_text(encoding='utf-8'))
        self.server.inbox = Inbox(self.server.feed.publish)
        self.server.inbox.keep(path, 'same-shell')
        self.assertEqual([row['text'] for row in self.server.inbox.view()['recent']],
                         ['未触发的提醒：买菜（原定时间：12:03）', '日程提醒：喝水'])
        self.server.delete_timed(second['id'])
        self.assertEqual([row['text'] for row in self.server.inbox.view()['recent']], ['日程提醒：喝水'])
        self.assertNotIn('买菜', str(self.server.feed.since(0)))

    def test_an_unseen_daily_reminder_has_a_card_after_restart_without_delaying_tomorrow(self):
        item = self.timed.add('喝水', clock='12:01')
        self.addCleanup(patch.stopall)
        for dances, posted in ((False, None), (False, False), (False, True), (True, None), (True, False), (True, True)):
            self.server.avatar['visible'] = dances
            patch.object(self.server.spatial, 'dancing', return_value=dances).start()
            self.server.gate.dnd = posted is None
            self.server.privacy_config = support.saved_config(self.tmp.name, system_notifications=posted is not None)[1]
            self.now = self.server.timed.next_due()
            before = self.server.feed.seq
            self.server._timed_due()
            [notice] = [i['data'] for i in self.server.feed.since(before) if i['event'] == 'announce']
            self.server.stack_view.announce(notice)
            if posted is not None:
                self.assertTrue(self.server.stack_view.presented(f"announce-{notice['seq']}", posted))
            timed = self.server.timed = Timed(self.db, clock=lambda: self.now)
            self.assertEqual(timed.next_due(), self.now + 86400)
            stack = self.server.stack_view = StackView(self.server.feed, ServerSources(self.server), lambda: notify(self.server),
                                                       self.server.inbox)
            with patch.dict(plugins.resolved, {'personal_agent': False, 'light_ai': False}):
                stack.refresh()
            cards = stack.view()['cards']
            self.assertEqual([(c['title'], c['at']) for c in cards], [] if posted else [('喝水', self.now * 1000)])
            if not posted:
                timed.seen(item['id'], cards[0]['timed_revisions'][item['id']])

    def test_the_chat_tool_adds_changes_starts_and_deletes_at_once(self):
        turn = self.turn()
        saved = turn.call('timed', {'action': 'add', **WORK})['saved']
        self.assertEqual(turn.call('timed', {'action': 'add', **WORK})['saved']['id'], saved['id'])  # the harness sent it again
        self.assertEqual([item['id'] for item in turn.call('timed', {'action': 'list'})['items']], [saved['id']])
        act = lambda action, **args: turn.call('timed', {'action': action, 'id': saved['id'], **args})  # noqa: E731
        self.assertEqual(act('pause')['saved']['state'], 'off')
        self.assertEqual(act('resume')['saved']['state'], 'on')
        self.assertEqual(act('change', text='晚报', clock='21:00', days=[7])['saved']['days'], [7])
        started = act('run_now')
        self.assertEqual((started['work_id'], started['saved']['last_job_id'], started['saved']['at']),
                         ('job-1', 'job-1', act('snooze', at='2026-11-08T21:00')['saved']['at']))
        self.assertEqual(act('delete')['deleted']['instruction'], WORK['instruction'])
        self.assertEqual((self.timed.list(), act('done')['error']['code']), ([], 'unknown_timed'))

    def test_a_reminder_turned_into_work_in_chat_reports_there_and_reads_the_folder_chosen_there(self):
        self.controller.workspace = SimpleNamespace(validate_scope=Mock())
        turn, here = self.turn('scope-1'), self.server.history.conversations.active
        ident = turn.call('timed', {'action': 'add', 'text': '日报', **DAILY})['saved']['id']
        turn.call('timed', {'action': 'change', 'id': ident, 'does': 'work', 'instruction': '总结今天的工作'})
        kept = self.timed.get(ident)
        self.assertEqual((kept['conversation_id'], kept['scope_id'], kept['days']), (here, 'scope-1', DAILY['days']))
        fetch(self.server, 'PUT', f'/timed/{ident}', {'scope_id': None})
        turn.call('timed', {'action': 'change', 'id': ident, 'does': 'work', 'text': '晚报'})
        self.assertIsNone(self.timed.get(ident)['scope_id'])

    def test_work_changed_to_a_reminder_cannot_run_in_chat(self):
        self.controller.workspace = SimpleNamespace(validate_scope=Mock())
        turn = self.turn('scope-1')
        ident = turn.call('timed', {'action': 'add', **WORK})['saved']['id']
        self.server.run_timed(self.timed.get(ident), ahead=True)
        self.controller.submit_job.reset_mock()
        self.assertEqual(fetch(self.server, 'PUT', f'/timed/{ident}', {'does': 'tell', 'text': '喝水'})[0], 200)
        result = turn.call('timed', {'action': 'run_now', 'id': ident})
        self.controller.submit_job.assert_not_called()
        self.assertIn('error', result)
        kept = self.timed.get(ident)
        for name in ('instruction', 'scope_id', 'conversation_id', 'last_job_id', 'last_run_at', 'last_error'):
            self.assertIsNone(kept[name], name)

    def test_a_reminder_cannot_become_work_while_tasks_are_off(self):
        with patch.dict(plugins.resolved, {'personal_agent': False}):
            saved = fetch(self.server, 'POST', '/timed', {'text': '日报', **DAILY})[1]['entry']
            change = {'does': 'work', 'instruction': WORK['instruction']}
            self.assertEqual(fetch(self.server, 'PUT', '/timed/' + saved['id'], change), (409, {'error': 'plugin_off'}))
        self.assertEqual(self.timed.list(), [saved])

    def test_reordered_reminder_arguments_retry_a_failed_add_and_reuse_a_saved_one(self):
        turn = self.turn()
        args = {'action': 'add', 'text': '喝水', 'in_seconds': 90}
        with patch.object(self.server, 'add_timed', side_effect=ValueError('unavailable')):
            self.assertEqual(turn.call('timed', args)['error']['code'], 'unavailable')
        saved = turn.call('timed', args)['saved']
        again = turn.call('timed', {'in_seconds': 90, 'text': '喝水', 'action': 'add'})
        self.assertEqual([item['id'] for item in self.timed.list()], [saved['id']])
        self.assertEqual(again['saved'], saved)

    def test_the_chat_tool_takes_one_time_and_counts_seconds_from_the_call(self):
        turn = self.turn()
        add = lambda **args: turn.call('timed', {'action': 'add', 'text': '喝水', **args})  # noqa: E731
        saved = add(in_seconds=90)['saved']
        self.assertEqual(self.timed.get(saved['id'])['at'], self.now + 90)
        self.assertEqual(add(at='2026-11-04T13:00')['saved']['at'], datetime.fromtimestamp(self.now + 3600).astimezone().isoformat())
        for args, code in (({}, 'invalid_time'), ({'in_seconds': 60, 'clock': '09:00'}, 'invalid_time'), ({'at': 'soon'}, 'invalid_time'),
                           ({'in_seconds': 60, 'at': '2026-11-04T13:00'}, 'invalid_time'), ({'at': '2026-11-04T11:00'}, 'time_passed')):
            self.assertEqual(add(**args)['error']['code'], code, args)
        self.assertEqual(len(self.timed.list()), 2)

    def turn(self, scope_id=None):
        self.controller.server = self.server
        self.controller.knowledge = lambda: SimpleNamespace(sanitize=lambda value, **kw: value)
        turn = OrchestrationTurn(self.controller, '每天写日报', {}, self.server.character, scope_id, 'run-1')
        turn.open(lambda: True)
        return turn

    def test_a_revoked_folder_pauses_the_work_and_says_why(self):
        self.controller.workspace = SimpleNamespace(validate_scope=Mock())
        item = self.server.add_timed(scope_id='old', **WORK)
        self.controller.workspace.validate_scope.side_effect = ValueError('scope_revoked')
        self.now = item['at']
        self.server._timed_due()
        self.controller.submit_job.assert_not_called()
        [kept] = fetch(self.server, 'GET', '/timed')[1]['timed']
        self.assertEqual((kept['last_error'], kept['state']), ('scope_revoked', 'off'))
        self.assertEqual(fetch(self.server, 'POST', f"/timed/{item['id']}/run"), (409, {'error': 'scope_revoked'}))
        self.assertEqual(fetch(self.server, 'PUT', f"/timed/{item['id']}", {'text': '周报'}), (400, {'error': 'scope_revoked'}))
        self.assertEqual(self.timed.get(item['id'])['text'], '日报')
        self.assertEqual(fetch(self.server, 'PUT', f"/timed/{item['id']}", {'scope_id': None})[0], 200)
        self.assertEqual(fetch(self.server, 'POST', f"/timed/{item['id']}/run")[0], 202)
        self.assertIsNone(self.timed.get(item['id'])['last_error'])

    def test_an_edit_that_needs_what_the_entry_no_longer_is_changes_nothing(self):
        entry = self.timed.add(text='喝水', at=self.now + 60)
        for changes in ({'clock': '19:00'}, {'days': [6]}, {'instruction': '买水'}, {'scope_id': None}, {'conversation_id': None}):
            with self.subTest(changes):
                self.assertEqual(fetch(self.server, 'PUT', '/timed/' + entry['id'], changes), (409, {'error': 'timed_changed'}))
        self.assertEqual(self.timed.list(), [entry])
        whole = {'clock': '19:00', 'days': [6], 'does': 'work', 'instruction': '买水'}
        self.assertEqual(fetch(self.server, 'PUT', '/timed/' + entry['id'], whole)[0], 200)

    def test_deleting_an_entry_deletes_its_receipt(self):
        self.server.load_receipts(self.db)
        kept = fetch(self.server, 'POST', '/timed', WORK, headers={'Idempotency-Key': 'save-2'})[1]['entry']
        created = fetch(self.server, 'POST', '/timed', WORK, headers={'Idempotency-Key': 'save-1'})[1]['entry']
        self.assertEqual(fetch(self.server, 'DELETE', '/timed/' + created['id']), (200, {'deleted': True}))
        self.assertEqual(self.db.execute('SELECT key FROM idempotency_receipts').fetchall(), [('save-2',)])
        self.assertEqual(fetch(self.server, 'POST', '/timed', WORK, headers={'Idempotency-Key': 'save-1'})[0], 201)
        self.assertEqual(len(self.timed.list()), 2)
        self.assertNotEqual(kept['id'], created['id'])

    def test_failed_receipt_deletion_keeps_the_entry(self):
        self.server.load_receipts(self.db)
        headers = {'Idempotency-Key': 'save'}
        saved = fetch(self.server, 'POST', '/timed', WORK, headers=headers)[1]['entry']
        self.db.execute("CREATE TEMP TRIGGER fail BEFORE DELETE ON idempotency_receipts BEGIN SELECT RAISE(ABORT, 'busy'); END")
        with self.assertRaisesRegex(sqlite3.IntegrityError, 'busy'):
            self.server.delete_timed(saved['id'])
        self.assertEqual(self.timed.list(), [saved])

    def test_a_duplicate_of_a_save_that_failed_is_not_told_it_was_saved(self):
        self.server.load_receipts(self.db)
        answers, twins, add = [], [], self.timed.add

        def send():
            answers.append(fetch(self.server, 'POST', '/timed', WORK, headers={'Idempotency-Key': 'save'})[0])

        def failing(*args, stored, **fields):
            def told(ident):
                stored(ident)
                twins.append(threading.Thread(target=send))
                twins[0].start()
                time.sleep(.1)  # it waits for the answer of the first
                raise sqlite3.OperationalError('disk full')
            return add(*args, stored=told, **fields)
        with patch.object(self.timed, 'add', failing), patch.object(self.server, 'handle_error'):
            send()
            twins[0].join(support.HANG)
        self.assertEqual((answers, self.timed.list()), ([500, 500], []))

    def test_retry_after_an_edit_returns_the_current_entry_without_storing_the_old_words(self):
        self.server.load_receipts(self.db)
        headers = {'Idempotency-Key': 'save'}
        saved = fetch(self.server, 'POST', '/timed', WORK, headers=headers)[1]['entry']
        changed = self.server.change_timed(saved['id'], {'text': '周报', 'instruction': '总结本周'})
        self.assertNotIn(WORK['text'], self.db.execute('SELECT answer FROM idempotency_receipts').fetchone()[0])
        self.assertEqual(fetch(self.server, 'POST', '/timed', WORK, headers=headers), (201, {'entry': changed}))
        with self.db:
            self.db.execute("UPDATE idempotency_receipts SET answer = json_set(answer, '$[1].entry.text', ?,"
                            " '$[1].entry.instruction', ?)", (WORK['text'], WORK['instruction']))
        self.server._receipts.clear()
        self.server.load_receipts(self.db)
        self.assertEqual(fetch(self.server, 'POST', '/timed', WORK, headers=headers), (201, {'entry': changed}))
        [answer] = self.db.execute('SELECT answer FROM idempotency_receipts').fetchone()
        self.assertNotIn(WORK['text'], answer)
        self.assertNotIn(WORK['instruction'], answer)

    def test_deletion_as_soon_as_creation_is_published_leaves_no_receipt(self):
        self.server.load_receipts(self.db)

        def delete():
            self.timed.changed = lambda: None
            self.server.delete_timed(self.timed.list()[0]['id'])

        self.timed.changed = delete
        fetch(self.server, 'POST', '/timed', WORK, headers={'Idempotency-Key': 'save'})
        self.assertEqual(self.timed.list(), [])
        self.assertEqual(self.db.execute('SELECT answer FROM idempotency_receipts').fetchall(), [])
        self.assertEqual(fetch(self.server, 'POST', '/timed', WORK, headers={'Idempotency-Key': 'save'})[0], 201)
        self.assertEqual(len(self.timed.list()), 1)
