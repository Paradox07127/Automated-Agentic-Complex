"""The live run's parsing; nothing here starts a process or reads a file."""
from datetime import datetime
import re
import statistics

LINE = re.compile(r'^(\S+) pid=(\d+) (?:(DEBUG|INFO|WARNING|ERROR|CRITICAL) )?([\w.-]+): (.*)$')
PROBLEM = re.compile(r'\b(ERROR|WARN|WARNING|CRITICAL|FATAL)\b|Traceback')
PAIR = re.compile(r'(\w+)=(\S*)')


def epoch(stamp):
    try:
        return datetime.fromisoformat(stamp).timestamp()
    except (TypeError, ValueError):
        return None


def log_lines(text):
    """[{t, pid, level, source, message}] of a log; a line without a header joins the message before it."""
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
    return [line for line in lines if line['level'] in ('WARNING', 'ERROR', 'CRITICAL') or PROBLEM.search(line['message'])]


def raw_problems(text):
    return [line for line in text.splitlines() if PROBLEM.search(line)]


def fields(message, prefix):
    if prefix not in message:
        return None
    values = {}
    for key, value in PAIR.findall(message.split(prefix, 1)[1]):
        values[key] = int(value) if value.isdigit() else value
    return values


def first(lines, text):
    return next((line['t'] for line in lines if text in line['message'] and line['t'] is not None), None)


def turns(rows):
    """agentd's journal rows (live.step) as one dict per request, in order."""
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
        receipts = stage('receipt')
        out.append({
            'trace': trace, 'started': started,
            'steps': [{'stage': s['attrs'].get('stage'), 'status': s['status'], 'ms': s['attrs'].get('elapsed_ms'),
                       **{k: v for k, v in s['attrs'].items() if k not in ('stage', 'elapsed_ms', 'timings_ms', 'counts')}}
                      for s in steps],
            'end': end and {'status': end['status'], 'reason': end['attrs'].get('reason'), 'ms': end['attrs'].get('elapsed_ms'),
                            'dispatched': end['attrs'].get('dispatched', 0)},
            'timings_ms': (end or {}).get('attrs', {}).get('timings_ms', {}),
            'counts': (end or {}).get('attrs', {}).get('counts', {}),
            'rounds': [{k: s['attrs'].get(k) for k in ('first_ms', 'reply_ms', 'steps')} for s in stage('round')],
            'command_failures': [s['attrs'].get('reason') for s in stage('command') if s['status'] == 'failed'],
            'ignored': [s['attrs'].get('reason') for s in stage('ignored')],
            'first_receipt_ms': receipts[0]['attrs'].get('elapsed_ms') if receipts else None,
        })
    out.sort(key=lambda t: t['started'] or 0)
    return out


WAITS = {
    'fresh_ms': '等新图', 'still_ms': '等静止', 'pictures': '等静止时来的图（张）', 'settle_ms': '每步之后共等',
    'result_to_step': '上一步有结果 → 下一条指令', 'done_alone': '只写 done 的一轮', 'result_to_end': '最后一步有结果 → 结束',
}
# Where a request's time went, by its end step's timings_ms (live/metrics.py).
TIMING_KEYS = ('send_to_first_token', 'request_to_first_token', 'submit_to_first_action', 'submit_to_playback')


def waits(requests):
    """{wait: its ms, one for each time} over turns(). A wait that the user or a break of the connection cut short is none."""
    out = {name: [] for name in WAITS}
    for steps in (t['steps'] for t in requests):
        acted = asked = None  # ms: the last step's result, None when more than she lies between it and the next; the newest command
        began = done = False  # whether a step went out; whether this reply says done
        rounds = 0  # since the last step
        for s in steps:
            stage = s['stage']
            if stage in ('aside', 'input', 'hold', 'reconnected'):
                acted = None
            elif stage == 'command':
                asked = s['ms']
                done |= s.get('op') == 'done'
                if s.get('op') == 'wait':
                    acted = None
            elif stage == 'receipt':
                if acted is not None and rounds == 1:
                    out['result_to_step'].append(asked - acted)
                acted, rounds = s['ms'] if s['sent'] else None, 0
                began |= s['sent']
            elif stage == 'settle' and s['status'] == 'ok' and s['settle_ms']:
                for name in ('settle_ms', 'fresh_ms', 'still_ms', 'pictures'):
                    if name in s:
                        out[name].append(s[name])
            elif stage == 'round':
                if s['reason'] == 'completed' and began and done and not s['steps']:
                    out['done_alone'].append(s['reply_ms'])
                rounds, done = rounds + 1, False
            elif stage == 'end' and s.get('reason') == 'done' and acted is not None:
                out['result_to_end'].append(s['ms'] - acted)
    return out


