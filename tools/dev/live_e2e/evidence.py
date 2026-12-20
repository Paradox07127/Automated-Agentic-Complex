"""The pure half of the live end-to-end run: parsing the logs, agentd's journal and the bar's status record, and the
report's maths and text. Nothing here starts a process or reads a file."""
from datetime import datetime
import json
import re

LINE = re.compile(r'^(\S+) pid=(\d+) (?:(DEBUG|INFO|WARNING|ERROR|CRITICAL) )?([\w.-]+): (.*)$')
PROBLEM = re.compile(r'\b(ERROR|WARN|WARNING|CRITICAL)\b|:ERROR:|Traceback')
PAIR = re.compile(r'(\w+)=(\S*)')


def epoch(stamp):
    """Seconds since the epoch of an ISO 8601 time with its offset; None when it is not one."""
    try:
        return datetime.fromisoformat(stamp).timestamp()
    except (TypeError, ValueError):
        return None


def log_lines(text):
    """[{t, pid, level, source, message}] of an agentd or shell log; a line without a header (a traceback's) is added
    to the message of the line before it."""
    lines = []
    for raw in text.splitlines():
        match = LINE.match(raw)
        if match:
            stamp, pid, level, source, message = match.groups()
            lines.append({'t': epoch(stamp), 'pid': int(pid), 'level': level, 'source': source, 'message': message})
        elif lines and raw.strip():
            lines[-1]['message'] += '\n' + raw
    return lines


def problems(lines):
    """The lines a run must show: agentd's WARNING and ERROR lines, and any line that names one in its text."""
    return [line for line in lines if line['level'] in ('WARNING', 'ERROR', 'CRITICAL') or PROBLEM.search(line['message'])]


def raw_problems(text):
    """The lines of a log without headers (Electron's own output) that name an error or warning."""
    return [line for line in text.splitlines() if PROBLEM.search(line)]


def fields(message, prefix):
    """{key: value} of the `key=value` words after `prefix` in `message`, numbers as int; None when it lacks `prefix`."""
    if prefix not in message:
        return None
    values = {}
    for key, value in PAIR.findall(message.split(prefix, 1)[1]):
        values[key] = int(value) if value.isdigit() else value
    return values


def first(lines, text, after=None):
    """The time of the first line whose message holds `text` (at or after `after`); None when none does."""
    for line in lines:
        if text in line['message'] and line['t'] is not None and (after is None or line['t'] >= after):
            return line['t']
    return None


def turns(rows):
    """agentd's journal (`live.step` trace rows {t, status, trace, attrs}) as one dict per request, in order: when it
    started, its steps, how it ended, its timings and counts, and the counts a report needs."""
    by_trace = {}
    for row in rows:
        by_trace.setdefault(row['trace'], []).append(row)
    out = []
    for trace, steps in by_trace.items():
        steps.sort(key=lambda r: (r['attrs'].get('elapsed_ms', 0), r['t'] or 0))
        head = steps[0]
        started = head['t'] - head['attrs'].get('elapsed_ms', 0) / 1000 if head['t'] is not None else None
        end = next((s for s in steps if s['attrs'].get('stage') == 'end'), None)
        stage = lambda name: [s for s in steps if s['attrs'].get('stage') == name]  # noqa: E731
        narrations = stage('narrate')
        receipts = stage('receipt')
        out.append({
            'trace': trace, 'started': started,
            'steps': [{'stage': s['attrs'].get('stage'), 'status': s['status'], 'ms': s['attrs'].get('elapsed_ms'),
                       **{k: v for k, v in s['attrs'].items() if k not in ('stage', 'elapsed_ms', 'timings_ms', 'counts')}}
                      for s in steps],
            'end': end and {'status': end['status'], 'reason': end['attrs'].get('reason'), 'ms': end['attrs'].get('elapsed_ms'),
                            'dispatched': end['attrs'].get('dispatched', 0), 'verified': end['attrs'].get('verified', 0)},
            'timings_ms': (end or {}).get('attrs', {}).get('timings_ms', {}),
            'counts': (end or {}).get('attrs', {}).get('counts', {}),
            'progress_ms': [s['attrs'].get('elapsed_ms') for s in narrations if s['attrs'].get('kind') == 'progress'],
            'narrations': len(narrations),
            'command_failures': [s['attrs'].get('reason') for s in stage('command') if s['status'] == 'failed'],
            'ignored': [s['attrs'].get('reason') for s in stage('ignored')],
            'receipts_unverified': sum(1 for s in receipts if s['attrs'].get('sent') is True and s['attrs'].get('verified') is False),
            'first_receipt_ms': receipts[0]['attrs'].get('elapsed_ms') if receipts else None,
        })
    out.sort(key=lambda t: t['started'] or 0)
    return out


