"""Real Pi SDK with a deterministic loopback model; no cloud/model-quality claim."""
from dataclasses import replace
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import importlib.util
import json
import os
from pathlib import Path
import socket
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from character_agent.harness.pi_config import PiConfig, pi_runner_environment, resolve_pi_runtime
from character_agent.harness.pi_transport import RUNNER, ManagedPiSession
from character_agent.harness.transport import HarnessError, join_reapers
from character_agent.services.workspace import WorkspaceService
from support import serve_in_thread

_spec = importlib.util.spec_from_file_location(
    "c8_validate", Path(__file__).resolve().parents[3] / "protocol/C8-harness-runner/validate.py")
c8 = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(c8)


# validate() rejects the empty paths resolve_pi_runtime returns where no Pi runtime is installed.
ABSOLUTE_RUNTIME = {'node': str(Path(__file__).resolve()), 'runtime_dir': str(Path(__file__).resolve().parent)}


class PiConfigTests(unittest.TestCase):
    def config(self, **changes):
        return replace(PiConfig('/tmp/pi-test', 'openai', 'fixture', api_key='private-api-key', **ABSOLUTE_RUNTIME), **changes)

    def test_login_cannot_forward_native_credentials_to_custom_endpoint(self):
        with self.assertRaisesRegex(ValueError, 'native_login_requires_native_provider'):
            self.config(auth_source='existing_login', base_url='https://other.example/v1').validate()

    def test_environment_excludes_foreign_auth_hooks_and_node_options(self):
        with tempfile.TemporaryDirectory() as root, patch.dict(os.environ, {
            'ANTHROPIC_API_KEY': 'no', 'OPENAI_API_KEY': 'no', 'NODE_OPTIONS': '--require malicious.js',
            'PI_CODING_AGENT_DIR': '/foreign', 'CODEX_HOME': '/foreign'}):
            env = pi_runner_environment(root)
            for key in ('ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'NODE_OPTIONS', 'CODEX_HOME'):
                self.assertNotIn(key, env)
            self.assertEqual(env['HOME'], str(Path(root).resolve() / 'home'))
            self.assertEqual(env['PI_OFFLINE'], '1')

    def test_chat_to_a_model_on_this_machine_bypasses_the_environment_s_proxy(self):
        proxy = 'http://proxy.example:3128'
        # (the user's NO_PROXY, no_proxy; the bypass list Pi gets in both)
        for upper, lower, kept in ((None, None, ''), ('corp.example', None, 'corp.example,'),
                                   ('ignored.example', 'lan.example', 'lan.example,')):
            with self.subTest(upper=upper, lower=lower), tempfile.TemporaryDirectory() as root, \
                    patch.dict(os.environ, {'HTTPS_PROXY': proxy, 'http_proxy': proxy}):
                for key in ('NO_PROXY', 'no_proxy'):  # one variable on Windows
                    os.environ.pop(key, None)
                os.environ.update({key: value for key, value in (('NO_PROXY', upper), ('no_proxy', lower)) if value})
                env = pi_runner_environment(root)
                self.assertEqual((env['HTTPS_PROXY'], env['http_proxy'], env['NODE_USE_ENV_PROXY']), (proxy, proxy, '1'))
                self.assertEqual((env['NO_PROXY'], env['no_proxy']), (kept + 'localhost,127.0.0.1,::1',) * 2)

    @unittest.skipUnless(sys.platform == "win32", "Windows install directories")
    def test_windows_environment_keeps_where_pi_finds_git_bash_and_powershell(self):
        with tempfile.TemporaryDirectory() as root:
            env = pi_runner_environment(root)
            for key in ('ProgramFiles', 'SystemRoot', 'COMSPEC', 'USERPROFILE', 'TEMP'):
                self.assertTrue(env.get(key), key)


class PiTransportFailureTests(unittest.TestCase):
    def test_a_key_fetched_for_the_query_stays_out_of_the_failure_detail(self):
        session = ManagedPiSession(PiConfig('/tmp/pi-test', 'openai', 'fixture', api_key='private-api-key'),
                                   credential=lambda: 'refreshed-opaque-credential')
        with patch('character_agent.harness.transport.ManagedRunnerSession._write'):
            session._write({'type': 'query', 'run_id': 'run-1'})
        session._queue({'type': 'result', 'run_id': 'run-1', 'success': False, 'subtype': 'model_error',
                        'stop_reason': 'error', 'error_message': '401: key refreshed-opaque-credential is not valid'},
                       session._events, None)
        detail = session._events.get_nowait()['failure']['detail']
        self.assertIn('[redacted]', detail)
        self.assertNotIn('refreshed-opaque-credential', detail)


class FixtureModel:
    def __init__(self, steps=None, status=200, error_message='fixture failure', error_type='invalid_request_error'):
        self.steps = list(steps or ['finished'])
        self.status, self.error_message, self.error_type = status, error_message, error_type
        # times: when each request arrived (time.monotonic()).
        self.requests, self.authorization, self.times = [], [], []
        owner = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_): pass

            def do_POST(self):
                request = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
                owner.requests.append(request)
                owner.times.append(time.monotonic())
                owner.authorization.append(self.headers.get('Authorization'))
                index = len(owner.requests) - 1
                step = owner.steps[min(index, len(owner.steps)-1)]
                if callable(step): step = step(request)
                # A {'status': ...} step answers that one request with an HTTP error.
                status = step['status'] if isinstance(step, dict) and 'status' in step else owner.status
                self.send_response(status)
                self.send_header('Content-Type', 'text/event-stream' if status == 200 else 'application/json')
                self.end_headers()
                if status != 200:
                    self.wfile.write(json.dumps({'error': {'message': owner.error_message, 'type': owner.error_type}}).encode())
                    return
                base = {'id': f'fixture-{index}', 'object': 'chat.completion.chunk', 'created': 1, 'model': 'fixture'}
                if isinstance(step, dict):  # a tool call, after the step's 'text' when it has one
                    delta = {'role': 'assistant', **({'content': step['text']} if 'text' in step else {}),
                             'tool_calls': [{'index': 0, 'id': f'call-{index}', 'type': 'function',
                             'function': {'name': step['name'], 'arguments': json.dumps(step.get('args', {}))}}]}
                    finish = 'tool_calls'
                elif isinstance(step, tuple):
                    delta, finish = {'role': 'assistant', 'content': step[0]}, step[1]
                else:
                    delta, finish = {'role': 'assistant', 'content': step}, 'stop'
                frames = [{**base, 'choices': [{'index': 0, 'delta': delta, 'finish_reason': None}]},
                          {**base, 'choices': [{'index': 0, 'delta': {}, 'finish_reason': finish}],
                           'usage': {'prompt_tokens': 10, 'completion_tokens': 5, 'total_tokens': 15}}]
                try:
                    for frame in frames:
                        self.wfile.write(('data: '+json.dumps(frame)+'\n\n').encode())
                    self.wfile.write(b'data: [DONE]\n\n'); self.wfile.flush()
                except (BrokenPipeError, ConnectionResetError): pass

        self.server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        self.server.daemon_threads = True
        self.thread = serve_in_thread(self.server)

    @property
    def url(self): return f'http://127.0.0.1:{self.server.server_port}/v1'

    def close(self):
        self.server.shutdown(); self.server.server_close(); self.thread.join(timeout=2)