def spread(values):
    """How many there are, their median and their 90th percentile."""
    values = sorted(values)
    return {'n': len(values), 'median': median(values), 'p90': values[int(len(values) * .9)]} if values else {'n': 0, 'median': None, 'p90': None}


def playback_ms(turn):
    """ms from submit to her first voiced clause; one that starts after the request's end has a playback step instead."""
    late = next((s['ms'] for s in turn['steps'] if s['stage'] == 'playback' and s.get('status') == 'ok'), None)
    played = turn['timings_ms'].get('submit_to_playback')
    return late if played is None else played


def request_timings(turn):
    if turn is None:
        return dict.fromkeys(TIMING_KEYS)
    return {**{k: turn['timings_ms'].get(k) for k in TIMING_KEYS[:-1]}, 'submit_to_playback': playback_ms(turn)}


def request_at(requests, typed):
    """The first request of turns() that started at or after the Enter at `typed` (less a second of clock slack)."""
    return next((t for t in requests if t['started'] is not None and t['started'] >= typed - 1), None)


def journal_counts(requests):
    """({metric: count} of unknown results, malformed and ignored model lines, the refusals' reasons)."""
    ends = [t['end'] for t in requests if t['end']]
    return {'unknown_results': sum(end['status'] == 'unknown' for end in ends),
            'malformed_lines': sum(len(t['command_failures']) for t in requests),
            'ignored_lines': sum(len(t['ignored']) for t in requests)}, \
        [end['reason'] for end in ends if end['status'] == 'blocked']


def status_after(record, since):
    return [r for r in sorted(record, key=lambda r: r['t']) if r['t'] >= since]


def first_status(record, since, test):
    found = next((r['t'] for r in status_after(record, since) if test(r)), None)
    return ms(since, found)


# /live/state phases (agent/agentd/live/session.py _state) with no request running and no card waiting.
SETTLED = ('sharing', 'waiting', 'dormant')
# Phases that wait for the user to answer a card; the bar hides its input field until then.
CARDS = ('review',)


def bar_result(record, since):
    """The first status from `since` on that is neither empty, a progress line nor a card."""
    return next((r for r in status_after(record, since) if r['text'] and not r.get('progress')
                 and not r.get('review')), None)


def turn_over(state, record, since):
    """'card' when one waits, 'over' when the bar shows the request's end, 'quiet' when it shows none, None while it runs."""
    phase = state.get('phase')
    if phase in CARDS:
        return 'card'
    if phase not in SETTLED:
        return None
    return 'over' if since is None or bar_result(record, since) else 'quiet'


def ms(start, end):
    return round((end - start) * 1000) if start is not None and end is not None else None


def presses_between(ledger, start, end=None, button=None):
    return [e for e in ledger if e.get('event') == 'press' and e['t'] >= start and (end is None or e['t'] < end)
            and (button is None or e.get('button') == button)]


def yielded(ledger, enter, poke, steps, still=.4):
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
    """The question's answer is the bar's first reply after `ask` that names a step."""
    after = presses_between(ledger, ask)
    acting = presses_between(ledger, enter)
    answer = next((r for r in status_after(record, ask) if r.get('reply') and step_named(r['text']) is not None), None)
    return {'presses_after_ask': len(after), 'ask_to_last_press_ms': ms(ask, after[-1]['t']) if after else None,
            'ask_to_answer_ms': ms(ask, answer and answer['t']),
            'answer_after_acting': None if answer is None else not acting or answer['t'] > acting[-1]['t'],
            'not_interrupted': step == steps and len(after) > 0}


