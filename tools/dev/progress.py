#!/usr/bin/env python3
"""The step list of a long run and the page made from it.

Usage: progress.py STEPS set ID STATUS [--note TEXT]
       progress.py STEPS page
       progress.py STEPS watch [--every MINUTES] [--hours HOURS]
STEPS is a JSON file: {"title", "goals": [{"goal", "start", "now", "done_when"}], "steps": [{"id", "title", "branch", "status"}]}.
STATUS is one of STATUSES; set also writes the times. A step whose branch land.py landed is done without a set.
page writes progress.html beside STEPS and prints it as text. watch does that again every --every minutes (default 30) until no
step is left to do or --hours (default 12) are over.
"""
import argparse
import contextlib
import datetime
import html
import json
from pathlib import Path
import statistics
import subprocess
import sys
import time

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'platform'))
import fifo_lock  # noqa: E402

# held: built, and not on main yet: it is read, lands, or waits for the main session or the user.
STATUSES = {'todo': '没开始', 'doing': '在做', 'held': '等审读或合入', 'blocked': '受阻', 'done': '做完'}
OPEN = ('todo', 'doing', 'held')


def stamp(moment=None):
    return (moment or datetime.datetime.now(datetime.timezone.utc)).strftime('%Y-%m-%dT%H:%M:%SZ')


def minutes(since, until=None):
    parse = lambda text: datetime.datetime.fromisoformat(text.replace('Z', '+00:00'))
    return ((parse(until) if until else datetime.datetime.now(datetime.timezone.utc)) - parse(since)).total_seconds() / 60


def spell(value):
    return f'{value:.0f} 分钟' if value < 90 else f'{value / 60:.1f} 小时'


@contextlib.contextmanager
def held(path):
    """The steps, which workers set at the same time, saved at the end."""
    with open(path.with_suffix('.lock'), 'ab') as lock:
        fifo_lock.take(lock)
        doc = json.loads(path.read_text(encoding='utf-8'))
        yield doc
        path.with_suffix('.tmp').write_text(json.dumps(doc, ensure_ascii=False, indent=1) + '\n', encoding='utf-8')
        path.with_suffix('.tmp').replace(path)


def change(step, status, at):
    step['status'] = status
    if status == 'doing':
        # A step begun again waits for a new landing.
        if step.pop('ended', None):
            step.pop('commit', None)
            step['started'] = at
        step.setdefault('started', at)
    if status == 'done':
        step['ended'] = at


def take_landed(doc, repo):
    path = repo / '.local/gate-daemon/landed.jsonl'
    rows = [json.loads(line) for line in path.read_text(encoding='utf-8').split('\n')[:-1] if line] if path.is_file() else []
    # land.py writes a branch with - for /.
    landed = {row['branch']: row for row in rows if row.get('branch')}
    for step in doc['steps']:
        row = landed.get(step.get('branch', '').replace('/', '-'))
        if row and step['status'] != 'done' and step.get('started') and row['at'] >= step['started']:
            change(step, 'done', row['at'])
            step['commit'] = row['tip'][:10]


def waits(doc, repo):
    """[(minutes, what)] of everything that waits, the oldest first."""
    found = [(minutes(step.get('changed') or step['started']), f'{step["title"]}：等审读或合入') for step in doc['steps']
             if step['status'] == 'held' and (step.get('changed') or step.get('started'))]
    for name in ('land', 'gate', 'gpu', 'private-build', 'runner-win'):
        found += [(minutes(ticket['since']), f'{ticket["label"]}：排 {name} 锁') for ticket in fifo_lock.queue(name, repo / '.local/cache')
                  if not ticket['holding']]
    return sorted(found, reverse=True)


