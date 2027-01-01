import contextlib
import datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import io
import json
import os
from pathlib import Path
import tempfile
import threading
import unittest
from unittest import mock

import live_routes

TOKEN = 'test-token'
ROUTES = ['/ok', '/closed', '/garbled', '/broken', '/off', '/brief/day', '/brief/range', '/work', '^/work/([^/]{1,200})/steps$',
          '^/conversations/([a-f0-9]{32})/turns$', '^/episodes/([^/]{1,64})/evidence$', '^/memory/([^/]{1,64})/notes$', '^/lists/([^/]{1,64})/rows$',
          '^/items/([^/]{1,64})/rows$', '/character/models']
CONVERSATION = '0123456789abcdef' * 2
TODAY = datetime.date.today().isoformat()
ANSWERS = {
    '/ok': (200, {'ok': True}),
    '/broken': (500, {'error': 'boom'}),
    '/off': (409, {'error': 'plugin_off', 'plugin': 'dance'}),
    f'/brief/day?date={TODAY}': (200, {}),
    f'/brief/range?from={TODAY}&to={TODAY}': (200, {}),
    '/work': (200, {'work': [{'id': 'task 1', 'session_id': 's'}]}),
    '/work/task%201/steps': (200, {'steps': []}),
    '/conversations': (200, {'conversations': [{'id': 'x'}, {'id': CONVERSATION}]}),
    f'/conversations/{CONVERSATION}/turns': (200, {'turns': []}),
    '/episodes': (500, {'error': 'boom'}),
    '/memory': (200, {'facts': []}),
    '/lists': (200, {}),
    '/items': (200, {'items': [{'name': 'x'}]}),
}


class Handler(BaseHTTPRequestHandler):
    requests = []

    def log_message(self, *args):
        pass

    def reply(self, status, payload):
        body = json.dumps(payload).encode()
        self.send_response(status)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        Handler.requests.append(self.path)
        if self.headers.get('Authorization') != 'Bearer ' + TOKEN:
            return self.reply(401, {'error': 'unauthorized'})
        if self.path == '/closed':
            self.close_connection = True
            return
        if self.path == '/garbled':
            self.close_connection = True
            return self.wfile.write(b'garbled\r\n\r\n')
        return self.reply(*ANSWERS.get(self.path, (400, {'error': 'unexpected'})))


class Proxy(BaseHTTPRequestHandler):
    """Answers every request 200, as a proxy that forwards it would."""
    requests = []

    def log_message(self, *args):
        pass

    def do_GET(self):
        Proxy.requests.append((self.path, self.headers.get('Authorization')))
        Handler.reply(self, 200, {})


class LiveRoutesTest(unittest.TestCase):
    def setUp(self):
        Handler.requests = []
        self.server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.runtime = Path(directory.name) / 'ui-runtime.json'
        self.runtime.write_text(json.dumps({'base_url': f'http://127.0.0.1:{self.server.server_address[1]}',
                                            'ui_token': TOKEN}), encoding='utf-8')

    def proxied(self):
        """Points http_proxy at a recording server for the rest of the test."""
        Proxy.requests = []
        proxy = ThreadingHTTPServer(('127.0.0.1', 0), Proxy)
        threading.Thread(target=proxy.serve_forever, daemon=True).start()
        self.addCleanup(proxy.server_close)
        self.addCleanup(proxy.shutdown)
        environ = {k: v for k, v in os.environ.items() if k.lower() != 'no_proxy'}
        environ['http_proxy'] = environ['HTTP_PROXY'] = f'http://127.0.0.1:{proxy.server_address[1]}'
        self.enterContext(mock.patch.dict(os.environ, environ, clear=True))

    def run_script(self):
        routes = self.runtime.with_name('routes.json')
        routes.write_text(json.dumps([{'method': 'GET', 'path': path, 'surfaces': ['main']} for path in ROUTES]), encoding='utf-8')
        out = io.StringIO()
        with mock.patch.object(live_routes, 'ROUTES', routes), contextlib.redirect_stdout(out):
            code = live_routes.main(['--runtime', str(self.runtime)])
        return code, out.getvalue().splitlines()

    def test_only_a_route_that_works_or_is_switched_off_keeps_the_run_green(self):
        code, lines = self.run_script()
        self.assertEqual(code, 1)
        # The result and the path of each line; a listing that fails fails the routes under it.
        self.assertEqual([tuple(line.split()[:2]) for line in lines[:-1]], [
            ('PASS', '/ok'), ('FAIL', '/closed'), ('FAIL', '/garbled'), ('FAIL', '/broken'), ('SKIP', '/off'),
            ('PASS', f'/brief/day?date={TODAY}'), ('PASS', f'/brief/range?from={TODAY}&to={TODAY}'), ('PASS', '/work'),
            ('PASS', '/work/task%201/steps'), ('PASS', f'/conversations/{CONVERSATION}/turns'),
            ('FAIL', '^/episodes/([^/]{1,64})/evidence$'), ('SKIP', '^/memory/([^/]{1,64})/notes$'),
            ('FAIL', '^/lists/([^/]{1,64})/rows$'), ('FAIL', '^/items/([^/]{1,64})/rows$'),
            ('SKIP', '/character/models')], lines)
        self.assertEqual(Handler.requests.count('/work'), 1)

    def test_the_proxy_variables_never_see_the_token(self):
        self.proxied()
        self.run_script()
        self.assertEqual(Proxy.requests, [])
        self.assertIn('/ok', Handler.requests)

    def test_a_base_url_off_loopback_is_refused_before_any_request(self):
        self.proxied()
        self.runtime.write_text(json.dumps({'base_url': 'http://10.255.255.1:48800', 'ui_token': TOKEN}), encoding='utf-8')
        with self.assertRaises(SystemExit) as raised:
            self.run_script()
        self.assertEqual(raised.exception.code, 2)
        self.assertEqual(Proxy.requests, [])


if __name__ == '__main__':
    unittest.main()