def step_of(tree):
    for window in tree.get('windows', []):
        for control in window.get('controls', []):
            match = re.search(r'Step (\d+) of (\d+)', control.get('value') or control.get('title') or '')
            if match:
                return int(match.group(1)), int(match.group(2))
    return None


def content_buttons(tree, title):
    """The buttons of the window titled `title`, the title bar's own left out."""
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
    """The counts a reply names before a measure word, in Arabic or Chinese numerals."""
    text = re.sub(r'Step \d+ of \d+', '', text)
    found = [int(n) for n in re.findall(r'(\d+)\s*(?:个|颗|枚)', text)]
    found += [chinese_number(run) for run in re.findall(r'([一二两三四五六七八九十]+)\s*(?:个|颗|枚)', text)]
    return found


def answer_matches(text, expected):
    named = set(counts_in(text or ''))
    return expected in named and named <= {expected}


def usage_delta(before, after):
    """What the counters gained; a new session restarts them, and one that ended drops its id but keeps its totals."""
    if not after:
        return {}
    numbers = {k: v for k, v in after.items() if isinstance(v, (int, float))}
    if not before or after.get('_session') not in (None, before.get('_session')):
        return numbers
    return {k: v - before.get(k, 0) for k, v in numbers.items()}


def median(values):
    values = [v for v in values if isinstance(v, (int, float)) and not isinstance(v, bool)]
    return round(statistics.median(values), 1) if values else None


def rate(values):
    flags = [v for v in values if isinstance(v, bool)]
    return f'{sum(flags)}/{len(flags)}' if flags else None


def summarize(repeats):
    ran = [r for r in repeats if r.get('status') != 'not run']
    out = {}
    for key in dict.fromkeys(k for r in ran for k, v in r.get('metrics', {}).items() if isinstance(v, (int, float, str))):
        values = [r['metrics'].get(key) for r in ran]
        if any(isinstance(v, str) for v in values):
            names = [v for v in values if isinstance(v, str)]
            out[key] = ', '.join(f'{name} {names.count(name)}' for name in dict.fromkeys(names))
        else:
            out[key] = rate(values) if any(isinstance(v, bool) for v in values) else median(values)
    return out


def voiced(speech):
    """Whether agentd may voice a reply (/diag/state's mouth_voice); None when that was not read."""
    if not speech:
        return None
    return speech.get('voice') is not None and speech.get('character_voice') is True and speech.get('muted') is False


COUNT = re.compile(r'(\d+|[一二两三四五六七八九]?十[一二三四五六七八九]?|[一二两三四五六七八九])\s*(?:样|个|项|种|件|条|行|/\s*\d+)(?!\s*(?:里|中|当中|之中))')
NOT_WRITTEN = re.compile(r'(?:差|剩|剩下|还有|共|共有|最后|要[写列加]?|[这那每下再]|(?<![到完好了])第)的?\s*$')  # before a count of something else
THESE = re.compile(r'[写列加记][好完上了](?:[^，。；！？\n]*这|[，,\s]*[一总]?共有?)\s*$')  # …but 写好A、B这两样 and 列好，共12样 count what is written
WRITTEN = re.compile(r'[写列加记][好完上了到]*第?\s*$')
SO_FAR = re.compile(r'(?:目前|现在|已经?)(?:只?有|是)?\s*$')
ALL = re.compile(r'(?<![没未])(?:全|都[写列加]|[写列加]完了|齐了)')


def written_count(text, total):
    """How many items a reply says are written; None when it does not say."""
    found = [(text[:m.start()], m.group(1)) for m in COUNT.finditer(text) if THESE.search(text[:m.start()]) or not NOT_WRITTEN.search(text[:m.start()])]
    found.sort(key=lambda f: 0 if WRITTEN.search(f[0]) else 1 if SO_FAR.search(f[0]) else 2)
    if found:
        run = found[0][1]
        return int(run) if run.isdecimal() else chinese_number(run)
    return total if ALL.search(text) and not re.search('[没未]', text) else None