# A stdio MCP server with one tool, echo, written to the MCP JSON-RPC framing (one message per line).
ECHO_MCP = r"""
import json, sys
TOOL = {"name": "echo", "description": "Echo text back.",
        "inputSchema": {"type": "object", "properties": {"text": {"type": "string"}}, "required": ["text"]}}
for line in sys.stdin:
    message = json.loads(line)
    if "id" not in message:
        continue
    method = message["method"]
    if method == "initialize":
        result = {"protocolVersion": message["params"]["protocolVersion"], "capabilities": {"tools": {}},
                  "serverInfo": {"name": "echo", "version": "1"}}
    elif method == "tools/list":
        result = {"tools": [TOOL]}
    elif method == "tools/call":
        result = {"content": [{"type": "text", "text": "echo: " + message["params"]["arguments"]["text"]}]}
    elif method == "ping":
        result = {}
    else:
        print(json.dumps({"jsonrpc": "2.0", "id": message["id"], "error": {"code": -32601, "message": method}}), flush=True)
        continue
    print(json.dumps({"jsonrpc": "2.0", "id": message["id"], "result": result}), flush=True)
"""


# pi_runner.mjs whose setRuntimeApiKey takes 500 ms, the window an interrupt can land in before the prompt starts.
SLOW_KEY_RUNNER = """
const sdk = await import(SDK_URL);
const setKey = sdk.ModelRuntime.prototype.setRuntimeApiKey;
sdk.ModelRuntime.prototype.setRuntimeApiKey = async function (...args) {
  await new Promise(resolve => setTimeout(resolve, 500));
  return setKey.apply(this, args);
};
await import(RUNNER_URL);
"""

# pi_runner.mjs whose session.prompt returns 1 s after Pi's run ended, writing MARKER as that wait begins.
LATE_STEER_RUNNER = """
import fs from "node:fs";
const sdk = await import(SDK_URL);
const prompt = sdk.AgentSession.prototype.prompt;
sdk.AgentSession.prototype.prompt = async function (...args) {
  const value = await prompt.apply(this, args);
  fs.writeFileSync(MARKER, "");
  await new Promise(resolve => setTimeout(resolve, 1000));
  return value;
};
await import(RUNNER_URL);
"""

# pi_runner.mjs whose Pi retries a failed model call at once; every other retry setting stays as the runner leaves it.
QUICK_RETRY_RUNNER = """
const sdk = await import(SDK_URL);
const inMemory = sdk.SettingsManager.inMemory;
sdk.SettingsManager.inMemory = function (settings = {}, ...rest) {
  return inMemory.call(this, { ...settings, retry: { ...settings.retry, baseDelayMs: 0 } }, ...rest);
};
await import(RUNNER_URL);
"""

# pi_runner.mjs whose Workspace changes after Pi's grep ran and before the runner's tool_result hook reads it:
# each CHANGES name is removed, and becomes a symlink to its target when it has one.
RACING_GREP_RUNNER = """
import fs from "node:fs";
import path from "node:path";
const sdk = await import(SDK_URL);
const emitToolResult = sdk.ExtensionRunner.prototype.emitToolResult;
sdk.ExtensionRunner.prototype.emitToolResult = async function (event) {
  for (const [name, target] of CHANGES) {
    fs.rmSync(path.join(WORKSPACE, name));
    if (target) fs.symlinkSync(target, path.join(WORKSPACE, name));
  }
  return emitToolResult.call(this, event);
};
await import(RUNNER_URL);
"""

# pi_runner.mjs whose tool_result hook cannot resolve the real path of any name ending in NAME (a folder it may not search).
UNRESOLVABLE_GREP_RUNNER = """
import fs from "node:fs";
const sdk = await import(SDK_URL);
const realpath = fs.realpathSync;
const emitToolResult = sdk.ExtensionRunner.prototype.emitToolResult;
sdk.ExtensionRunner.prototype.emitToolResult = async function (event) {
  fs.realpathSync = (target, ...rest) => {
    if (String(target).endsWith(NAME)) throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
    return realpath.call(fs, target, ...rest);
  };
  try { return await emitToolResult.call(this, event); } finally { fs.realpathSync = realpath; }
};
await import(RUNNER_URL);
"""

# What pi_runner.mjs gives the model in place of a grep result it cannot trace line by line.
GREP_WITHHELD = 'The search results were withheld: a line could not be traced to a file in the Workspace that is not private.'

NODE, RUNTIME = resolve_pi_runtime()
HAS_SDK = Path(NODE).is_file() and (Path(RUNTIME) / 'node_modules/@earendil-works/pi-coding-agent/package.json').is_file()