# Where a request's time went by agentd's own journal: its route step's `by` (local rules, the router model, or the
# fallback when the router gave no answer) and `route_ms`, then intervals of its end step's timings_ms (live/metrics.py).
TIMING_KEYS = ('route_by', 'route_ms', 'send_to_first_token', 'request_to_first_token', 'submit_to_first_action',
               'submit_to_verified', 'submit_to_playback')


def playback_ms(turn):
    """ms from a request's submit to the start of her first voiced clause: timings_ms's submit_to_playback, or the
    journal's playback step that agentd writes when playback starts after the request's end; None when neither."""
    played = (turn['timings_ms'] or {}).get('submit_to_playback')
    if played is None:
        played = next((s['ms'] for s in turn['steps'] if s['stage'] == 'playback' and s.get('status') == 'ok'), None)
    return played


def request_timings(turn):
    """{TIMING_KEYS: value} of a request of turns(); None where it has none, all None for no request."""
    if turn is None:
        return dict.fromkeys(TIMING_KEYS)
    route = next((s for s in turn['steps'] if s['stage'] == 'route'), {})
    timings = turn['timings_ms'] or {}
    return {'route_by': route.get('by'), 'route_ms': route.get('route_ms'),
            **{k: timings.get(k) for k in TIMING_KEYS[2:-1]}, 'submit_to_playback': playback_ms(turn)}


def request_at(requests, typed):
    """The first request of turns() that started at or after the Enter at `typed` (less a second of clock slack)."""
    return next((t for t in requests if t['started'] is not None and t['started'] >= typed - 1), None)


def journal_counts(requests):
    """What a scenario reports of its requests' journal: unknown results, refusals and malformed model lines."""
    unknown = sum(1 for t in requests if t['end'] and t['end']['status'] == 'unknown')
    refusals = [t['end']['reason'] for t in requests if t['end'] and t['end']['status'] == 'blocked']
    return {'requests_journaled': len(requests), 'unknown_results': unknown, 'refusals': refusals,
            'malformed_lines': sum(len(t['command_failures']) for t in requests),
            'ignored_lines': sum(len(t['ignored']) for t in requests),
            'unverified_receipts': sum(t['receipts_unverified'] for t in requests)}


def status_after(record, since):
    """The bar's status changes ({t, text, reply, progress}, its MutationObserver's) at or after `since`, in order."""
    return [r for r in sorted(record, key=lambda r: r['t']) if r['t'] >= since]


def first_status(record, since, test):
    """ms from `since` to the first status change after it that `test` accepts; None when none does."""
    for r in status_after(record, since):
        if test(r):
            return round((r['t'] - since) * 1000)
    return None


# /live/state phases (agent/agentd/live/session.py _state) with no request running and no card waiting; every other
# phase of a session that is on is a request at work (its progress notices too) or a pause.
SETTLED = ('sharing', 'waiting', 'dormant')
# Phases that wait for the user to answer a card; the bar hides its input field until then.
CARDS = ('review', 'manual')


def bar_result(record, since, busy):
    """The first status change at or after `since` that shows an answer or a result: not empty, not one of the `busy`
    texts, no progress line and no card."""
    return next((r for r in status_after(record, since) if r['text'] and r['text'] not in busy and not r.get('progress')
                 and not r.get('review') and not r.get('manual')), None)


def turn_over(state, record, since, busy):
    """Where the request typed at `since` (None: whatever ran before) stands by /live/state and the bar's record: 'card'
    when a card waits for the user, 'over' when agentd runs no request and the bar shows its answer or result, 'quiet'
    when agentd runs none but the bar shows none, None while it runs."""
    phase = state.get('phase')
    if phase in CARDS:
        return 'card'
    if phase not in SETTLED:
        return None
    return 'over' if since is None or bar_result(record, since, busy) else 'quiet'


def card_button(card, approve, title):
    """The button the user who typed the request presses on the bar's card ({review, manual, summary}): a manual card is
    closed; a review is approved only in an act scenario (`approve`) and only when it names the window `title`."""
    if card.get('manual'):
        return 'dismiss'
    if card.get('review'):
        return 'approve' if approve and title in card.get('summary', '') else 'decline'
    return None


def ms(start, end):
    return round((end - start) * 1000) if start is not None and end is not None else None


def presses_between(ledger, start, end=None, button=None):
    """The fixture's own press records in [start, end)."""
    return [e for e in ledger if e.get('event') == 'press' and e['t'] >= start and (end is None or e['t'] < end)
            and (button is None or e.get('button') == button)]


