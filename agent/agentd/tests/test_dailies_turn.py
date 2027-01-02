"""The games' dailies as the user meets them: asked for in chat, on the status column, on a card and in the settings page."""
import sys
from unittest.mock import Mock, patch

from support import enable_plugins, until
from character.gate import UNSEEN
from daemon.line import Line
from infra import plugins
from observation import desktop_presence
from play import maa_cli
from play.dailies import Run
import test_character_agent_integration as integration
from test_character_agent_runtime import chat


class DailiesTurnTests(integration.IntegrationFixture):
    def setUp(self):
        super().setUp()
        none = patch.object(maa_cli, 'MAA_NAMES', ())  # the one this computer may have
        none.start()
        self.addCleanup(none.stop)

    def ran(self, state, *tasks, game='endfield'):
        run = Run(self.server.dailies[game], '日常')
        run.state, run.items = state, [{'name': name, 'state': how} for name, how in tasks]
        return run

    def asks(self, *calls):
        results = []

        def script(session, prompt, options):
            for action, *game in calls:
                results.append((yield from session.use(options, 'game_dailies', {'action': action, **({'game': game[0]} if game else {})})))
            yield from chat(session, prompt, options)
        self.script = script
        self.line('帮我清日常')
        return results

    def game(self, name, **methods):
        change = patch.multiple(self.server.dailies[name], **methods)
        change.start()
        self.addCleanup(change.stop)

    def test_she_starts_the_named_game_when_asked_and_says_what_keeps_it_from_starting(self):
        [endfield, arknights] = self.asks(('start', 'endfield'), ('start', 'arknights'))
        self.assertEqual([r['error']['code'] for r in (endfield, arknights)], ['no_folder', 'no_program'])
        self.assertIn('Game Dailies', endfield['error']['message'])
        self.assertIn('download', endfield['error']['message'])  # it may not be on this computer at all
        self.assertIn('maa-cli', arknights['error']['message'])
        start = Mock()
        self.game('arknights', start=start, newest=self.ran('opening').public)
        [started, again] = self.asks(('start', 'arknights'), ('start', 'arknights'))
        start.assert_called_once_with()
        self.assertEqual((started['runs']['arknights']['state'], again), ('opening', started))

    def test_without_a_game_named_she_starts_the_one_picked_on_the_page(self):
        [first] = self.asks(('start',))
        self.assertEqual((first['error']['game'], first['error']['code']), ('endfield', 'no_folder'))
        enable_plugins(self, 'game_dailies')
        self.assertEqual(self.request('PUT', '/dailies', {'game': 'arknights'})[1]['game'], 'arknights')
        start = Mock()
        self.game('arknights', start=start, newest=self.ran('opening').public)
        [picked] = self.asks(('start',))
        start.assert_called_once_with()
        self.assertEqual(list(picked['runs']), ['arknights'])

    def test_a_page_that_follows_one_game_starts_no_program_of_the_other(self):
        enable_plugins(self, 'game_dailies')
        run = self.ran('running', ('收取邮件', 'succeeded'), ('基建收菜', 'running'))
        self.game('endfield', current=lambda: run)
        self.server.dailies['arknights'].choose(program=sys.executable)
        with patch.object(maa_cli, 'ask', return_value=None) as ask:
            self.assertEqual(self.request('GET', '/dailies/run'), (200, {'endfield': run.public(), 'arknights': None}))
            ask.assert_not_called()
            self.request('GET', '/dailies')
            ask.assert_called()

    def test_a_stop_without_a_game_named_stops_what_runs(self):
        [refused] = self.asks(('stop',))
        self.assertEqual(refused['error']['code'], 'not_running')
        run, stop = self.ran('running', game='arknights'), Mock()
        self.game('arknights', current=lambda: run, stop=stop)
        [stopped] = self.asks(('stop',))
        stop.assert_called_once_with()
        self.assertEqual(list(stopped['runs']), ['arknights'])
        # A run that ends just before its stop leaves the other one to be stopped.
        ended, stop = self.ran('done', game='endfield'), Mock()
        self.game('endfield', current=lambda: ended, stop=Mock(side_effect=ValueError('not_running')))
        self.game('arknights', stop=stop)
        [stopped] = self.asks(('stop',))
        stop.assert_called_once_with()
        self.assertEqual(list(stopped['runs']), ['endfield', 'arknights'])

    def test_the_configurations_are_named_when_the_picked_one_is_gone(self):
        self.game('endfield', start=Mock(side_effect=ValueError('config_gone')), public=lambda: {'configs': ['周本', '月卡']})
        [refused] = self.asks(('start', 'endfield'))
        self.assertEqual(refused['error']['configurations'], ['周本', '月卡'])

    def test_she_reads_the_tasks_and_changes_one_and_hears_what_does_not_go(self):
        results = []

        def script(session, prompt, options):
            for args in ({'game': 'arknights'}, {'game': 'arknights', 'task': 'Fight', 'options': [{'option': 'stage', 'values': ['CE-6']}]},
                         {'game': 'arknights', 'on': False}, {'game': 'arknights', 'task': 'Gacha', 'on': True}, {}):
                results.append((yield from session.use(options, 'game_dailies_setup', args)))
            yield from chat(session, prompt, options)
        self.script = script
        before = self.server.feed.seq
        self.line('刷理智改成 CE-6')
        listed, changed, *refused = results
        self.assertEqual([task['task'] for task in listed['tasks']], ['StartUp', 'Recruit', 'Infrast', 'Mall', 'Fight', 'Award'])
        self.assertEqual(changed['changed'][0]['now'], ['CE-6'])
        self.assertEqual(self.server.dailies['arknights'].public()['stage'], 'CE-6')
        self.assertEqual([i['data']['keys'] for i in self.server.feed.since(before) if i['event'] == 'settings_changed'], [['dailies']])
        self.assertEqual([r['error']['code'] for r in refused], ['no_task', 'no_task', 'no_folder'])
        self.assertEqual(len(refused[1]['error']['tasks']), 6)
        self.assertNotIn('MaaEnd', refused[1]['error']['message'])  # which plays the other game
        for answer in (listed, changed):  # there is no maa-cli here: what she changed does not run yet
            self.assertIn('maa-cli', answer['cannot_start'])
        self.game('arknights', public=lambda: {'problem': None})
        results.clear()
        self.line('刷理智改成 CE-6')
        self.assertNotIn('cannot_start', {**results[0], **results[1]})

    def test_a_chat_starts_without_them_and_loads_them_when_the_talk_turns_to_dailies(self):
        self.line('今天天气不错')
        later = {d['name']: d.get('deferred') for d in self.definitions[-1]}
        self.assertEqual((later['game_dailies'], later['game_dailies_setup']), (True, True))

    def test_her_own_lines_do_not_start_it(self):
        results = []

        def script(session, prompt, options):
            results.append((yield from session.use(options, 'game_dailies', {'action': 'start'})))
            yield from chat(session, prompt, options)
        self.script = script
        self.controller.prepare('gift-1', 'hello', Line(self.server), self.server.turn_generation, 'gift', {'remember': True, 'trace_generation': None})
        self.assertEqual(results[0]['error']['code'], 'tool_not_allowed_in_mode')

    def test_switched_off_there_is_no_tool_and_no_page(self):
        with patch.dict(plugins.resolved, game_dailies=False):
            self.line('帮我清日常')
            self.assertFalse({'game_dailies', 'game_dailies_setup'} & {d['name'] for d in self.definitions[-1]})
            self.assertEqual(self.request('GET', '/dailies'), (409, {'error': 'plugin_off', 'plugin': 'game_dailies'}))

    def test_a_run_is_on_the_status_column_until_it_ends(self):
        self.assertEqual(desktop_presence.snapshot(self.server)['dailies'], [])
        run = self.ran('running', ('收取邮件', 'succeeded'), ('信用商店', 'running'), ('送礼', 'pending'))
        begins = self.ran('preparing', game='arknights')
        self.game('endfield', current=lambda: run)
        self.assertEqual(desktop_presence.snapshot(self.server)['dailies'],
                         [{'game': 'endfield', 'task': '信用商店', 'done': 1, 'total': 3, 'stopping': False}])
        self.assertEqual(self.request('GET', '/running'), (200, {'running': ['dailies']}))  # a restart waits for it
        self.game('arknights', current=lambda: begins)
        self.assertEqual([row['game'] for row in desktop_presence.snapshot(self.server)['dailies']], ['endfield', 'arknights'])

    def steps(self, run):
        """What the model is given for a line on the run's last step, or None when she says nothing."""
        given = []

        def script(session, prompt, options):
            given.append(str(prompt))
            yield from chat(session, prompt, options)
        self.script = script
        self.server.tell_dailies_step(run)
        until(self, lambda: not self.server._live_lines, message='the line does not end')
        return given[0] if given else None

    def test_without_a_character_no_step_is_told_and_the_run_goes_on(self):
        enable_plugins(self, 'game_dailies')
        run = self.ran('running', ('收取邮件', 'succeeded'), ('信用商店', 'running'))
        self.game('endfield', current=lambda: run)
        self.server.memory.set_setting('dailies_progress', '1')
        self.server.gate.user = lambda: UNSEEN
        with patch.object(self.server, 'character', None):
            self.server.tell_dailies_step(run)
        self.assertFalse(self.server._live_lines)

    def test_she_tells_of_a_task_as_it_ends_once_the_user_wants_it(self):
        enable_plugins(self, 'game_dailies')
        run = self.ran('running', ('收取邮件', 'succeeded'), ('信用商店', 'running'), ('送礼', 'pending'))
        self.game('endfield', current=lambda: run)
        self.server.gate.user = lambda: {**UNSEEN, 'doing': 'gaming', 'stage': 'quiet', 'flags': {'fullscreen': True, 'user_speaking': False}}
        self.assertIsNone(self.steps(run))
        self.assertTrue(self.request('PUT', '/dailies', {'game': 'endfield', 'tell_progress': True})[1]['tell_progress'])
        self.server.gate.dnd = True
        self.assertIsNone(self.steps(run))
        self.server.gate.dnd = False
        run.items = [{**item, 'state': state} for item, state in zip(run.items, ('succeeded', 'failed', 'pending'))]
        given = self.steps(run)
        for told in ('收取邮件: worked', '信用商店: did not work', 'Next, begun or not yet: 送礼', '1 of 3'):
            self.assertIn(told, given)
        run.stop = True
        run.items = [*run.items[:2], {'name': '送礼', 'state': 'succeeded'}]
        self.assertIsNone(self.steps(run), 'a run being stopped')

    def test_a_full_screen_that_is_not_the_run_s_own_game_is_not_talked_over(self):
        self.server.memory.set_setting('dailies_progress', '1')
        run = self.ran('running', ('开始游戏', 'succeeded'), ('公开招募', 'running'), game='arknights')
        self.game('arknights', current=lambda: run)
        self.server.gate.user = lambda: {**UNSEEN, 'doing': 'watching', 'stage': 'quiet', 'flags': {'fullscreen': True, 'user_speaking': False}}
        self.assertIsNone(self.steps(run))
        self.server.gate.user = lambda: UNSEEN
        self.assertIn('公开招募', self.steps(run))

    def test_without_an_engine_a_step_is_told_in_set_words(self):
        self.server.memory.set_setting('dailies_progress', '1')
        run = self.ran('running', ('收取邮件', 'succeeded'), ('信用商店', 'failed'), ('送礼', 'running'))
        self.game('endfield', current=lambda: run)
        before = self.server.feed.seq
        with patch.object(self.server, '_line_lane', return_value=False):
            self.assertIsNone(self.steps(run))
        self.assertEqual(''.join(i['data']['text_delta'] for i in self.server.feed.since(before) if i['event'] == 'line'),
                         '收取邮件做好了。信用商店没做成。接着做送礼。')

    def test_a_task_that_failed_is_on_a_card_that_stays_and_in_her_words(self):
        self.server.gate.enabled = True
        before = self.server.feed.seq
        said = '终末地的「日常」跑完了，2 项里有 1 项没做成：信用商店。原因写在 MaaEnd 的日志里'
        self.server.tell_dailies(self.ran('failed', ('收取邮件', 'succeeded'), ('信用商店', 'failed')))
        until(self, lambda: any(i['event'] == 'line' and i['data']['final'] for i in self.server.feed.since(before)), message='no line beside her')
        self.assertEqual(''.join(i['data']['text_delta'] for i in self.server.feed.since(before) if i['event'] == 'line'), said)
        [told] = [i['data'] for i in self.server.feed.since(before) if i['event'] == 'announce']
        self.assertEqual((told['kind'], told['headline']), ('dailies_failed', said))
        self.assertEqual(self.card(told)['kind'], 'error')
        self.assertEqual(integration.history_rows(self.server.history)[-1]['reply'], said)

    def test_a_run_that_worked_is_on_a_card_of_its_own(self):
        self.server.announce = Mock()
        self.server.tell_dailies(self.ran('succeeded', ('收取邮件', 'succeeded')))
        [[told]] = [call.args for call in self.server.announce.call_args_list]
        self.assertEqual(self.card({**told, 'seq': 1, 'state': 'progress'})['variant'], 'done')

    def card(self, told):
        self.server.stack_view.announce(told)
        self.server.stack_view.refresh()
        [card] = [c for c in self.server.stack_view.view()['cards'] if c.get('title') == told['headline']]
        return card

    def test_the_page_sets_up_each_game_by_itself_and_hears_why_one_cannot_start(self):
        enable_plugins(self, 'game_dailies')
        status, shown = self.request('GET', '/dailies')
        self.assertEqual((status, shown['endfield']), (200, {'problem': 'no_folder', 'folder': None, 'configs': [], 'config': None, 'run': None, 'last': None}))
        folder = str(self.inputs)
        self.assertEqual(self.request('PUT', '/dailies', {'game': 'endfield', 'folder': folder}),
                         (200, {**shown, 'game': 'endfield', 'endfield': {**shown['endfield'], 'folder': folder, 'problem': 'not_found'}}))
        saved = self.request('PUT', '/dailies', {'game': 'arknights', 'tasks': ['Award'], 'stage': 'CE-6'})[1]
        self.assertEqual((saved['arknights']['tasks'], saved['arknights']['stage'], saved['endfield']['folder']), (['Award'], 'CE-6', folder))
        self.assertEqual(self.request('POST', '/dailies/run', {'game': 'arknights', 'action': 'start'}), (409, {'error': 'no_program'}))
        self.assertEqual(self.request('POST', '/dailies/run', {'game': 'endfield', 'action': 'stop'}), (409, {'error': 'not_running'}))