def summary(doc, repo):
    """[(heading, lines)] of the page."""
    steps = {status: [step for step in doc['steps'] if step['status'] == status] for status in STATUSES}
    took = [minutes(step['started'], step['ended']) for step in steps['done'] if step.get('started') and step.get('ended')]
    left = len(steps['todo']) + len(steps['doing']) + len(steps['held'])
    counts = [f'做完 {len(steps["done"])} / {len(doc["steps"])} 步，在做 {len(steps["doing"])}，没开始 {len(steps["todo"])}，'
              f'等审读或合入 {len(steps["held"])}，受阻 {len(steps["blocked"])}']
    if took and left:
        one, lines = statistics.median(took), max(1, len(steps['doing']))
        counts.append(f'一步的中位时间 {spell(one)}；按现在 {lines} 步同时做，剩下 {left} 步约要 {spell(one * left / lines)}')
    note = lambda step: f'：{step["note"]}' if step.get('note') else ''
    age = lambda step: f'（{spell(minutes(step["started"]))}）' if step.get('started') else ''
    last = sorted(steps['done'], key=lambda step: step.get('ended', ''), reverse=True)
    return [('进度', counts),
            ('主目标', [f'{goal["goal"]}：开工 {goal.get("start", "没量")}，现在 {goal.get("now", "没量")}，做到 {goal.get("done_when", "没写")}'
                        for goal in doc.get('goals', [])]),
            ('等得最久的', [f'{what}，{spell(age)}' for age, what in waits(doc, repo)[:3]]),
            ('在做', [f'{step["title"]}{age(step)}{note(step)}' for step in steps['doing']]),
            ('等审读或合入', [f'{step["title"]}{note(step)}' for step in steps['held']]),
            ('受阻', [f'{step["title"]}{note(step)}' for step in steps['blocked']]),
            ('没开始', [step['title'] for step in steps['todo']]),
            ('最近做完', [f'{step["title"]}{" " + step["commit"] if step.get("commit") else ""}' for step in last[:15]])]


PAGE = '''<!DOCTYPE html>
<html lang="zh-Hans"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="refresh" content="60"><title>{title}</title><style>
:root {{ color-scheme: light dark; }}
body {{ font: 16px/1.6 system-ui, sans-serif; max-width: 46rem; margin: 2rem auto; padding: 0 1rem; }}
h1 {{ font-size: 1.4rem; }} h2 {{ font-size: 1.05rem; margin: 1.6rem 0 .3rem; }} ul {{ margin: 0; padding-left: 1.2rem; }}
li {{ overflow-wrap: anywhere; }} time {{ opacity: .7; }}
</style></head><body><h1>{title}</h1><time>{at} 更新</time>{body}</body></html>
'''


def page(path, repo):
    """Writes the page; returns whether a step is left to do."""
    with held(path) as doc:
        take_landed(doc, repo)
    parts = [(heading, lines) for heading, lines in summary(doc, repo) if lines]
    at = time.strftime('%m-%d %H:%M')
    body = ''.join(f'<h2>{heading}</h2><ul>' + ''.join(f'<li>{html.escape(line)}</li>' for line in lines) + '</ul>'
                   for heading, lines in parts)
    out = path.with_name('progress.html')
    out.with_suffix('.tmp').write_text(PAGE.format(title=html.escape(doc['title']), at=at, body=body), encoding='utf-8')
    out.with_suffix('.tmp').replace(out)
    print(f'{doc["title"]} {at}  {out}')
    for heading, lines in parts:
        print(f'{heading}:', *(f'  {line}' for line in lines), sep='\n')
    sys.stdout.flush()
    return any(step['status'] in OPEN for step in doc['steps'])


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.split('\n')[0])
    parser.add_argument('steps', type=Path)
    sub = parser.add_subparsers(dest='command', required=True)
    setter = sub.add_parser('set')
    setter.add_argument('id')
    setter.add_argument('status', choices=STATUSES)
    setter.add_argument('--note')
    sub.add_parser('page')
    watch = sub.add_parser('watch')
    watch.add_argument('--every', type=float, default=30)
    watch.add_argument('--hours', type=float, default=12)
    args = parser.parse_args(argv)
    if args.command == 'set':
        with held(args.steps) as doc:
            step = next((step for step in doc['steps'] if step['id'] == args.id), None)
            if step is None:
                parser.error(f'{args.steps} has no step {args.id}')
            change(step, args.status, stamp())
            step['changed'] = stamp()
            if args.note is not None:
                step['note'] = args.note
        return 0
    common = subprocess.run(['git', '-C', str(Path(__file__).resolve().parent), 'rev-parse', '--path-format=absolute', '--git-common-dir'],
                            check=True, capture_output=True, text=True, encoding='utf-8').stdout.strip()
    repo = Path(common).parent
    end = time.monotonic() + (args.hours * 3600 if args.command == 'watch' else 0)
    while page(args.steps, repo) and time.monotonic() < end:
        time.sleep(min(args.every * 60, max(0, end - time.monotonic())))
    return 0


if __name__ == '__main__':
    if sys.platform == 'win32':
        sys.stdout.reconfigure(encoding='utf-8')
    sys.exit(main())
