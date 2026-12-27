"""Codex approval requests against a fake app-server; no model calls."""
import asyncio
from pathlib import Path
import sys
import unittest
from unittest.mock import AsyncMock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from character_agent.harness.codex_client import AppServer
from character_agent.harness.codex_runner import CodexRunner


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

    async def approval(self, ident, method, params, option_id):
        task = asyncio.create_task(self.client.answer({'id': ident, 'method': method, 'params': {
            'threadId': 'thread', 'turnId': 'turn', 'itemId': 'item', 'startedAtMs': 0, **params}}))
        await asyncio.sleep(0)
        [frame] = [event for event in self.events if event['type'] == 'permission_request']
        self.assertEqual(frame['run_id'], 'run')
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
                asked, begun, said = [], [], []

                async def request(method, params, timeout=30):
                    asked.append((method, params))
                    if method == 'turn/start':
                        begun.append(params)
                        said.append(params['input'][0]['text'])
                        return {'turn': {'id': f'turn-{len(begun)}'}}

                async def interrupt(thread_id, turn_id, timeout=30):
                    self.client.events.put_nowait(('turn/completed', {'threadId': 'thread', 'turn': {'id': turn_id, 'status': 'interrupted'}}))
                self.client.request, self.client.interrupt = request, interrupt
                task = asyncio.create_task(self.runner.run({'prompt': 'Tidy up', 'folders': ['/project']}))
                await asyncio.sleep(0.01)
                for words in ('Skip the drafts', 'Make it blue'):
                    await self.runner.steer({'run_id': 'run', 'steer_id': words, 'text': words})
                self.client.events.put_nowait(('item/completed', {'threadId': 'thread', 'turnId': 'turn-1', 'item': {
                    'type': 'userMessage', 'id': 'u', 'content': [{'type': 'text', 'text': 'Skip the drafts'}]}}))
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
                    self.assertTrue(said[1].endswith('\nMake it blue') and 'Skip the drafts' not in said[1], said)  # what the stopped turn had not read

    async def test_a_replacement_turn_keeps_each_unread_instruction(self):
        self.runner.config.update(native_tools=True, workspace_dir='/work', approval_mode='all')
        self.runner.approval_mode = 'all'
        self.client.interrupt = AsyncMock()
        self.client.request = AsyncMock(side_effect=[{'turn': {'id': 'first'}}, {}, {}, {}, {'turn': {'id': 'second'}}])
        task = asyncio.create_task(self.runner.run({'prompt': 'Write', 'folders': []}))
        await asyncio.sleep(0)
        for index, words in enumerate(('Stop after the drafts', 'Stop', 'Stop after the drafts')):
            await self.runner.steer({'run_id': 'run', 'steer_id': str(index), 'text': words})
        self.client.events.put_nowait(('item/completed', {'threadId': 'thread', 'turnId': 'first', 'item': {
            'type': 'userMessage', 'id': 'u', 'content': [{'type': 'text', 'text': 'Stop after the drafts'}]}}))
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

    async def test_only_a_running_helpers_completed_edits_reach_the_workspace(self):
        self.runner.config.update(native_tools=True, workspace_dir='/work', approval_mode='ask')
        self.client.request = AsyncMock(return_value={'turn': {'id': 'main'}})
        helper = {'threadId': 'helper', 'turnId': 'sub'}
        edit = {'id': 'edit', 'type': 'fileChange', 'status': 'completed',
                'changes': [{'path': 'notes.md', 'kind': {'type': 'add'}}]}
        for event in (
            ('turn/started', {'threadId': 'helper', 'turn': {'id': 'sub'}}),
            ('item/completed', {**helper, 'turnId': 'old', 'item': edit}),
            ('item/completed', {**helper, 'item': {**edit, 'status': 'failed'}}),
            ('item/completed', {**helper, 'item': edit}),
            ('item/completed', {**helper, 'item': {'type': 'agentMessage', 'id': 'private', 'text': 'Working'}}),
            ('turn/completed', {'threadId': 'helper', 'turn': {'id': 'sub', 'status': 'completed'}}),
            ('item/completed', {**helper, 'item': edit}),
            ('turn/completed', {'threadId': 'thread', 'turn': {'id': 'main', 'status': 'completed'}})):
            self.client.events.put_nowait(event)
        await self.runner.run({'prompt': 'Write', 'folders': []})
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
                for event in (('turn/started', {'threadId': 'works', 'turn': {'id': 'sub-turn'}}), ('turn/started', {'threadId': 'rests', 'turn': {'id': 'r'}}),
                              ('turn/completed', {'threadId': 'rests', 'turn': {'id': 'r', 'status': 'completed'}})):
                    self.client.events.put_nowait(event)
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