def yielded(ledger, enter, poke, steps, still=1.5):
    """The yield scenario's read-back: from the user's click at `poke` to her next press, presses within `still` s of it
    (she should be waiting), and presses of Next beyond the steps - 1 a request from step 1 needs."""
    after = presses_between(ledger, poke)
    return {'poke_to_resume_ms': ms(poke, after[0]['t'] if after else None),
            'presses_while_yielding': len(presses_between(ledger, poke, poke + still)),
            'extra_presses': max(0, len(presses_between(ledger, enter, button='Next')) - (steps - 1))}


def step_named(text):
    """The step a reply names (第 4 步, 第十二步, Step 5 of 12); None when it names none."""
    match = re.search(r'第\s*(\d+|[一二两三四五六七八九十]+)\s*步|Step\s*(\d+)', text or '')
    if not match:
        return None
    number = match.group(1) or match.group(2)
    return int(number) if number.isdigit() else chinese_number(number)


def asked_while_acting(ledger, record, enter, ask, step, steps):
    """The ask-while-acting read-back: the task typed at `enter`, the question at `ask`; its answer is the bar's first
    reply after `ask` that names a step. Not interrupted: the read-back `step` is the last one and presses came after."""
    after = presses_between(ledger, ask)
    acting = presses_between(ledger, enter)
    answer = next((r for r in status_after(record, ask) if r.get('reply') and step_named(r['text']) is not None), None)
    return {'presses_after_ask': len(after), 'ask_to_last_press_ms': ms(ask, after[-1]['t']) if after else None,
            'ask_to_answer_ms': ms(ask, answer and answer['t']),
            'answer_after_acting': None if answer is None else not acting or answer['t'] > acting[-1]['t'],
            'not_interrupted': step == steps and len(after) > 0}


def step_of(tree):
    """The step `Step N of M` the fixture's accessibility tree shows, (N, M); None when no text holds one."""
    for window in tree.get('windows', []):
        for control in window.get('controls', []):
            match = re.search(r'Step (\d+) of (\d+)', control.get('value') or control.get('title') or '')
            if match:
                return int(match.group(1)), int(match.group(2))
    return None


def content_buttons(tree, title):
    """The titles of the buttons in the window titled `title` (macOS accessibility's AXButton, the Windows fixture's
    Button), the title bar's own buttons left out."""
    for window in tree.get('windows', []):
        if window.get('title') == title:
            return [c.get('title', '') for c in window.get('controls', [])
                    if c['role'] in ('AXButton', 'Button') and c.get('subrole') not in ('AXCloseButton', 'AXMinimizeButton',
                                                                            'AXZoomButton', 'AXFullScreenButton')]
    return []


NUMERALS = {'一': 1, '二': 2, '两': 2, '三': 3, '四': 4, '五': 5, '六': 6, '七': 7, '八': 8, '九': 9}


def chinese_number(run):
    """The value of a run of Chinese numerals: 十三 = 13, 二十 = 20, 三 = 3."""
    if '十' not in run:
        return int(''.join(str(NUMERALS[c]) for c in run))
    tens, _, units = run.partition('十')
    return (chinese_number(tens) if tens else 1) * 10 + (chinese_number(units) if units else 0)


def counts_in(text):
    """The counts a reply names: the numbers, Arabic or a run of Chinese numerals, before a measure word; the fixture's
    step text left out."""
    text = re.sub(r'Step \d+ of \d+', '', text)
    found = [int(n) for n in re.findall(r'(\d+)\s*(?:个|颗|枚)', text)]
    found += [chinese_number(run) for run in re.findall(r'([一二两三四五六七八九十]+)\s*(?:个|颗|枚)', text)]
    return found


def answer_matches(text, expected):
    """Whether a reply about how many buttons there are names `expected` and no other count."""
    named = set(counts_in(text or ''))
    return expected in named and named <= {expected}


def usage_delta(before, after):
    """The provider counters /live/state's `usage` gained between two reads; a session change in between restarts the
    counters, so then `after` alone is the delta. A session that ended in between drops its id but keeps its totals, so
    a missing id after counts as the same session."""
    if not after:
        return {}
    numbers = {k: v for k, v in after.items() if isinstance(v, (int, float))}
    if not before or after.get('_session') not in (None, before.get('_session')):
        return numbers
    return {k: v - before.get(k, 0) for k, v in numbers.items()}


def median(values):
    values = sorted(v for v in values if isinstance(v, (int, float)) and not isinstance(v, bool))
    if not values:
        return None
    middle = len(values) // 2
    return values[middle] if len(values) % 2 else round((values[middle - 1] + values[middle]) / 2, 1)


def rate(values):
    """'k/n' of the booleans among values; None when there are none."""
    flags = [v for v in values if isinstance(v, bool)]
    return f'{sum(flags)}/{len(flags)}' if flags else None