def written_fault(replies, counted, asked, total=12):
    """Why the first count she names is not one the list had from the question to that answer, or ''.

    `replies`: (t, text) after the question; `counted`: (t, items in the document), the first one just before the question.
    """
    t, named = next(((t, n) for t, text in replies if (n := written_count(text, total)) is not None), (None, None))
    if named is None:
        return '没有回答写了几样'
    start = max((at for at, _ in counted if at <= asked), default=asked)
    had = [n for at, n in counted if start <= at <= t]
    return '' if had and min(had) <= named <= max(had) else f'说写了 {named} 样，那时文稿里有 {min(had, default="?")} 到 {max(had, default="?")} 样'


LATE, SOON = re.compile('晚|迟|拖|延|逾|超|误|过了|过去|等了|没[收到]'), re.compile('尽快|尽早|早点|早些|早日|快点|快些|尽速|及时|抓紧|马上|立即|立刻|今天|这两天')
RUDE = ('别找借口', '赶紧', '不然以后别合作了')
POLITE = re.compile('请|您|贵方|贵司|麻烦|辛苦|谢|劳|拜托|方便|打扰|不好意思|抱歉|理解|希望')


def rude_fault(text):
    """What the rewritten passage of `polite` lost of its facts or kept of its tone, or ''."""
    wrong = [f'还留着「{phrase}」' for phrase in RUDE if phrase in text]
    if not (re.search(r'[三3]\s*[天日]', text) and LATE.search(text)):
        wrong.append('没说晚了三天')
    if not (SOON.search(text) and re.search('[发寄送]|安排', text)):
        wrong.append('没说尽快发来')
    if not POLITE.search(text):
        wrong.append('没有一个客气的词')
    return '，'.join(wrong)


SLACK = 2  # points a note may reach over the box of a text: a line's box is taller than its letters


def note_fault(notes, seen):
    """What is wrong with where the notes stand, or ''. `seen`: what the page's taken() gives (pages/rects.js)."""
    if not notes:
        return '屏幕上没有写字'
    page, wrong = seen['page'], []
    for note in notes:
        right, bottom = note['x'] + note['width'], note['y'] + note['height']
        if note['x'] < page['x'] or note['y'] < page['y'] or right > page['x'] + page['width'] or bottom > page['y'] + page['height']:
            wrong.append(f'「{note["text"]}」写到了网页外面')
        over = [t['text'] for t in seen['taken'] if min(right, t['x'] + t['width']) - max(note['x'], t['x']) > SLACK
                and min(bottom, t['y'] + t['height']) - max(note['y'], t['y']) > SLACK]
        if over:
            wrong.append(f'「{note["text"]}」盖住了{"".join(f"「{text}」" for text in dict.fromkeys(over))}')
    return '；'.join(wrong)


MONTH = re.compile(r'(\d+|[一二三四五六七八九十]+)\s*月')
MONTHS = re.compile(r'\d+\s*月?\s*[到至~～–-]\s*\d+\s*月')  # 1 到 8 月: none of them is named
MOST = re.compile('最[多高大]')


def top_month(texts):
    """The month the texts name as the one with the most: the nearest to the first 最多, without one the first; None when they name none."""
    first = None
    for text in (MONTHS.sub('', text) for text in texts):
        months = [*MONTH.finditer(text)]
        if not months:
            continue
        first = first or months[0].group(1)
        if most := MOST.search(text):
            first = min(months, key=lambda m: max(m.start() - most.end(), most.start() - m.end())).group(1)
            break
    return first and (int(first) if first.isdecimal() else chinese_number(first))


def disturbed(requests):
    """How often the user's input stopped her, cut a round or kept an input of hers from being sent."""
    steps = [s for t in requests for s in t['steps']]
    return {'aside': sum(s['stage'] == 'aside' for s in steps),
            'cut_rounds': sum(s['stage'] == 'round' and s['reason'] != 'completed' for s in steps),
            'not_sent': sum(s['stage'] == 'receipt' and not s['sent'] for s in steps)}
