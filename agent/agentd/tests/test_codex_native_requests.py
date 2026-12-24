"""Codex approval requests against a fake app-server; no model calls."""
import asyncio
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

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
                self.assertEqual([call.args for call in browser.call_args_list], [(url,)] * opened)
                self.assertEqual(reply, {'id': 43, 'result': result})
        _, reply = await self.approval(44, 'mcpServer/elicitation/request', self.elicitation(_meta=None), 'allow_once')
        self.assertEqual(reply, {'id': 44, 'result': {'action': 'accept', 'content': {}}})
        form = {'type': 'object', 'properties': {'name': {'type': 'string'}}, 'required': ['name']}
        await self.declined('mcpServer/elicitation/request', self.elicitation(requestedSchema=form), {'action': 'decline', 'content': None})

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


if __name__ == '__main__': unittest.main()
