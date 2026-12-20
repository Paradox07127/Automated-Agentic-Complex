"""Offline native-request and terminal-event regressions; no model calls."""
import asyncio
from pathlib import Path
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from character_agent.harness.codex_runner import AppServer, CodexRunner
from character_agent.services.interactions import InteractionService
from character_agent.services.store import RunStore


class ProtocolFake(AppServer):
    def __init__(self, handler):
        super().__init__([], {}, '.', handler)
        self.writes = []
        self.requests = []

    async def write(self, message):
        self.writes.append(message)

    async def request(self, method, params=None, timeout=15):
        self.requests.append((method, params))
        return {'turn': {'id': 'turn'}} if method == 'turn/start' else {}


class NativeRequestTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.runner = CodexRunner()
        self.runner.thread_id, self.runner.turn_id = 'thread', 'turn'
        self.runner.active = {'id': 'run', 'cancelled': False}
        self.runner.allowed_names = {'ask_user'}
        self.events = []
        self.runner.emit = self.events.append
        self.client = self.runner.client = ProtocolFake(self.runner.server_request)
        self.params = {'threadId': 'thread', 'turnId': 'turn', 'itemId': 'question', 'isBlocking': True,
                       'questions': [{'id': 'q', 'header': 'Choice', 'question': 'Which?',
                                      'options': [{'label': 'A', 'description': 'First'}]}]}

    async def test_a_question_that_times_out_is_declined_and_interrupts(self):
        self.runner.config['tool_timeout'] = .001
        await self.client.answer({'id': 19, 'method': 'item/tool/requestUserInput', 'params': self.params})
        self.assertEqual(self.client.writes, [{'id': 19, 'error': {
            'code': -32601, 'message': 'Agentic Complex denied this request'}}])
        self.assertEqual([method for method, _ in self.client.requests], ['turn/interrupt'])

    async def approval(self, ident, method, params, option_id):
        task = asyncio.create_task(self.client.answer({'id': ident, 'method': method, 'params': {
            'threadId': 'thread', 'turnId': 'turn', 'itemId': 'item', 'startedAtMs': 0, **params}}))
        await asyncio.sleep(0)
        [frame] = [event for event in self.events if event['type'] == 'permission_request']
        self.assertEqual(frame['run_id'], 'run')
        self.assertEqual([option['option_id'] for option in frame['options']], ['allow_once', 'reject_once'])
        self.runner._accept({'type': 'permission_result', 'run_id': 'run', 'request_id': frame['request_id'],
                             'option_id': option_id})
        await task
        self.events.clear()
        return frame, self.client.writes.pop()

    async def test_native_approvals_reach_the_user_card(self):
        self.runner.config['native_tools'] = True
        frame, reply = await self.approval(20, 'item/commandExecution/requestApproval',
                                           {'command': 'touch x.txt', 'cwd': '/work'}, 'allow_once')
        self.assertEqual((frame['title'], frame['kind'], frame['locations']), ('touch x.txt', 'execute', ['/work']))
        self.assertEqual(reply, {'id': 20, 'result': {'decision': 'accept'}})
        _, reply = await self.approval(21, 'item/fileChange/requestApproval', {'reason': 'edit'}, 'reject_once')
        self.assertEqual(reply, {'id': 21, 'result': {'decision': 'decline'}})
        grant = {'network': {'enabled': True}}
        _, reply = await self.approval(22, 'item/permissions/requestApproval',
                                       {'cwd': '/work', 'permissions': grant}, 'allow_once')
        self.assertEqual(reply, {'id': 22, 'result': {'permissions': grant, 'scope': 'turn'}})
        _, reply = await self.approval(23, 'item/permissions/requestApproval',
                                       {'cwd': '/work', 'permissions': grant}, None)
        self.assertEqual(reply, {'id': 23, 'result': {'permissions': {}, 'scope': 'turn'}})

    async def test_unanswered_native_approval_declines(self):
        self.runner.config.update(native_tools=True, permission_timeout=.01)
        await self.client.answer({'id': 24, 'method': 'item/commandExecution/requestApproval', 'params': {
            'threadId': 'thread', 'turnId': 'turn', 'itemId': 'item', 'startedAtMs': 0, 'command': 'ls'}})
        self.assertEqual([event['type'] for event in self.events], ['permission_request'])
        self.assertEqual(self.client.writes, [{'id': 24, 'result': {'decision': 'decline'}}])

    def elicitation(self, **params):
        return {'serverName': 'notes', 'mode': 'form', 'message': 'Allow notes to run tool "write"?',
                'requestedSchema': {'type': 'object', 'properties': {}},
                '_meta': {'codex_approval_kind': 'mcp_tool_call'}, **params}

    async def test_mcp_tool_approval_reaches_the_user_card(self):
        self.runner.config['native_tools'] = True
        frame, reply = await self.approval(40, 'mcpServer/elicitation/request', self.elicitation(), 'allow_once')
        self.assertEqual((frame['title'], frame['kind']), ('notes: Allow notes to run tool "write"?', 'other'))
        self.assertEqual(reply, {'id': 40, 'result': {'action': 'accept', 'content': {}}})
        for ident, option_id in ((41, 'reject_once'), (42, None)):
            _, reply = await self.approval(ident, 'mcpServer/elicitation/request', self.elicitation(), option_id)
            self.assertEqual(reply, {'id': ident, 'result': {'action': 'decline', 'content': None}})

    async def test_a_form_with_fields_or_a_url_declines_without_a_card(self):
        self.runner.config['native_tools'] = True
        form = {'type': 'object', 'properties': {'name': {'type': 'string'}}, 'required': ['name']}
        for ident, params in ((44, {'requestedSchema': form}),
                              (45, {'mode': 'url', 'url': 'https://example.com', 'elicitationId': 'e'})):
            with self.subTest(mode=params.get('mode', 'form')):
                await self.client.answer({'id': ident, 'method': 'mcpServer/elicitation/request',
                                          'params': {'threadId': 'thread', 'turnId': 'turn', **self.elicitation(**params)}})
                self.assertFalse(self.events)
                self.assertEqual(self.client.writes.pop(), {'id': ident, 'result': {'action': 'decline', 'content': None}})

    async def test_an_elicitation_out_of_the_running_turn_declines_without_a_card(self):
        self.runner.config['native_tools'] = True
        for ident, case in enumerate(('thread', 'turn', 'inactive', 'cancelled', 'restricted'), 46):
            with self.subTest(case=case):
                self.runner.config['native_tools'] = case != 'restricted'
                self.runner.active = None if case == 'inactive' else {'id': 'run', 'cancelled': case == 'cancelled'}
                params = {'threadId': 'other' if case == 'thread' else 'thread',
                          'turnId': 'other' if case == 'turn' else 'turn', **self.elicitation()}
                await self.client.answer({'id': ident, 'method': 'mcpServer/elicitation/request', 'params': params})
                self.assertFalse(self.events)
                self.assertEqual(self.client.writes.pop(), {'id': ident, 'result': {'action': 'decline', 'content': None}})

    async def test_semantic_tasks_decline_approvals_without_asking(self):
        await self.client.answer({'id': 25, 'method': 'item/commandExecution/requestApproval', 'params': {
            'threadId': 'thread', 'turnId': 'turn', 'itemId': 'item', 'startedAtMs': 0, 'command': 'ls'}})
        self.assertFalse(self.events)
        self.assertEqual(self.client.writes, [{'id': 25, 'result': {'decision': 'decline'}}])

    async def pending_question(self, cancel=False, blocking=True):
        with tempfile.TemporaryDirectory() as tmp:
            store = RunStore(Path(tmp) / 'runs.sqlite')
            service = InteractionService(store, wait_seconds=.03)
            self.runner.config['tool_timeout'] = .02 if not cancel else 1
            self.params['isBlocking'] = blocking
            task = asyncio.create_task(self.client.answer({'id': 11, 'method': 'item/tool/requestUserInput', 'params': self.params}))
            await asyncio.sleep(0)
            self.assertEqual(self.events[0]['name'], 'ask_user')
            run = self.runner.active
            def ask():
                try:
                    service.ask('run', self.events[0]['args']['questions'],
                                valid=lambda: not run['cancelled'], character_id='one')
                except ValueError:
                    pass
            worker = asyncio.create_task(asyncio.to_thread(ask))
            for _ in range(100):
                if service.list(): break
                await asyncio.sleep(.001)
            self.assertEqual(len(service.list()), 1)
            if cancel:
                await self.runner.interrupt('run')
            await task
            await worker
            try:
                self.assertEqual([m for m, _ in self.client.requests], ['turn/interrupt'] if blocking else [])
                self.assertEqual(self.client.writes, [{'id': 11, 'error': {
                    'code': -32601, 'message': 'Agentic Complex denied this request'}}])
                [card] = service.list()
                answered = service.resume_answer(service.record_answer(card['request_id'], card['revision'], {'q': ['A']}))
                self.assertTrue(answered['resume_required'])
                self.assertEqual(service.claim(card['request_id'], answered['revision'])['answer'], {'answers': {'q': ['A']}})
            finally:
                service.close(); store.close()

    async def test_cancel_interrupts_without_answer_and_card_can_resume(self):
        await self.pending_question(cancel=True)

    async def test_scope_guards_reject_native_questions(self):
        for ident, case in enumerate(('thread', 'turn', 'tool', 'inactive', 'cancelled'), 12):
            with self.subTest(case=case):
                self.runner.allowed_names = set() if case == 'tool' else {'ask_user'}
                self.runner.active = None if case == 'inactive' else {'id': 'run', 'cancelled': case == 'cancelled'}
                params = {**self.params, **({'threadId': 'other'} if case == 'thread' else
                                           {'turnId': 'other'} if case == 'turn' else {})}
                self.client.writes.clear()
                await self.client.answer({'id': ident, 'method': 'item/tool/requestUserInput', 'params': params})
                self.assertFalse(self.events)
                self.assertEqual(self.client.writes, [{'id': ident, 'error': {
                    'code': -32601, 'message': 'Agentic Complex denied this request'}}])

    async def turn(self, items=(), error=None):
        for phase, text in items:
            await self.client.events.put({'method': 'item/agentMessage/delta', 'params': {'delta': text}})
            await self.client.events.put({'method': 'item/completed', 'params': {'item': {'type': 'agentMessage', 'phase': phase, 'text': text}}})
        await self.client.events.put({'method': 'turn/completed', 'params': {'turn': {'id': 'turn', 'status': 'failed' if error else 'completed', 'error': error}}})
        await self.runner.run({'prompt': 'Synthetic'})
        return self.events[-1]


if __name__ == '__main__': unittest.main()