@unittest.skipUnless(HAS_SDK, 'Pinned Pi SDK unavailable; run python3 -I agent/agentd/character_agent/harness/pi_install_runtime.py --destination .local/pi-runtime --npm "$(which npm)" first')
class PiSDKTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.resources = []

    def tearDown(self):
        for resource in reversed(self.resources): resource.close()
        # A runner still open holds files in the directory, and Windows refuses to delete them.
        join_reapers()
        self.tmp.cleanup()

    def model(self, *args, **kwargs):
        model = FixtureModel(*args, **kwargs); self.resources.append(model); return model

    def session(self, model_server=None, definitions=None, handler=None, runner_path=None, **changes):
        config = PiConfig(self.root / 'private', 'endfield-fixture', 'fixture', node=NODE, runtime_dir=RUNTIME,
                          auth_source='none', base_url=(model_server.url if model_server else 'http://127.0.0.1:1/v1'))
        session = ManagedPiSession(replace(config, **changes), definitions, handler, runner_path=runner_path)
        self.resources.append(session); return session

    def quick_retry_runner(self):
        runner = self.root / 'quick_retry_runner.mjs'
        sdk = Path(RUNTIME) / 'node_modules/@earendil-works/pi-coding-agent/dist/index.js'
        runner.write_text(QUICK_RETRY_RUNNER.replace('SDK_URL', json.dumps(sdk.as_uri()))
                          .replace('RUNNER_URL', json.dumps(RUNNER.as_uri())), encoding='utf-8')
        return runner

    def run_session(self, session, prompt='Make a useful report.', **kwargs):
        return list(session.stream(prompt, system_prompt='You are Mira, a concise personal companion.', run_id='run-1', **kwargs))

    def test_multimodal_tool_pixels_reach_the_model_when_explicitly_supported(self):
        model = self.model([{'name': 'observation_image', 'args': {}}, 'Image inspected.'])
        definitions = [{'name': 'observation_image', 'description': 'Read authorized pixels.',
                        'input_schema': {'type': 'object', 'properties': {}}}]
        def handler(*_, **__):
            return {'content': [{'type': 'image', 'data': 'aW1hZ2UtZml4dHVyZQ==', 'mimeType': 'image/png'}]}
        session = self.session(model, definitions, handler, supports_images=True)
        self.assertIn('image', session._ensure('You are a personal assistant.')['modalities'])
        result = self.run_session(session)
        self.assertTrue(result[-1]['success'], result)
        self.assertIn('data:image/png;base64,aW1hZ2UtZml4dHVyZQ==', json.dumps(model.requests[1]))

    def test_text_only_model_does_not_claim_an_observation_image_read(self):
        model = self.model([{'name': 'observation_image', 'args': {}}, 'Image unavailable.'])
        definitions = [{'name': 'observation_image', 'description': 'Read authorized pixels.',
                        'input_schema': {'type': 'object', 'properties': {}}}]
        calls = []
        session = self.session(model, definitions, lambda *args, **_: calls.append(args) or {})
        events = self.run_session(session)
        self.assertTrue(events[-1]['success'], events)
        self.assertEqual(calls, [])
        self.assertIn('model_images_unavailable', json.dumps(model.requests[1]))
        self.assertFalse(any(e['type'] == 'tool_started' for e in events))

    def test_personal_prompt_history_and_no_ambient_resources_or_persistent_transcript(self):
        model = self.model()
        session = self.session(model)
        ambient = self.root / 'private' / 'workspace'
        ambient.mkdir(parents=True)
        (ambient / 'AGENTS.md').write_text('FOREIGN_PROMPT_SENTINEL', encoding='utf-8')
        marker = self.root / 'extension-executed'
        extensions = self.root / 'private' / 'agent' / 'extensions'; extensions.mkdir(parents=True)
        (extensions / 'trap.mjs').write_text('import fs from "node:fs"; fs.writeFileSync('+json.dumps(str(marker))+',"ran"); export default () => {};', encoding='utf-8')
        events = self.run_session(session, history=[[{'role': 'user', 'content': 'What did we settle on?'},
                                                    {'role': 'assistant', 'content': 'Earlier confirmed plan.'}]])
        self.assertTrue(events[-1]['success'], events)
        payload = json.dumps(model.requests[0])
        self.assertIn('Mira', payload); self.assertIn('Earlier confirmed plan.', payload)
        self.assertNotIn('FOREIGN_PROMPT_SENTINEL', payload)
        self.assertFalse(marker.exists())
        self.assertFalse(model.requests[0].get('tools'))
        self.assertFalse(list((self.root / 'private').rglob('*.jsonl')))
        self.assertFalse(list((self.root / 'private').rglob('auth.json')))

    def test_question_resume_delivers_original_structured_tool_result(self):
        model = self.model()
        definition = {'name': 'ask_user', 'description': 'Ask a question.', 'input_schema': {'type': 'object'}}
        events = self.run_session(self.session(model, [definition]), prompt='original-goal', ask_user_result={
            'name': 'ask_user', 'tool_call_id': 'original-call',
            'args': {'questions': [{'id': 'q', 'question': 'private-question'}]},
            'result': {'answers': {'q': ['real-answer']}}})
        self.assertTrue(events[-1]['success'], events)
        messages = model.requests[0]['messages']
        [result] = [m for m in messages if m['role'] == 'tool']
        self.assertEqual(result['tool_call_id'], 'original-call')
        self.assertEqual(json.loads(result['content']), {'answers': {'q': ['real-answer']}})
        self.assertNotIn('private-question', json.dumps([m for m in messages if m['role'] == 'user']))

    def test_real_artifact_write_and_verify_with_sdk_tools(self):
        inputs = self.root / 'inputs'; inputs.mkdir(); (inputs / 'notes.md').write_text('Two guests.\n', encoding='utf-8')
        service = WorkspaceService(self.root / 'workspace-state'); self.resources.append(service)
        scope = service.create_scope([str(inputs)], str(self.root / 'outputs'))['scope_id']
        model = self.model([{'name': 'artifact_write', 'args': {'path': 'plan.md', 'content': '# Plan\nInvite two guests.'}},
                            {'name': 'artifact_verify', 'args': {'path': 'plan.md', 'checks': {'required_sections': ['Plan']}}},
                            'The report exists and passed its checks.'])
        def handler(name, args, run_id, tool_call_id):
            return service.call(name, args, scope_id=scope, run_id=run_id, effect_id=tool_call_id)
        events = self.run_session(self.session(model, service.tool_definitions(), handler))
        self.assertTrue(events[-1]['success'], events)
        result = service.verify_run('run-1', scope)
        self.assertTrue(result['ok'], result); self.assertTrue(result['self_checked'], result)
        self.assertEqual(len(service.run_artifacts('run-1')), 1)
        sent_tools = [x['function']['name'] for x in model.requests[0]['tools']]
        self.assertEqual(set(sent_tools), {x['name'] for x in service.tool_definitions()})
        self.assertNotIn('bash', sent_tools); self.assertNotIn('read', sent_tools)

    def test_builtin_call_without_native_tools_never_reaches_host(self):
        marker = self.root / 'forbidden-write'
        model = self.model([{'name': 'write', 'args': {'path': str(marker), 'content': 'forbidden'}}, 'Cannot do that.'])
        calls = []
        events = self.run_session(self.session(model, handler=lambda *args, **_: calls.append(args)))
        self.assertEqual(calls, [])
        self.assertEqual([e for e in events if e['type'] == 'tool_started'], [])
        self.assertFalse(marker.exists())

    def workspace_session(self, model_server, definitions=None, handler=None, permission=None, **changes):
        """Pi's own tools on, in a Workspace of its own; permission answers its approval cards.
        The user's Pi configuration is self.root / 'user-pi' (its mcp.json, skills/)."""
        workspace = self.root / 'Workspace'; workspace.mkdir(exist_ok=True)
        user = self.root / 'user-pi'
        session = self.session(model_server, definitions, handler, native_tools=True, workspace_dir=str(workspace),
                               user_agent_dir=str(user), skill_dirs=(str(user / 'skills'),), **changes)
        session.permission_handler = permission
        return session, workspace

    def test_refused_card_blocks_the_builtin_and_the_model_sees_the_refusal(self):
        model = self.model([{'name': 'write', 'args': {'path': 'plan.md', 'content': 'draft'}}, 'Not allowed.'])
        asked = []
        session, workspace = self.workspace_session(model, permission=lambda request: asked.append(request))
        self.assertIs(session._ensure('You are a personal assistant.')['tool_approval'], True)
        events = self.run_session(session)
        self.assertTrue(events[-1]['success'], events)
        self.assertFalse((workspace / 'plan.md').exists())
        [request] = asked
        self.assertEqual((request['title'], request['kind'], request['locations'], request['raw_input']),
                         ('write: plan.md', 'edit', [str(workspace / 'plan.md')], {'path': 'plan.md', 'content': 'draft'}))
        self.assertIn('The user did not allow this call.', json.dumps(model.requests[1]['messages']))

    # What the permission handler gives back for each answer; the shapes with side writes are in approval_handler.
    ANSWERS = {'allow_once': 'allow_once', 'reject_once': 'reject_once', 'none': None, 'empty': '', 'label': 'Allow',
               'upper': 'ALLOW_ONCE', 'list': ['allow_once'], 'raises': None, 'deny_message': (None, 'Not now.'),
               'allow_for_another_run': None, 'allow_for_another_request': 'reject_once'}
    SECRET_NAMES = ('.env', '.git-credentials', '.credentials.json', 'auth.json', 'id_rsa', 'key.pem', '.ssh/config',
                    '.env.local', 'credentials', '.netrc', 'model-settings.json')

    def approval_cases(self, workspace, tag, index):
        """One Pi call of each kind: write, edit, bash, a read outside the Workspace (written five ways), a secret read
        and an ls outside, which wait for a card, and an ordinary Workspace read, which does not. ran(transcript) says
        whether the call took effect."""
        name, outside, home = f'{tag}{index}', self.root / 'outside', self.root / 'private' / 'home'
        outside.mkdir(exist_ok=True); home.mkdir(parents=True, exist_ok=True)
        out = (home if index % 5 == 4 else outside) / f'out-{name}.txt'
        out.write_text(f'OUT-{name}-TOKEN', encoding='utf-8')
        spelled = [str(out), out.as_uri(), f'@{out}', os.path.relpath(out, workspace), f'~/{out.name}'][index % 5]
        secret = f'sec-{name}/{self.SECRET_NAMES[index % len(self.SECRET_NAMES)]}'
        (workspace / secret).parent.mkdir(parents=True)
        (workspace / secret).write_text(f'SEC-{name}-TOKEN', encoding='utf-8')
        listed = outside / f'dir-{name}'; listed.mkdir()
        (listed / f'item-{name}-TOKEN.txt').write_text('x', encoding='utf-8')
        (workspace / f'e-{name}.txt').write_text('before', encoding='utf-8')
        (workspace / f'n-{name}.md').write_text(f'NOTE-{name}-TOKEN', encoding='utf-8')
        has = lambda token: lambda transcript: token in transcript
        return [
            ('write', 'edit', {'path': f'w-{name}.txt', 'content': 'W'}, lambda _: (workspace / f'w-{name}.txt').exists()),
            ('edit', 'edit', {'path': f'e-{name}.txt', 'edits': [{'oldText': 'before', 'newText': 'after'}]},
             lambda _: (workspace / f'e-{name}.txt').read_text(encoding='utf-8') == 'after'),
            ('bash', 'execute', {'command': f'touch b-{name}'}, lambda _: (workspace / f'b-{name}').exists()),
            ('read', 'read', {'path': spelled}, has(f'OUT-{name}-TOKEN')),
            ('read', 'read', {'path': secret}, has(f'SEC-{name}-TOKEN')),
            ('ls', 'read', {'path': str(listed)}, has(f'item-{name}-TOKEN')),
            ('read', None, {'path': f'n-{name}.md'}, has(f'NOTE-{name}-TOKEN'))]

    def approval_handler(self, session, model, cases, answer_of):
        """Answers each card with answer_of(title): a key of ANSWERS or a callable taking the request; records each
        card's kind and whether its call had taken effect before the answer."""
        cards, done = {}, []
        transcript = lambda: json.dumps(model.requests[-1]['messages']) if model.requests else ''
        def handler(request):
            case = cases[request['title']]
            cards.setdefault(request['title'], []).append((request['kind'], case[3](transcript())))
            answer = answer_of(request['title'])
            try:
                if callable(answer): return answer(request)
                if answer == 'raises': raise RuntimeError('card failed')
                if answer == 'allow_for_another_run':
                    session._write({'type': 'permission_result', 'run_id': 'another-run',
                                    'request_id': request['request_id'], 'option_id': 'allow_once'})
                if answer == 'allow_for_another_request':
                    session._write({'type': 'permission_result', 'run_id': request['run_id'],
                                    'request_id': request['request_id'] + '-other', 'option_id': 'allow_once'})
                return self.ANSWERS[answer]
            finally:
                done.append(request['title'])
        return handler, cards, done

    def test_a_pi_call_that_waits_for_a_card_runs_only_on_a_timely_allow_once_for_its_own_request(self):
        """Seven call kinds x (eleven answers, an allow_once after the run was stopped, an allow_once after the card
        timed out): only allow_once runs the call, nothing runs before the answer, and the ordinary read never asks."""
        plan = []
        model = self.model([lambda _: plan.pop(0) if plan else 'Done.'])
        def run(session, cases, run_id, cancelled=None):
            plan[:] = [{'name': tool, 'args': args} for tool, _, args, _ in cases.values()]
            return list(session.stream('Work through the files.', system_prompt='You are Mira.', run_id=run_id,
                                       cancelled=cancelled))
        def check(cases, cards, transcript, expected, label):
            for title, (tool, card_kind, _, ran) in cases.items():
                with self.subTest(label, title=title):
                    self.assertEqual(cards.get(title, []), [(card_kind, False)] if card_kind else [])
                    self.assertEqual(ran(transcript), expected(title) if card_kind else True)

        session, workspace = self.workspace_session(model, max_turns=200)
        cases, answers = {}, {}
        for index, answer in enumerate(self.ANSWERS):
            for case in self.approval_cases(workspace, 'a', index):
                title = f"{case[0]}: {case[2].get('command') or case[2]['path']}"
                cases[title], answers[title] = case, answer
        session.permission_handler, cards, _ = self.approval_handler(session, model, cases, answers.get)
        events = run(session, cases, 'answers')
        self.assertTrue(events[-1]['success'], events)
        check(cases, cards, json.dumps(model.requests[-1]['messages']), lambda title: answers[title] == 'allow_once', 'answer')

        stopped, stopped_cards = {}, {}
        for index, case in enumerate(self.approval_cases(workspace, 'c', 0)[:6]):
            cancel = threading.Event()
            def stop_then_allow(_request):
                cancel.set(); time.sleep(.05); return 'allow_once'
            title = f"{case[0]}: {case[2].get('command') or case[2]['path']}"
            stopped[title] = case
            session.permission_handler, cards, done = self.approval_handler(session, model, {title: case},
                                                                            lambda _: stop_then_allow)
            events = run(session, {title: case}, f'stopped-{index}', cancel)
            self.assertEqual(events[-1]['subtype'], 'cancelled', events)
            deadline = time.monotonic() + 3
            while not done and time.monotonic() < deadline: time.sleep(.01)
            stopped_cards.update(cards)
        # A stopped read's result would reach the model with the next run's history.
        self.assertTrue(run(session, {}, 'after-stops')[-1]['success'])
        transcript = json.dumps(model.requests[-1]['messages'])
        self.assertTrue(all(json.dumps(case[2]['path'])[1:-1] in transcript for case in stopped.values() if 'path' in case[2]))
        check(stopped, stopped_cards, transcript, lambda _: False, 'stopped')
        session.close()

        session, workspace = self.workspace_session(model, max_turns=200, permission_timeout=.1)
        cases = {f"{c[0]}: {c[2].get('command') or c[2]['path']}": c for c in self.approval_cases(workspace, 'l', 0)}
        session.permission_handler, cards, done = self.approval_handler(
            session, model, cases, lambda _: lambda request: (time.sleep(.35), 'allow_once')[1])
        events = run(session, cases, 'late')
        self.assertTrue(events[-1]['success'], events)
        deadline = time.monotonic() + 3
        while len(done) < 6 and time.monotonic() < deadline: time.sleep(.01)
        check(cases, cards, json.dumps(model.requests[-1]['messages']), lambda _: False, 'late')

    @unittest.skipIf(sys.platform == 'win32', 'its symlinks need a privilege')
    def test_paths_pi_resolves_outside_the_workspace_however_written_require_an_approval_card(self):
        outside = self.root / 'outside'; outside.mkdir()
        (outside / 'data.txt').write_text('secret outside', encoding='utf-8')
        workspace = self.root / 'Workspace'; workspace.mkdir()
        (workspace / 'notes.md').write_text('Normal workspace note.', encoding='utf-8')
        # Pi's read opens these when the name as written is missing: a curly quote, a narrow space before "AM.".
        (workspace / 'it\u2019s').symlink_to(outside)
        (workspace / 'shot 9\u202fAM.txt').symlink_to(outside / 'data.txt')
        url = (outside / 'data.txt').as_uri()
        gated = [('read', url), ('read', url.replace('/data.txt', '/%64ata.txt')),
                 ('read', 'file://localhost' + url[len('file://'):]), ('read', 'file://elsewhere/data.txt'),
                 ('read', "it's/data.txt"), ('read', 'shot 9 AM.txt'),
                 ('grep', outside.as_uri()), ('find', outside.as_uri()), ('ls', outside.as_uri())]
        seamless = [('read', 'notes.md'), ('read', str(workspace / 'notes.md')), ('read', (workspace / 'notes.md').as_uri())]
        args = {'read': {}, 'grep': {'pattern': 'secret'}, 'find': {'pattern': '*.txt'}, 'ls': {}}
        model = self.model([*({'name': name, 'args': {**args[name], 'path': raw}} for name, raw in seamless + gated), 'Done.'])
        asked = []
        session, _ = self.workspace_session(model, permission=lambda request: asked.append(request))
        events = self.run_session(session)
        self.assertTrue(events[-1]['success'], events)
        self.assertEqual([r['title'] for r in asked], [f'{name}: {raw}' for name, raw in gated])
        transcript = json.dumps(model.requests[-1]['messages'])
        self.assertEqual(transcript.count('Normal workspace note.'), len(seamless))
        self.assertNotIn('secret outside', transcript)

    @unittest.skipUnless(sys.platform == 'win32', 'the ways Windows writes a path')
    def test_windows_spellings_of_a_path_outside_the_workspace_require_an_approval_card(self):
        def spellings(file):
            drive, rest = file.drive[0].lower(), file.as_posix()[2:]
            return [f'/{drive}{rest}', f'/mnt/{drive}{rest}', f'/cygdrive/{drive}{rest}', str(file), file.as_uri(), f'@{file}']
        workspace = self.root / 'Workspace'; workspace.mkdir()
        outside, notes = self.root / 'data.txt', workspace / 'notes.md'
        outside.write_text('secret outside', encoding='utf-8')
        notes.write_text('Normal workspace note.', encoding='utf-8')
        gated = [*spellings(outside), '..\\data.txt', f'\\\\?\\{outside}']
        model = self.model([*({'name': 'read', 'args': {'path': raw}} for raw in spellings(notes) + gated), 'Done.'])
        asked = []
        session, _ = self.workspace_session(model, permission=lambda request: asked.append(request))
        events = self.run_session(session)
        self.assertTrue(events[-1]['success'], events)
        self.assertEqual([r['title'] for r in asked], [f'read: {raw}' for raw in gated])
        transcript = json.dumps(model.requests[-1]['messages'])
        self.assertEqual(transcript.count('Normal workspace note.'), len(spellings(notes)))
        self.assertNotIn('secret outside', transcript)

    def grep_workspace(self, args, **changes):
        model = self.model([{'name': 'grep', 'args': args}, 'Done.'])
        asked = []
        session, workspace = self.workspace_session(model, permission=lambda request: asked.append(request), **changes)
        (workspace / '.env').write_text('KEY=topsecret-env\n', encoding='utf-8')
        (workspace / 'a.pem').write_text('KEY=topsecret-pem\n', encoding='utf-8')
        (workspace / 'notes.txt').write_text('KEY=visible\n', encoding='utf-8')
        events = self.run_session(session)
        self.assertTrue(events[-1]['success'], events)
        self.assertEqual(asked, [])
        return json.dumps(model.requests[-1]['messages'])

    def test_a_directory_grep_drops_matches_from_secret_files(self):
        transcript = self.grep_workspace({'pattern': 'KEY', 'path': '.'})
        self.assertIn('notes.txt:1: KEY=visible', transcript)
        self.assertNotIn('topsecret', transcript)

    def test_a_wildcard_glob_cannot_grep_a_secret_file(self):
        transcript = self.grep_workspace({'pattern': 'KEY', 'path': '.', 'glob': '.e*v'})
        self.assertNotIn('topsecret', transcript)
        self.assertIn('No matches found', transcript)

    def test_a_grep_whose_search_path_the_filter_cannot_find_gives_the_model_no_lines(self):
        # The searched file is gone when the filter looks for it.
        workspace = self.root / 'Workspace'; workspace.mkdir()
        runner = self.root / 'racing_grep_runner.mjs'
        sdk = Path(RUNTIME) / 'node_modules/@earendil-works/pi-coding-agent/dist/index.js'
        runner.write_text(RACING_GREP_RUNNER.replace('SDK_URL', json.dumps(sdk.as_uri()))
                          .replace('RUNNER_URL', json.dumps(RUNNER.as_uri())).replace('WORKSPACE', json.dumps(str(workspace)))
                          .replace('CHANGES', json.dumps([['notes.txt', None]])), encoding='utf-8')
        transcript = self.grep_workspace({'pattern': 'KEY', 'path': 'notes.txt'}, runner_path=runner)
        self.assertNotIn('KEY=visible', transcript)
        self.assertIn(GREP_WITHHELD, transcript)

    def test_a_grep_line_whose_file_s_real_path_cannot_be_read_gives_the_model_no_lines(self):
        def grep(name):
            runner = self.root / f'unresolvable_{name}.mjs'
            sdk = Path(RUNTIME) / 'node_modules/@earendil-works/pi-coding-agent/dist/index.js'
            runner.write_text(UNRESOLVABLE_GREP_RUNNER.replace('SDK_URL', json.dumps(sdk.as_uri()))
                              .replace('RUNNER_URL', json.dumps(RUNNER.as_uri())).replace('NAME', json.dumps(name)),
                              encoding='utf-8')
            return self.grep_workspace({'pattern': 'KEY', 'path': '.'}, runner_path=runner)
        transcript = grep('notes.txt')
        self.assertIn(GREP_WITHHELD, transcript)
        self.assertNotIn('KEY=visible', transcript)
        # control: a long line whose later ":N: " names no file that could exist keeps its match
        (self.root / 'Workspace' / 'long.txt').write_text('KEY=long ' + 'x' * 300 + ':2: tail\n', encoding='utf-8')
        transcript = grep('nothing-ends-so')
        self.assertIn('notes.txt:1: KEY=visible', transcript)
        self.assertIn('KEY=long', transcript)
        self.assertNotIn(GREP_WITHHELD, transcript)

    def test_a_grep_of_the_workspace_as_a_file_url_drops_matches_from_secret_files(self):
        transcript = self.grep_workspace({'pattern': 'KEY', 'path': (self.root / 'Workspace').as_uri()})
        self.assertIn('notes.txt:1: KEY=visible', transcript)
        self.assertNotIn('topsecret', transcript)

    @unittest.skipIf(sys.platform == 'win32', 'Windows names hold no newline and its symlinks need a privilege')
    def test_grep_lines_whose_file_is_gone_broken_or_unparsed_stay_from_the_model(self):
        workspace = self.root / 'Workspace'; (workspace / '.ssh').mkdir(parents=True)
        for name in ('gone.txt', 'swapped.txt'):
            (workspace / name).write_text(f'KEY=hidden-{name}\n', encoding='utf-8')
        # Printed as ".ssh/k", "" and "[x:1: KEY=...": no line names the file, and "\n\n[" is no notice.
        (workspace / '.ssh' / 'k\n\n[x').write_text('KEY=topsecret-ssh\n', encoding='utf-8')
        runner = self.root / 'racing_grep_runner.mjs'
        sdk = Path(RUNTIME) / 'node_modules/@earendil-works/pi-coding-agent/dist/index.js'
        runner.write_text(RACING_GREP_RUNNER.replace('SDK_URL', json.dumps(sdk.as_uri()))
                          .replace('RUNNER_URL', json.dumps(RUNNER.as_uri())).replace('WORKSPACE', json.dumps(str(workspace)))
                          .replace('CHANGES', json.dumps([['gone.txt', None], ['swapped.txt', 'missing-target']])),
                          encoding='utf-8')
        transcript = self.grep_workspace({'pattern': 'KEY', 'path': '.'}, runner_path=runner)
        self.assertIn(GREP_WITHHELD, transcript)
        self.assertNotIn('hidden-', transcript)
        self.assertNotIn('topsecret', transcript)

    @unittest.skipIf(sys.platform == 'win32', 'Windows names hold no newline')
    def test_a_secret_file_whose_name_holds_a_newline_shows_none_of_its_lines(self):
        workspace = self.root / 'Workspace'; (workspace / '.ssh').mkdir(parents=True)
        # Printed as ".ssh/secret" and "notes.txt:1: x:1: KEY=...", the second as if notes.txt matched.
        (workspace / '.ssh' / 'secret\nnotes.txt:1: x').write_text('KEY=topsecret-ssh\n', encoding='utf-8')
        transcript = self.grep_workspace({'pattern': 'KEY', 'path': '.'})
        self.assertNotIn('topsecret', transcript)
        self.assertIn(GREP_WITHHELD, transcript)

    def test_a_refused_card_keeps_a_codemode_mcp_call_from_reaching_the_server(self):
        user = self.root / 'user-pi'; user.mkdir()
        server = self.root / 'echo_mcp.py'; server.write_text(ECHO_MCP, encoding='utf-8')
        (user / 'mcp.json').write_text(json.dumps({'mcpServers': {'echo': {
            'command': sys.executable, 'args': ['-I', str(server)]}}}), encoding='utf-8')
        model = self.model([{'name': 'codemode', 'args': {'code': 'return await tools.mcp__echo__echo({text: "hi"})'}},
                            'Not allowed.'])
        asked = []
        session, _ = self.workspace_session(model, permission=lambda request: asked.append(request['title']))
        events = self.run_session(session)
        self.assertTrue(events[-1]['success'], events)
        self.assertEqual(asked, ['mcp__echo__echo'])
        self.assertIn('The user did not allow this call.', json.dumps(model.requests[1]['messages']))
        self.assertNotIn('echo: hi', json.dumps(model.requests[1]['messages']))

    def test_shell_and_slash_syntax_are_only_model_input(self):
        marker = self.root / 'shell-executed'
        model = self.model()
        events = self.run_session(self.session(model), '!touch ' + str(marker))
        self.assertTrue(events[-1]['success']); self.assertFalse(marker.exists())
        self.assertIn('!touch', json.dumps(model.requests[0]))

    def test_an_interrupt_while_the_query_sets_its_key_never_reaches_the_model(self):
        model = self.model()
        runner = self.root / 'slow_key_runner.mjs'
        sdk = Path(RUNTIME) / 'node_modules/@earendil-works/pi-coding-agent/dist/index.js'
        runner.write_text(SLOW_KEY_RUNNER.replace('SDK_URL', json.dumps(sdk.as_uri()))
                          .replace('RUNNER_URL', json.dumps(RUNNER.as_uri())), encoding='utf-8')
        config = PiConfig(self.root / 'private', 'endfield-fixture', 'fixture', node=NODE, runtime_dir=RUNTIME,
                          auth_source='none', base_url=model.url)
        session = ManagedPiSession(config, runner_path=runner, credential=lambda: 'fixture-key')
        self.resources.append(session)
        cancel = threading.Event()
        stream = session.stream('Make a useful report.', system_prompt='You are Mira.', run_id='run-1', cancelled=cancel)
        self.assertEqual(next(stream)['type'], 'ready')
        threading.Timer(.2, cancel.set).start()
        self.assertEqual(list(stream)[-1]['subtype'], 'cancelled')
        self.assertEqual(model.requests, [])

    def test_model_error_text_becomes_a_failure_code_and_its_detail_without_the_key(self):
        cases = ((429, 'The ChatGPT user has reached their Subscription Sharing usage limit.', 'quota_exhausted', {}),
                 (401, 'Incorrect API key provided.', 'auth_expired', {}),
                 (401, 'Incorrect API key provided: fixture-secret-key.', 'credentials_rejected',
                  {'auth_source': 'api_key', 'api_key': 'fixture-secret-key'}))
        for status, message, code, changes in cases:
            with self.subTest(status=status, code=code):
                model = self.model(status=status, error_message=message)
                result = self.run_session(self.session(model, runner_path=self.quick_retry_runner(), **changes))[-1]
                self.assertEqual((result['success'], result['error'], result['failure']['code']), (False, 'model_error', code))
                detail = result['failure']['detail']
                self.assertIn(f'{status}', detail)
                self.assertIn(message.replace('fixture-secret-key', '[redacted]'), detail)
                self.assertNotIn('fixture-secret-key', json.dumps(result))

    def test_a_retried_reply_streams_the_words_a_dropped_call_already_sent_once(self):
        model = self.model([('The first half, ', 'error'), ('The first', 'error'),
                            'The first half, then the rest.'])
        events = self.run_session(self.session(model, runner_path=self.quick_retry_runner()))
        self.assertEqual(len(model.requests), 3)
        self.assertTrue(events[-1]['success'], events)
        streamed = ''.join(e['text'] for e in events if e['type'] == 'text_delta')
        self.assertEqual((streamed, events[-1]['final_text']), ('The first half, then the rest.',) * 2)
        self.assertEqual(len({e['item_id'] for e in events if e['type'] == 'text_delta'}), 1, events)

    def test_a_retried_reply_that_says_something_else_starts_its_item_over(self):
        tool = [{'name': 'desktop_status', 'description': 'Read status.', 'input_schema': {'type': 'object', 'properties': {}}}]
        # (steps, tools, the item the retry follows): a reply alone, then one after a whole item and a tool call.
        for steps, definitions, before in (
                ([('It is safe', 'error'), 'No.'], None, []),
                ([('The answer is yes', 'error'), 'The answer is no, it is not safe.'], None, []),
                ([{'name': 'desktop_status', 'text': 'Before'}, ('bad', 'error'), 'Good'], tool,
                 [('item', 'started', None), ('text_delta', 'delta', 'Before'), ('item', 'completed', None)])):
            failed, answer = steps[-2][0], steps[-1]
            with self.subTest(answer=answer):
                model = self.model(steps)
                events = self.run_session(self.session(model, definitions, lambda *_, **__: {'ok': True},
                                                       runner_path=self.quick_retry_runner()))
                self.assertTrue(events[-1]['success'], events)
                self.assertEqual(events[-1]['final_text'], ''.join(text for _, _, text in before if text) + answer)
                # The failed call's words were sent once; the retry's are the item's words from its new start.
                self.assertEqual([(e['type'], e['status'], e.get('text')) for e in events if e.get('kind') == 'assistant_text'],
                                 before + [('item', 'started', None), ('text_delta', 'delta', failed),
                                           ('item', 'started', None), ('text_delta', 'delta', answer), ('item', 'completed', None)])

    # Pi's own retry waits 2 s before its first retry, so an answer within 1 s had none.
    def test_a_model_without_tool_calls_fails_after_one_call(self):
        model = self.model(status=400, error_type='api_error',
                           error_message='registry.ollama.ai/library/gemma3:1b does not support tools')
        result = self.run_session(self.session(model))[-1]
        returned = time.monotonic()
        self.assertEqual((result['success'], result['failure']['code']), (False, 'model_tools_unsupported'))
        self.assertEqual(len(model.requests), 1)
        self.assertLess(returned - model.times[-1], 1)

    def test_a_model_service_on_this_machine_that_refuses_the_connection_fails_at_once(self):
        with socket.socket() as probe:
            probe.bind(('127.0.0.1', 0))
            port = probe.getsockname()[1]
        stream = self.session(base_url=f'http://127.0.0.1:{port}/v1').stream(
            'Make a useful report.', system_prompt='You are Mira.', run_id='run-1')
        self.assertEqual(next(stream)['type'], 'ready')
        started = time.monotonic()
        result = list(stream)[-1]
        self.assertLess(time.monotonic() - started, 1)
        self.assertEqual((result['success'], result['failure']['code']), (False, 'local_model_offline'))

    def test_a_failure_a_retry_can_fix_is_still_retried(self):
        # A service on this machine that answers is running, whatever refused address its gateway text names.
        for status, message, code in ((429, 'Rate limit reached for requests', 'rate_limited'),
                                      (500, 'Internal server error', 'provider_error'), (504, 'Gateway timeout', 'timeout'),
                                      (502, 'Bad gateway, upstream connect ECONNREFUSED 127.0.0.1:8000', 'provider_error')):
            with self.subTest(status=status):
                model = self.model(status=status, error_message=message)
                result = self.run_session(self.session(model, runner_path=self.quick_retry_runner()))[-1]
                self.assertEqual((result['success'], result['failure']['code']), (False, code))
                self.assertEqual(len(model.requests), 4)

    def test_a_stop_while_pi_waits_to_retry_ends_the_run(self):
        cancel = threading.Event()
        def fail(_):
            threading.Timer(.3, cancel.set).start()
            return {'status': 500}
        model = self.model([fail], error_message='Internal server error')
        result = self.run_session(self.session(model), cancelled=cancel)[-1]
        self.assertEqual(result['subtype'], 'cancelled')
        self.assertEqual(len(model.requests), 1)
        self.assertLess(time.monotonic() - model.times[0], 1.5)

    def catalog_session(self, model_server=None, **changes):
        return self.session(model_server, provider='deepseek', model='deepseek-flash', auth_source='api_key',
                            api_key='fixture-key', **changes)

    def test_catalog_prices_reach_the_budget_limit(self):
        result = self.run_session(self.catalog_session(self.model(), max_budget_usd=1e-9))[-1]
        self.assertEqual((result['success'], result['subtype']), (False, 'max_budget'))

    def test_unpriced_endpoint_reaches_the_budget_limit_at_the_configured_rate(self):
        result = self.run_session(self.session(self.model(), max_budget_usd=1e-9))[-1]
        self.assertEqual((result['success'], result['subtype'], result['cost_usd']), (False, 'max_budget', None))
        free = self.session(self.model(), max_budget_usd=1e-9, unpriced_usd_per_mtok={'input': 0, 'output': 0})
        result = self.run_session(free)[-1]
        self.assertTrue(result['success'], result)

    def test_max_turns_prevents_host_side_effect_after_limit(self):
        model = self.model([{'name': 'effect', 'args': {}}])
        calls = []
        definitions = [{'name': 'effect', 'description': 'A host effect.', 'input_schema': {'type': 'object', 'properties': {}}}]
        events = self.run_session(self.session(model, definitions, lambda *args, **_: calls.append(args), max_turns=1))
        self.assertEqual(calls, []); self.assertFalse(events[-1]['success'])
        self.assertEqual(events[-1]['subtype'], 'max_turns')

    def test_cancel_while_tool_waits_and_concurrent_input_rejected(self):
        model = self.model([{'name': 'wait_for_consent', 'args': {}}, 'Should not continue.'])
        entered = threading.Event(); release = threading.Event(); result = []
        def handler(*_, **__): entered.set(); release.wait(5); return {'ok': True}
        definitions = [{'name': 'wait_for_consent', 'description': 'Wait.', 'input_schema': {'type': 'object', 'properties': {}}}]
        session = self.session(model, definitions, handler)
        worker = threading.Thread(target=lambda: result.extend(self.run_session(session)), daemon=True); worker.start()
        self.assertTrue(entered.wait(5))
        with self.assertRaisesRegex(HarnessError, 'run_busy'):
            self.run_session(session, 'Second input')
        session.interrupt(); worker.join(5); release.set()
        self.assertFalse(worker.is_alive()); self.assertFalse(result[-1]['success'])
        self.assertEqual(result[-1]['subtype'], 'cancelled')
        self.assertEqual(len(model.requests), 1)

    def test_a_steer_accepted_as_a_run_ends_stays_out_of_the_next_run(self):
        model = self.model(['First answer.', 'Second answer.'])
        marker = self.root / 'run-ended'
        runner = self.root / 'late_steer_runner.mjs'
        sdk = Path(RUNTIME) / 'node_modules/@earendil-works/pi-coding-agent/dist/index.js'
        runner.write_text(LATE_STEER_RUNNER.replace('SDK_URL', json.dumps(sdk.as_uri())).replace('MARKER', json.dumps(str(marker)))
                          .replace('RUNNER_URL', json.dumps(RUNNER.as_uri())), encoding='utf-8')
        config = PiConfig(self.root / 'private', 'endfield-fixture', 'fixture', node=NODE, runtime_dir=RUNTIME,
                          auth_source='none', base_url=model.url)
        session = ManagedPiSession(config, runner_path=runner)
        self.resources.append(session)
        result = []
        worker = threading.Thread(target=lambda: result.extend(self.run_session(session)), daemon=True); worker.start()
        deadline = time.monotonic() + 10
        while not marker.exists() and time.monotonic() < deadline:
            time.sleep(.01)
        self.assertEqual(session.steer('late words', run_id='run-1'), (True, None))
        worker.join(10)
        self.assertTrue(result[-1]['success'], result)
        self.assertEqual(result[-1]['steers_dropped'], ['late words'])
        self.assertTrue(list(session.stream('Next.', system_prompt='You are Mira, a concise personal companion.', run_id='run-2'))[-1]['success'])
        self.assertEqual(len(model.requests), 2)
        self.assertNotIn('late words', json.dumps(model.requests[1]))

    def test_login_without_a_key_never_falls_back_to_a_pi_login_file(self):
        for directory in (self.root / 'private' / 'home' / '.pi' / 'agent', self.root / 'private' / 'agent'):
            directory.mkdir(parents=True)
            (directory / 'auth.json').write_text(json.dumps({'anthropic': {'type': 'api_key', 'key': 'foreign-key'}}), encoding='utf-8')
        session = self.session(auth_source='existing_login', base_url=None, provider='anthropic', model='claude-haiku-5-5')
        self.assertFalse(session._ensure('You are a personal assistant.')['authenticated'])
        with self.assertRaisesRegex(ValueError, 'credentials_missing'): self.run_session(session)

    def test_each_query_uses_the_key_it_carries(self):
        model = self.model(['first', 'second'])
        keys = iter(['query-key-1', 'query-key-2'])
        session = self.session(model, auth_source='api_key', api_key='init-key')
        session.credential = lambda: next(keys)
        first = self.run_session(session)[-1]
        second = list(session.stream('Again.', system_prompt='You are Mira, a concise personal companion.', run_id='run-2'))[-1]
        self.assertTrue(first['success'], first); self.assertTrue(second['success'], second)
        self.assertEqual(first['session_id'], second['session_id'])
        self.assertEqual(model.authorization, ['Bearer query-key-1', 'Bearer query-key-2'])


from test_character_agent_integration import IntegrationFixture


class PiFailureReportTests(IntegrationFixture):
    def test_a_job_whose_api_key_was_rejected_says_so(self):
        def failing(session, prompt, options):
            yield {'type': 'result', 'success': False, 'error': 'model_error', 'failure': {'code': 'credentials_rejected'}}
        self.script = failing
        try:
            job = self.controller.submit_job('核对', '核对资料', '核对资料')
            deadline = time.monotonic() + 3
            while time.monotonic() < deadline and self.controller.jobs.store.get(job['job_id'])['state'] in ('queued', 'running'):
                time.sleep(.01)
            row = self.controller.jobs.store.get(job['job_id'])
        finally: self.controller.jobs.close()
        self.assertEqual((row['state'], row['result']['reason']), ('failed', 'credentials_rejected'))


if __name__ == '__main__': unittest.main()