def summarize(repeats):
    """{metric: median, k/n or 'name count, …'} over the repeats that ran, for every numeric, boolean or named metric any
    of them has."""
    ran = [r for r in repeats if r.get('status') != 'not run']
    keys = []
    for r in ran:
        for key, value in r.get('metrics', {}).items():
            if key not in keys and isinstance(value, (int, float, str)):
                keys.append(key)
    out = {}
    for key in keys:
        values = [r['metrics'].get(key) for r in ran]
        if any(isinstance(v, str) for v in values):
            names = [v for v in values if isinstance(v, str)]
            out[key] = ', '.join(f'{name} {names.count(name)}' for name in dict.fromkeys(names))
        else:
            out[key] = rate(values) if any(isinstance(v, bool) for v in values) else median(values)
    return out


def voiced(speech):
    """Whether agentd may voice a reply typed in the bar, by /diag/state's mouth_voice block (agentd_server.py's live
    `voice`: a speech relay, the character's voice, not muted); None when the block was not read."""
    if not speech:
        return None
    return speech.get('voice') is not None and speech.get('character_voice') is True and speech.get('muted') is False


def speech_line(report):
    """The report's line on whether this run had voice output and how many requests got a playback receipt."""
    played = [r['metrics']['submit_to_playback'] for scenario in report['scenarios'].values()
              for r in scenario.get('repeats', []) if 'submit_to_playback' in r.get('metrics', {})]
    heard = (f'{sum(v is not None for v in played)}/{len(played)} 次请求有播放回执'
             '（journal 结束步的 submit_to_playback 或其后的 playback 步）')
    speech = report.get('speech')
    on = voiced(speech)
    if on is None:
        return f'语音输出：不明（没读到 agentd /diag/state 的 mouth_voice）；{heard}'
    return (f'语音输出：{"开" if on else "关"}（agentd /diag/state 的 mouth_voice：voice={speech.get("voice")}，'
            f'character_voice={speech.get("character_voice")}，muted={speech.get("muted")}）；{heard}')


def table(rows, header):
    lines = ['| ' + ' | '.join(header) + ' |', '|' + '---|' * len(header)]
    for row in rows:
        lines.append('| ' + ' | '.join('—' if v is None else str(v).replace('|', '│').replace('\n', ' ') for v in row) + ' |')
    return '\n'.join(lines)


def render(report, names):
    """report.md: what was real and bypassed, then per scenario one table of its repeats and the medians, then the
    problems the logs showed. `names` maps a metric key to its Chinese label."""
    out = [f'# 实时协作端到端实测（{report["started"]}）', '']
    if report.get('aborted'):
        out += [f'**中止：{report["aborted"]}**', '']
    out += ['## 真实与绕过', '']
    out += [f'- 真实：{item}' for item in report['real']]
    out += [f'- 绕过：{item}' for item in report['bypassed']]
    out += [f'- {speech_line(report)}']
    totals = report['totals']
    router = (f'（其中路由 {totals["router_requests"]} 次，输入 token {totals.get("router_input_tokens", 0)}，'
              f'输出 token {totals.get("router_output_tokens", 0)}）' if 'router_requests' in totals else '')
    out += ['', f'代码：{report["commit"]}；模型：{report.get("model") or "—"}；范围：{report.get("scope") or "—"}；'
            f'模型请求合计 {totals.get("requests", 0) + totals.get("router_requests", 0)}{router}，'
            f'输入 token {report["totals"].get("input_tokens", 0)}'
            f'（图像 {report["totals"].get("image_tokens", 0)}，缓存 {report["totals"].get("cached_tokens", 0)}），'
            f'输出 token {report["totals"].get("output_tokens", 0)}。', '']
    for name, scenario in report['scenarios'].items():
        out += [f'## {name}', '']
        if scenario.get('not_run'):
            out += [f'未运行：{scenario["not_run"]}', '']
            continue
        keys = []
        for r in scenario['repeats']:
            for key in r.get('metrics', {}):
                if key not in keys:
                    keys.append(key)
        rows = []
        for i, r in enumerate(scenario['repeats'], 1):
            rows.append([f'第 {i} 次', r.get('status')] + [_cell(r.get('metrics', {}).get(k)) for k in keys])
        rows.append(['中位数', ''] + [_cell(scenario['median'].get(k)) for k in keys])
        out += [table(rows, ['次', '结果'] + [names.get(k, k) for k in keys]), '']
        notes = [f'- 第 {i} 次：{n}' for i, r in enumerate(scenario['repeats'], 1) for n in r.get('notes', [])]
        if notes:
            out += notes + ['']
    out += ['## 日志里的警告和错误', '']
    if report['problems']:
        out += [f'- `{p}`' for p in report['problems']]
    else:
        out += ['无。']
    return '\n'.join(out) + '\n'


def _cell(value):
    if isinstance(value, bool):
        return '是' if value else '否'
    if isinstance(value, (list, dict)):
        return json.dumps(value, ensure_ascii=False)
    return value
