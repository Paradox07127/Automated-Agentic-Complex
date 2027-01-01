#!/usr/bin/env python3
"""Read-only check of every UI-readable agentd route against a running Endfield app; only GET is sent."""
import argparse
import datetime
import http.client
import json
import os
from pathlib import Path
import re
import sys
import time
import urllib.parse

ROOT = Path(__file__).resolve().parents[2]
ROUTES = ROOT / 'protocol/ui-bridge/routes.json'
RUNTIME = (Path(os.environ['LOCALAPPDATA'], 'Agentic Complex/agentd') if os.name == 'nt' else
           Path.home() / 'Library/Application Support/AgenticComplex/agentd') / 'ui-runtime.json'
TIMEOUT = 20
LOOPBACK = {'127.0.0.1', '::1', 'localhost'}
# What a working app answers for a part that is switched off or that the character does not have.
UNAVAILABLE = {'plugin_off', 'no_character', 'motion_graph_missing'}
# They answer 400 or 409 without an argument that only the page knows.
NEED_ARGUMENT = {'/voice/reference', '/behavior/motion_edits', '/character/models'}
ID_KEYS = {'/sessions': 'session_id', '/trace/turns': 'trace_id', '/agent/runs': 'run_id'}  # elsewhere id


def ui_routes(routes):
    return [r for r in routes if r['method'] == 'GET' and {'main', 'stack'} & set(r['surfaces'])]


def fetch(base, token, path):
    """(status or error text, body bytes, milliseconds); a direct connection, whatever the proxy variables say."""
    url = urllib.parse.urlsplit(base)
    connection = http.client.HTTPConnection(url.hostname, url.port, timeout=TIMEOUT)
    started = time.monotonic()
    try:
        connection.request('GET', url.path.rstrip('/') + path, headers={'Authorization': 'Bearer ' + token})
        response = connection.getresponse()
        status, body = response.status, response.read()
    except (http.client.RemoteDisconnected, ConnectionResetError, http.client.IncompleteRead):
        status, body = '连接被关', b''
    except TimeoutError:
        status, body = '超时', b''
    except (OSError, http.client.HTTPException) as e:
        status, body = f'错误 {e!r}', b''
    finally:
        connection.close()
    return status, body, (time.monotonic() - started) * 1000


def unavailable(status, body):
    """The error code of an answer in UNAVAILABLE, else None."""
    if status not in (404, 409):
        return None
    return next((error for error in UNAVAILABLE if f'"{error}"'.encode() in body), None)


def sample_path(pattern, listing, tail, body):
    """The path of pattern for the first item of the listing whose id fits it, or None."""
    for item in [v for v in json.loads(body).values() if isinstance(v, list)][0]:
        value = str(item[ID_KEYS.get(listing, 'id')])
        if re.fullmatch(pattern, f'{listing}/{value}{tail}'):
            return f'{listing}/{urllib.parse.quote(value, safe="")}{tail}'
    return None


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--runtime', type=Path, default=RUNTIME)
    args = parser.parse_args(argv)
    runtime = json.loads(args.runtime.read_text(encoding='utf-8'))
    base, token = runtime['base_url'], runtime['ui_token']
    if urllib.parse.urlsplit(base).hostname not in LOOPBACK:
        parser.error(f'base_url {base} is not on loopback; the UI token goes only there')
    today = datetime.date.today().isoformat()
    queries = {'/brief/day': f'?date={today}', '/brief/range': f'?from={today}&to={today}',
               '^/characters/([a-z0-9_-]{1,64})/voice/references$': '?language=zh'}
    passed = failed = skipped = 0
    answers = {}

    def ask(path):
        if path not in answers:
            answers[path] = fetch(base, token, path)
        return answers[path]

    for route in ui_routes(json.loads(ROUTES.read_text(encoding='utf-8'))):
        path, query = route['path'], queries.get(route['path'], '')
        if path in NEED_ARGUMENT:
            skipped += 1
            print(f'SKIP  {path}  要页面给参数', flush=True)
            continue
        if path.startswith('^'):
            # ^/agent/runs/(x)/items$: the listing, the id (its group may hold a '/') and the rest.
            listing, tail = re.fullmatch(r'\^(/[a-z/-]+)/\(.+\)((?:/[a-z-]+)*)\$', path).groups()
            status, body, ms = ask(listing)
            if status == 200:
                try:
                    path = sample_path(path, listing, tail, body)
                except (ValueError, LookupError, AttributeError, TypeError):
                    status = f'{listing} 的回答里读不出 id'
                if path is None:
                    skipped += 1
                    print(f"SKIP  {route['path']}  没有样本 id", flush=True)
                    continue
        if not path.startswith('^'):
            path += query
            status, body, ms = ask(path)
        if reason := unavailable(status, body):
            skipped += 1
            print(f'SKIP  {path}  {reason}', flush=True)
            continue
        ok = isinstance(status, int) and 200 <= status < 300
        passed += ok; failed += not ok
        print(f"{'PASS' if ok else 'FAIL'}  {path}  {status}  {len(body)} B  {ms:.0f} ms", flush=True)
    print(f'汇总：通过 {passed}，失败 {failed}，跳过 {skipped}', flush=True)
    return 1 if failed else 0


if __name__ == '__main__':
    sys.exit(main())
