"""Codex approval requests against a fake app-server; no model calls."""
import asyncio
from pathlib import Path
import sys
import unittest
from unittest.mock import AsyncMock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from character_agent.harness.codex_client import AppServer
from character_agent.harness.codex_runner import CodexRunner
from character_agent.harness.runner import ASKED_NOW
from character_agent.harness.stdio import RpcError


class ProtocolFake(AppServer):
    def __init__(self, handler):
        super().__init__([], {}, '.', handler)
        self.writes = []

    async def write(self, message):
        self.writes.append(message)


class NativeRequestTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.runner = CodexRunner({}, {})
        self.runner.thread_id, self.runner.turn_id = 'thread', 'turn'
        self.runner.active = {'id': 'run', 'cancelled': False}
        self.events = []
        self.runner.emit = self.events.append
        self.client = self.runner.client = ProtocolFake(self.runner.server_request)

    async def test_a_stop_reaches_only_the_turn_that_still_runs(self):
        def tell(ident, status, **scope):
            self.client.dispatch({"method": "turn/" + status, "params": {**scope, "turn": {"id": ident}}})

        late, live = [asyncio.create_task(self.client.begin_turn({"threadId": "main"})) for _ in range(2)]
        await asyncio.sleep(0)
        tell("old", "started")
        tell("old", "completed")
        tell("new", "started", threadId="sub")
        for start, ident in zip(self.client.writes, ("old", "new")):
            self.client.dispatch({"id": start["id"], "result": {"turn": {"id": ident}}})
        await asyncio.gather(late, live)
        self.client.writes.clear()
        await self.client.interrupt("main", "old", timeout=1)
        stop = asyncio.create_task(self.client.interrupt("main", "new"))
        await asyncio.sleep(0)
        self.assertFalse(self.client.writes)
        tell("new", "started")
        await asyncio.sleep(0)
        [request] = self.client.writes
        self.assertEqual(request["params"], {"threadId": "main", "turnId": "new"})
        self.client.dispatch({"id": request["id"], "result": {}})
        await stop

    async def approval(self, ident, method, params, option_id, run_id='run'):
        task = asyncio.create_task(self.client.answer({'id': ident, 'method': method, 'params': {
            'threadId': 'thread', 'turnId': 'turn', 'itemId': 'item', 'startedAtMs': 0, **params}}))
        await asyncio.sleep(0)
        [frame] = [event for event in self.events if event['type'] == 'permission_request']
        self.assertEqual(frame['run_id'], run_id)
        self.assertEqual([option['option_id'] for option in frame['options']], ['allow_once', 'reject_once'])
        self.runner.permissions[frame['request_id']][1].set_result((option_id, None))
        await task
        self.events.clear()
        return frame, self.client.writes.pop()

    async def declined(self, method, params, result):
        """The request is answered with result, and no card asks the user."""
        await self.client.answer({'id': 1, 'method': method, 'params': {'threadId': 'thread', 'turnId': 'turn', **params}})
        self.assertFalse(self.events)
        self.assertEqual(self.client.writes.pop(), {'id': 1, 'result': result})

    async def test_native_approvals_reach_the_user_card(self):
        self.runner.config['native_tools'] = True
        frame, reply = await self.approval(20, 'item/commandExecution/requestApproval',
                                           {'command': 'touch x.txt', 'cwd': '/work'}, 'allow_once')
        self.assertEqual((frame['title'], frame['kind'], frame['locations']), ('touch x.txt', 'execute', ['/work']))
        self.assertEqual(reply, {'id': 20, 'result': {'decision': 'accept'}})
        _, reply = await self.approval(21, 'item/fileChange/requestApproval', {'reason': 'edit'}, 'reject_once')
        self.assertEqual(reply, {'id': 21, 'result': {'decision': 'decline'}})
        grant = {'network': {'enabled': True}}
        for answer, given in (('allow_once', grant), (None, {})):
            _, reply = await self.approval(22, 'item/permissions/requestApproval',
                                           {'cwd': '/work', 'permissions': grant}, answer)
            self.assertEqual(reply, {'id': 22, 'result': {'permissions': given, 'scope': 'turn'}})

    async def test_a_stopped_run_declines_its_open_approval(self):
        self.runner.config['native_tools'] = True
        task = asyncio.create_task(self.client.answer({'id': 24, 'method': 'item/commandExecution/requestApproval', 'params': {
            'threadId': 'thread', 'turnId': 'turn', 'itemId': 'item', 'startedAtMs': 0, 'command': 'ls'}}))
        await asyncio.sleep(0)
        self.assertTrue(self.runner.cancel_active('run'))
        await task
        self.assertEqual(self.client.writes, [{'id': 24, 'result': {'decision': 'decline'}}])

    def reviewed(self, status, action):
        return 'item/autoApprovalReview/completed', {'threadId': 'thread', 'turnId': self.runner.turn_id, 'review': {'status': status}, 'action': action}

    async def test_what_codexs_own_reviewer_refused_is_asked_once_and_goes_on_in_a_second_turn_on_the_users_yes(self):
        self.runner.config.update(native_tools=True, output_schema=None, auth_mode='existing_login', workspace_dir='/work', approval_mode='auto')
        self.runner.approval_mode = 'auto'
        push = {'type': 'command', 'command': 'git push', 'cwd': '/work', 'source': 'shell'}
        for option_id, turns in (('allow_once', 2), ('reject_once', 1), (None, 1)):
            with self.subTest(option_id):
                self.events.clear()
                run = self.runner.active = {'id': 'run', 'cancelled': False}
                said = []

                async def request(method, params, timeout=30):
                    said.append(params['input'][0]['text'])
                    return {'turn': {'id': f'turn-{len(said)}'}}
                self.client.request = request
                task = asyncio.create_task(self.runner.run({'prompt': 'Send it', 'folders': []}))
                await asyncio.sleep(0.01)
                for event in (self.reviewed('approved', {**push, 'command': 'ls'}), self.reviewed('denied', push), self.reviewed('denied', push),
                              ('turn/completed', {'threadId': 'thread', 'turn': {'id': 'turn-1', 'status': 'completed'}})):
                    self.client.events.put_nowait(event)
                await asyncio.sleep(0.01)
                [frame] = [event for event in self.events if event['type'] == 'permission_request']
                self.assertEqual((frame['title'], frame['kind'], frame['raw_input'], frame['refused']),
                                 ('git push', 'execute', {'command': 'git push'}, True))
                if option_id is None:
                    self.runner.cancel_active('run')
                else:
                    self.runner.permissions[frame['request_id']][1].set_result((option_id, None))
                await asyncio.sleep(0.01)
                if turns == 2:
                    self.client.events.put_nowait(('turn/completed', {'threadId': 'thread', 'turn': {'id': 'turn-2', 'status': 'completed'}}))
                await asyncio.wait_for(task, 5)
                self.assertEqual(self.events[-1]['subtype'], 'cancelled' if option_id is None else 'success')
                self.assertEqual(len(said), turns)
                self.assertTrue(turns == 1 or said[1].endswith('git push'), said)
                self.assertIsNone(self.runner.active)

    async def test_a_new_approval_mode_reaches_the_turn_under_way_and_one_that_did_all_unasked_goes_on_in_a_turn_that_asks(self):
        self.runner.effective = {'sandbox_workspace_write': {'network_access': True}}
        for started, mode, reviewer, turns in (('ask', 'auto', 'auto_review', 1), ('auto', 'ask', 'user', 1), ('ask', 'all', 'user', 1), ('all', 'ask', None, 2)):
            with self.subTest(started, mode=mode):
                self.events.clear()
                self.runner.config.update(native_tools=True, output_schema=None, auth_mode='existing_login', workspace_dir='/work', approval_mode=started)
                self.runner.approval_mode = started
                self.runner.active = {'id': 'run', 'cancelled': False}
                asked, begun = [], []

                async def request(method, params, timeout=30):
                    asked.append((method, params))
                    if method == 'turn/start':
                        begun.append(params)
                        return {'turn': {'id': f'turn-{len(begun)}'}}

                async def interrupt(thread_id, turn_id, timeout=30):
                    self.client.events.put_nowait(('turn/completed', {'threadId': 'thread', 'turn': {'id': turn_id, 'status': 'interrupted'}}))
                self.client.request, self.client.interrupt = request, interrupt
                task = asyncio.create_task(self.runner.run({'prompt': 'Tidy up', 'folders': ['/project']}))
                await asyncio.sleep(0.01)
                self.runner.config['approval_mode'] = mode
                await self.runner.apply_approval_mode()
                await asyncio.sleep(0.01)
                self.assertFalse(task.done())
                self.assertEqual([params['approvalsReviewer'] for method, params in asked if method == 'turn/settings/update'], [reviewer] if reviewer else [])
                self.client.events.put_nowait(('turn/completed', {'threadId': 'thread', 'turn': {'id': f'turn-{turns}', 'status': 'completed'}}))
                await asyncio.wait_for(task, 5)
                self.assertEqual((self.events[-1]['success'], [turn['runtimeWorkspaceRoots'] for turn in begun]), (True, [['/work', '/project']] * turns))
                if turns == 2:
                    self.assertEqual((begun[1]['approvalPolicy'], begun[1]['sandboxPolicy']['type'], begun[1]['sandboxPolicy']['networkAccess']),
                                     ('on-request', 'workspaceWrite', True))

    async def test_a_replacement_turn_keeps_each_unread_instruction(self):
        self.runner.config.update(native_tools=True, workspace_dir='/work', approval_mode='all')
        self.runner.approval_mode = 'all'
        self.client.interrupt = AsyncMock()
        self.client.request = AsyncMock(side_effect=[{'turn': {'id': 'first'}}, {}, {}, {}, {}, {'turn': {'id': 'second'}}])
        task = asyncio.create_task(self.runner.run({'prompt': 'Write', 'folders': []}))
        await asyncio.sleep(0)
        for index, words in enumerate(('Stop after the drafts', 'Check them', 'Stop', 'Stop after the drafts')):
            await self.runner.steer({'run_id': 'run', 'steer_id': str(index), 'text': words})
        self.client.events.put_nowait(('item/completed', {'threadId': 'thread', 'turnId': 'first', 'item': {
            'type': 'userMessage', 'id': 'u', 'content': [{'type': 'text', 'text': 'Stop after the drafts'},
                                                         {'type': 'text', 'text': 'Check them'}]}}))
        self.runner.config['approval_mode'] = 'ask'
        await self.runner.apply_approval_mode()
        for ident, status in (('first', 'interrupted'), ('second', 'completed')):
            self.client.events.put_nowait(('turn/completed', {'threadId': 'thread', 'turn': {'id': ident, 'status': status}}))
        await asyncio.wait_for(task, 5)
        self.assertTrue(self.events[-1]['success'])
        prompt = self.client.request.call_args.args[1]['input'][0]['text']
        self.assertEqual(prompt.split('\n\n')[1:], ['Stop', 'Stop after the drafts'])

    async def test_a_message_read_before_the_steer_reply_is_accepted_before_the_run_ends(self):
        task = asyncio.create_task(self.runner.run({'prompt': 'Write', 'folders': []}))
        await asyncio.sleep(0)
        self.client.dispatch({'id': self.client.writes[0]['id'], 'result': {'turn': {'id': 'turn'}}})
        await asyncio.sleep(0)
        steer = self.client.serve(self.runner.steer({'run_id': 'run', 'steer_id': 's', 'text': 'Stop'}))
        await asyncio.sleep(0)
        self.client.dispatch({'method': 'item/completed', 'params': {'threadId': 'thread', 'turnId': 'turn', 'item': {
            'type': 'userMessage', 'id': 'u', 'content': self.client.writes[-1]['params']['input']}}})
        self.client.dispatch({'method': 'turn/completed', 'params': {'threadId': 'thread', 'turn': {'id': 'turn', 'status': 'completed'}}})
        await task
        self.assertEqual([e['accepted'] for e in self.events if e['type'] == 'steer_result'], [True])
        self.assertTrue(steer.done())

    async def start_with_helper(self, approval_mode='ask', thread='helper', **config):
        self.runner.config.update(native_tools=True, workspace_dir='/work', approval_mode=approval_mode, **config)
        self.client.request = AsyncMock(return_value={'turn': {'id': 'main'}})
        task = asyncio.create_task(self.runner.run({'prompt': 'Write', 'folders': []}))
        await asyncio.sleep(0)
        self.client.dispatch({'method': 'turn/started', 'params': {'threadId': thread, 'turn': {'id': 'sub'}}})
        await asyncio.sleep(0)
        return task

    async def finish_reply(self, task):
        self.client.dispatch({'method': 'turn/completed', 'params': {'threadId': 'thread', 'turn': {'id': 'main', 'status': 'completed'}}})
        await task

    async def test_stop_during_the_next_reply_also_stops_the_previous_helper(self):
        task = await self.start_with_helper()
        await self.finish_reply(task)
        self.runner.active = {'id': 'next', 'cancelled': False}
        task = asyncio.create_task(self.runner.run({'prompt': 'More', 'folders': []}))
        await asyncio.sleep(0)
        self.client.dispatch({'method': 'turn/started', 'params': {'threadId': 'thread', 'turn': {'id': 'main'}}})
        await self.runner.interrupt('next')
        await self.finish_reply(task)
        self.assertEqual(self.events[-1]['subtype'], 'cancelled')
        self.assertCountEqual([call.args[1]['threadId'] for call in self.client.request.call_args_list
                               if call.args[0] == 'turn/interrupt'], ['helper', 'thread'])

    async def test_a_helper_that_just_finished_can_refuse_stop_without_closing_chat(self):
        task = await self.start_with_helper()
        await self.finish_reply(task)
        self.client.request.side_effect = RpcError(self.client.REJECTED, {'message': 'no active turn to interrupt'})
        await self.runner.interrupt(None)
        self.client.request.side_effect = None
        self.runner.start_client = AsyncMock()
        self.runner.queue.put_nowait({'type': 'query', 'run_id': 'next', 'prompt': 'More', 'folders': []})
        self.runner.queue.put_nowait(None)
        await self.runner.serve()
        await asyncio.sleep(0)
        self.assertEqual(self.client.request.call_args.args[0], 'turn/start')
        await self.finish_reply(self.runner.run_task)

    async def test_a_helper_keeps_its_first_reply_when_it_works_between_and_during_replies(self):
        task = await self.start_with_helper()
        self.client.dispatch({'method': 'turn/completed', 'params': {'threadId': 'helper', 'turn': {'id': 'sub'}}})
        await self.finish_reply(task)
        self.events.clear()
        for thread in ('new', 'helper'):
            with self.subTest(thread):
                if thread == 'helper':
                    self.runner.active = {'id': 'next', 'cancelled': False}
                self.client.dispatch({'method': 'turn/started', 'params': {'threadId': thread, 'turn': {'id': 'more'}}})
                self.assertTrue(self.runner.at_work)
                _, reply = await self.approval(1, 'item/commandExecution/requestApproval',
                                               {'threadId': thread, 'turnId': 'more', 'command': 'make'}, 'allow_once')
                self.assertEqual(reply['result'], {'decision': 'accept'})
                self.client.dispatch({'method': 'turn/completed', 'params': {'threadId': thread, 'turn': {'id': 'more'}}})
                self.assertFalse(self.runner.at_work)

    async def test_only_the_finished_helpers_cards_are_withdrawn(self):
        task = await self.start_with_helper()
        self.client.dispatch({'method': 'turn/started', 'params': {'threadId': 'second', 'turn': {'id': 'other'}}})
        for thread, turn in (('helper', 'sub'), ('second', 'other')):
            self.client.dispatch({'id': thread, 'method': 'item/commandExecution/requestApproval',
                                  'params': {'threadId': thread, 'turnId': turn, 'command': thread}})
        await asyncio.sleep(0)
        first, second = self.events
        self.client.dispatch({'method': 'turn/completed', 'params': {'threadId': 'helper', 'turn': {'id': 'sub'}}})
        await asyncio.sleep(0)
        self.assertEqual([e['request_id'] for e in self.events if e['type'] == 'permission_withdrawn'], [first['request_id']])
        self.runner.permissions[second['request_id']][1].set_result(('allow_once', None))
        await self.finish_reply(task)
        self.assertIn({'id': 'second', 'result': {'decision': 'accept'}}, self.client.writes)

    async def test_a_job_goes_on_asking_when_the_mode_changes_while_it_waits_for_a_helper(self):
        task = await self.start_with_helper(approval_mode='all', awaits_agents=True)
        self.client.dispatch({'method': 'turn/completed', 'params': {'threadId': 'thread', 'turn': {'id': 'main', 'status': 'completed'}}})
        await asyncio.sleep(0)
        self.assertEqual(self.events[-1]['waiting_for_agents'], ['helper'])
        self.runner.config['approval_mode'] = 'ask'
        await self.runner.apply_approval_mode()
        self.client.request.return_value = {'turn': {'id': 'again'}}
        self.client.dispatch({'method': 'turn/completed', 'params': {'threadId': 'helper', 'turn': {'id': 'sub', 'status': 'interrupted'}}})
        await asyncio.sleep(0)
        self.assertFalse(task.done(), self.events[-1])
        again = self.client.request.call_args.args[1]
        self.assertEqual((again['input'][0]['text'], again['approvalPolicy']), (ASKED_NOW, 'on-request'))
        self.client.dispatch({'method': 'turn/completed', 'params': {'threadId': 'thread', 'turn': {'id': 'again', 'status': 'completed'}}})
        await asyncio.wait_for(task, 5)
        self.assertTrue(self.events[-1]['success'])

    async def test_a_helper_that_did_all_unasked_is_stopped_even_when_codex_refuses_its_new_settings(self):
        await self.finish_reply(await self.start_with_helper(approval_mode='all'))
        self.runner.config['approval_mode'] = 'ask'

        async def request(method, params, timeout=30):
            if method == 'thread/settings/update':
                raise RpcError(self.client.REJECTED, {'message': 'unknown method'})
        self.client.request = AsyncMock(side_effect=request)
        await self.runner.apply_approval_mode()
        self.assertIn({'threadId': 'helper', 'turnId': 'sub'},
                      [call.args[1] for call in self.client.request.call_args_list if call.args[0] == 'turn/interrupt'])

    async def test_stop_reaches_a_chat_helper_after_the_reply(self):
        for after in (True, False):
            with self.subTest(after=after):
                self.runner.active = {'id': 'run', 'cancelled': False}
                task = await self.start_with_helper(thread=f'helper-{after}')
                self.client.dispatch({'method': 'turn/started', 'params': {'threadId': 'thread', 'turn': {'id': 'main'}}})
                if after:
                    await self.finish_reply(task)
                    self.assertTrue(self.runner.at_work)
                await self.runner.interrupt(None if after else 'run')
                stopped = [call.args[1] for call in self.client.request.call_args_list if call.args[0] == 'turn/interrupt']
                self.assertCountEqual([p['turnId'] for p in stopped], ['sub'] if after else ['sub', 'main'])
                for params in stopped:
                    self.client.dispatch({'method': 'turn/completed', 'params': {'threadId': params['threadId'],
                                          'turn': {'id': params['turnId'], 'status': 'interrupted'}}})
                await task
                self.assertFalse(self.runner.at_work)
                cleaned = [call.args[1]['threadId'] for call in self.client.request.call_args_list
                           if call.args[0] == 'thread/backgroundTerminals/clean']
                self.assertCountEqual(cleaned, [p['threadId'] for p in stopped])

    async def test_a_stopped_helper_can_take_new_work_in_a_later_reply(self):
        await self.finish_reply(await self.start_with_helper())
        await self.runner.interrupt(None)
        self.client.dispatch({'method': 'turn/completed', 'params': {'threadId': 'helper', 'turn': {'id': 'sub'}}})
        self.client.dispatch({'method': 'turn/started', 'params': {'threadId': 'helper', 'turn': {'id': 'late'}}})
        await asyncio.sleep(0)
        self.assertIn('late', [call.args[1]['turnId'] for call in self.client.request.call_args_list if call.args[0] == 'turn/interrupt'])
        self.client.dispatch({'method': 'turn/completed', 'params': {'threadId': 'helper', 'turn': {'id': 'late'}}})
        self.runner.active = {'id': 'next', 'cancelled': False}
        task = asyncio.create_task(self.runner.run({'prompt': 'Continue', 'folders': []}))
        await asyncio.sleep(0)
        self.client.dispatch({'method': 'turn/started', 'params': {'threadId': 'helper', 'turn': {'id': 'fresh'}}})
        await self.finish_reply(task)
        self.assertNotIn('fresh', [call.args[1]['turnId'] for call in self.client.request.call_args_list if call.args[0] == 'turn/interrupt'])
        _, reply = await self.approval(1, 'item/commandExecution/requestApproval',
                                       {'threadId': 'helper', 'turnId': 'fresh', 'command': 'make'}, 'allow_once', run_id='next')
        self.assertEqual(reply['result'], {'decision': 'accept'})

    async def test_a_chat_helper_asks_on_its_own_run_even_after_the_reply(self):
        task = await self.start_with_helper()
        scope = {'threadId': 'helper', 'turnId': 'sub', 'command': 'make'}
        method = 'item/commandExecution/requestApproval'
        await self.declined(method, {**scope, 'turnId': 'old'}, {'decision': 'decline'})
        for ident in (1, 2):
            if ident == 2:
                await self.finish_reply(task)
            frame, reply = await self.approval(ident, method, scope, 'allow_once')
            self.assertEqual((frame['beside'], reply['result']), (True, {'decision': 'accept'}))

    async def test_a_job_waits_for_its_helpers_and_keeps_the_main_answer(self):
        task = await self.start_with_helper(approval_mode='auto', awaits_agents=True)
        self.client.dispatch({'method': 'turn/started', 'params': {'threadId': 'second', 'turn': {'id': 'other'}}})
        for method, params in (
                ('item/started', {'item': {'type': 'commandExecution', 'id': 'server', 'command': 'serve'}}),
                ('item/completed', {'item': {'type': 'agentMessage', 'id': 'reply', 'text': 'Written'}}),
                ('turn/completed', {'turn': {'id': 'main', 'status': 'completed'}})):
            self.client.dispatch({'method': method, 'params': {'threadId': 'thread', **params}})
        await asyncio.sleep(0)
        self.assertFalse(task.done(), self.events[-1])
        self.assertEqual(self.events[-1]['waiting_for_agents'], ['helper', 'second'])
        self.client.dispatch({'method': 'turn/completed', 'params': {'threadId': 'second', 'turn': {'id': 'other', 'status': 'completed'}}})
        await asyncio.sleep(0)
        self.assertEqual(self.events[-1]['waiting_for_agents'], ['helper'])
        for turn, command in (('old', 'stale'), ('sub', 'make report')):
            method, review = self.reviewed('denied', {'type': 'command', 'command': command})
            self.client.dispatch({'method': method, 'params': {**review, 'threadId': 'helper', 'turnId': turn}})
        self.client.dispatch({'method': 'turn/completed', 'params': {'threadId': 'helper', 'turn': {'id': 'sub', 'status': 'completed'}}})
        await asyncio.sleep(0)
        card = self.events[-1]
        self.assertEqual(card['type'], 'permission_request')
        self.assertEqual((card['title'], card['refused']), ('make report', True))
        self.runner.permissions[card['request_id']][1].set_result(('reject_once', None))
        await asyncio.wait_for(task, 5)
        self.assertEqual((self.events[-1]['subtype'], self.events[-1]['text']), ('success', 'Written'))

    async def test_only_a_running_helpers_completed_edits_reach_the_workspace(self):
        task = await self.start_with_helper()
        helper = {'threadId': 'helper', 'turnId': 'sub'}
        edit = {'id': 'edit', 'type': 'fileChange', 'status': 'completed',
                'changes': [{'path': 'notes.md', 'kind': {'type': 'add'}}]}
        for method, params in (
            ('item/completed', {**helper, 'turnId': 'old', 'item': edit}),
            ('item/completed', {**helper, 'item': {**edit, 'status': 'failed'}}),
            ('item/completed', {**helper, 'item': edit}),
            ('item/completed', {**helper, 'item': {'type': 'agentMessage', 'id': 'private', 'text': 'Working'}}),
            ('turn/completed', {'threadId': 'helper', 'turn': {'id': 'sub', 'status': 'completed'}}),
            ('item/completed', {**helper, 'item': edit}),
            ('turn/completed', {'threadId': 'thread', 'turn': {'id': 'main', 'status': 'completed'}})):
            self.client.dispatch({'method': method, 'params': params})
        await task
        self.assertEqual([e['type'] for e in self.events], ['files', 'result'])
        self.assertEqual([Path(p).name for p in self.events[0]['files']], ['notes.md'])

    async def test_a_new_approval_mode_reaches_the_sub_agents_and_stops_those_that_did_all_unasked(self):
        self.runner.effective = {}
        for started, mode, stopped in (('all', 'ask', ['sub-turn', 'main']), ('ask', 'auto', [])):
            with self.subTest(started, mode=mode):
                self.runner.config.update(native_tools=True, output_schema=None, auth_mode='existing_login', workspace_dir='/work', approval_mode=started)
                self.runner.approval_mode, self.runner.active = started, {'id': 'run', 'cancelled': False}
                asked, interrupted = [], []

                async def request(method, params, timeout=30):
                    asked.append((method, params))
                    return {'turn': {'id': 'main'}}

                async def interrupt(thread_id, turn_id, timeout=30):
                    interrupted.append(turn_id)
                self.client.request, self.client.interrupt = request, interrupt
                task = asyncio.create_task(self.runner.run({'prompt': 'Tidy up', 'folders': []}))
                await asyncio.sleep(0)
                for method, params in (('turn/started', {'threadId': 'works', 'turn': {'id': 'sub-turn'}}),
                                       ('turn/started', {'threadId': 'rests', 'turn': {'id': 'r'}}),
                                       ('turn/completed', {'threadId': 'rests', 'turn': {'id': 'r', 'status': 'completed'}})):
                    self.client.dispatch({'method': method, 'params': params})
                await asyncio.sleep(0.01)
                self.runner.config['approval_mode'] = mode
                await self.runner.apply_approval_mode()
                self.assertEqual([(params['threadId'], params['approvalPolicy'], params['approvalsReviewer'], params['sandboxPolicy']['type'])
                                  for method, params in asked if method == 'thread/settings/update'],
                                 [(thread, 'on-request', 'user' if mode == 'ask' else 'auto_review', 'workspaceWrite') for thread in ('works', 'rests')])
                self.assertEqual(interrupted, stopped)
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)

    async def test_the_approval_setting_starts_the_thread_with_codexs_own_words_for_it(self):
        self.runner.config.update(native_tools=True, model='default', workspace_dir='/work', approval_mode='auto')
        self.runner.settings, self.runner.effective = {}, {}
        for approval_mode, answered, sent, told in (
                ('auto', 'auto_review', ('on-request', 'auto_review', 'workspace-write'), 'auto'),
                ('auto', 'user', ('on-request', 'auto_review', 'workspace-write'), 'ask'),
                ('ask', 'user', ('on-request', 'user', 'workspace-write'), 'ask'),
                ('all', 'user', ('never', 'user', 'danger-full-access'), 'all')):
            with self.subTest(approval_mode, answered=answered):
                self.events.clear()
                self.runner.config['approval_mode'] = approval_mode
                started = {}

                async def request(method, params, timeout=30):
                    if method == 'model/list':
                        return {}
                    started.update(params)
                    return {'thread': {'id': 'thread'}, 'approvalPolicy': params['approvalPolicy'], 'approvalsReviewer': answered}
                self.client.request = request
                await self.runner.initialize({'tools': [], 'system_prompt': ''})
                self.assertEqual(tuple(started[key] for key in ('approvalPolicy', 'approvalsReviewer', 'sandbox')), sent)
                self.assertEqual(self.events[-1], {'type': 'approval_mode', 'mode': told})

    def elicitation(self, **params):
        return {'serverName': 'notes', 'mode': 'form', 'message': 'Allow notes to run tool "write"?',
                'requestedSchema': {'type': 'object', 'properties': {}},
                '_meta': {'codex_approval_kind': 'mcp_tool_call'}, **params}

    async def test_mcp_tool_approval_reaches_the_user_card(self):
        self.runner.config['native_tools'] = True
        frame, reply = await self.approval(40, 'mcpServer/elicitation/request', self.elicitation(), 'allow_once')
        self.assertEqual((frame['title'], frame['kind'], frame['for_user']), ('notes: Allow notes to run tool "write"?', 'other', False))
        self.assertEqual(reply, {'id': 40, 'result': {'action': 'accept', 'content': {}}})
        for ident, option_id in ((41, 'reject_once'), (42, None)):
            _, reply = await self.approval(ident, 'mcpServer/elicitation/request', self.elicitation(), option_id)
            self.assertEqual(reply, {'id': ident, 'result': {'action': 'decline', 'content': None}})

    async def test_a_servers_page_or_yes_or_no_question_reaches_the_user_card_and_a_form_with_fields_does_not(self):
        self.runner.config['native_tools'] = True
        page = {'mode': 'url', 'url': 'https://example.com', 'elicitationId': 'e', '_meta': None}
        accepted, declined = {'action': 'accept', 'content': None}, {'action': 'decline', 'content': None}
        for option_id, url, opens, opened, result in (('allow_once', page['url'], True, 1, accepted),
                                                      ('allow_once', page['url'], False, 1, declined),
                                                      ('allow_once', 'file:///etc/passwd', True, 0, declined),
                                                      ('reject_once', page['url'], True, 0, declined)):
            with self.subTest((option_id, url, opens)), patch('webbrowser.open', return_value=opens) as browser:
                frame, reply = await self.approval(43, 'mcpServer/elicitation/request',
                                                   self.elicitation(**{**page, 'url': url}), option_id)
                self.assertIn(url, frame['title'])
                self.assertTrue(frame['for_user'])
                self.assertEqual([call.args for call in browser.call_args_list], [(url,)] * opened)
                self.assertEqual(reply, {'id': 43, 'result': result})
        _, reply = await self.approval(44, 'mcpServer/elicitation/request', self.elicitation(_meta=None), 'allow_once')
        self.assertEqual(reply, {'id': 44, 'result': {'action': 'accept', 'content': {}}})
        form = {'type': 'object', 'properties': {'name': {'type': 'string'}}, 'required': ['name']}
        steered = []

        async def request(method, params, timeout=30):
            steered.append((method, params))
            return {}
        self.client.request = request
        await self.declined('mcpServer/elicitation/request', self.elicitation(requestedSchema=form), {'action': 'decline', 'content': None})
        # Her model hears that the app declined it, not the user.
        [(method, params)] = steered
        self.assertEqual((method, params['expectedTurnId'], 'notes' in params['input'][0]['text']), ('turn/steer', 'turn', True))

    async def test_an_elicitation_out_of_the_running_turn_declines_without_a_card(self):
        for case in ('thread', 'turn', 'inactive', 'cancelled', 'restricted'):
            with self.subTest(case=case):
                self.runner.config['native_tools'] = case != 'restricted'
                self.runner.active = None if case == 'inactive' else {'id': 'run', 'cancelled': case == 'cancelled'}
                other = {case + 'Id': 'other'} if case in ('thread', 'turn') else {}
                await self.declined('mcpServer/elicitation/request', self.elicitation(**other), {'action': 'decline', 'content': None})

    async def test_semantic_tasks_decline_approvals_without_asking(self):
        await self.declined('item/commandExecution/requestApproval', {'itemId': 'item', 'startedAtMs': 0, 'command': 'ls'},
                            {'decision': 'decline'})
