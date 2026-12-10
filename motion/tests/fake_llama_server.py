"""Stands in for llama-server in test_text_encoder_llama with the routes LlamaQwen3Encoder uses.
Token ids are the prompt's code points, each token's hidden state is HIDDEN copies of its id, the translation is
always ENGLISH, and every POST is appended as a JSON line to <model>.log."""
import argparse
import json
import os
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HIDDEN = 8
ENGLISH = 'A person waves.'


def main():
    p = argparse.ArgumentParser(allow_abbrev=False)
    p.add_argument('-m', required=True)
    p.add_argument('--host', required=True)
    p.add_argument('--port', type=int, required=True)
    args, _ = p.parse_known_args()
    key = os.environ['LLAMA_API_KEY']

    class Handler(BaseHTTPRequestHandler):
        def _json(self, status, obj):
            body = json.dumps(obj).encode()
            self.send_response(status)
            self.send_header('Content-Type', 'application/json')
            self.send_header('Content-Length', str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self):
            self._json(200 if self.path == '/health' else 404, {'status': 'ok'})

        def do_POST(self):
            if self.headers.get('Authorization') != f'Bearer {key}':
                return self._json(401, {'error': 'invalid api key'})
            doc = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
            with open(args.m + '.log', 'a', encoding='utf-8') as f:
                f.write(json.dumps({'path': self.path, 'doc': doc}) + '\n')
            if self.path == '/tokenize':
                return self._json(200, {'tokens': [ord(c) for c in doc['content']]})
            if self.path == '/embedding':
                return self._json(200, [{'index': 0, 'embedding': [[float(t)] * HIDDEN for t in doc['content']]}])
            if self.path == '/v1/chat/completions':
                return self._json(200, {'choices': [{'message': {'role': 'assistant', 'content': ENGLISH + '\n'}}]})
            self._json(404, {'error': 'not found'})

        def log_message(self, *a):
            pass

    ThreadingHTTPServer((args.host, args.port), Handler).serve_forever()


if __name__ == '__main__':
    main()
