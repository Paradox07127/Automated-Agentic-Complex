import collections
import datetime
import math
import re
import threading
import time

from brain.language import mismatch
from character.reminder_offer import offer as reminder_offer
from character.repeat_finder import find as find_repeat
from character.thoughts import HOLD, Trigger, _thread, session_names
from observation.user_now import ABSENT
from sessions.check_result import parse
from sessions.events import computer_use_app
from sessions.registry import APPS, HISTORY, own_app_wait, remember
from brain.language import localized

EVERY = 5.0
LONGEST = 86400.0  # seconds a turn without an end is kept once its session is gone
REPEAT_FROM = (17, 30)  # local hour and minute from which a repeat is told
REPEAT_RECHECK = 300  # seconds between evidence counts once a day is short of the three days a repeat needs
PROMPT_LAG = 30.0  # seconds a prompt may be in the log of a session before its hook is heard
PROMPTED = 60.0  # seconds after a prompt in which a session's start is no trigger: it would echo the prompt
RUNNING = ('running_tool', 'thinking', 'compacting', 'subagent')
STARTED_FROM = (None, 'idle', 'done', 'stale', 'error')
TURNED = {'started': ('A session started working.', RUNNING), 'error': ('A session stopped on an error.', ('error',)),
          'needs_input': ('A session stopped to wait for a reply or an approval.', ('awaiting_approval', 'awaiting_input'))}
"""Kind -> what the model hears, and the states in which it is still so."""
ENDS = {'error': 'error', 'awaiting_approval': 'needs_input', 'awaiting_input': 'needs_input'}
ERRORS = {'zh-Hans': {'rate_limit': '请求被限流', 'rate_limit_error': '请求被限流',
                      'authentication_failed': '认证失败', 'authentication_error': '认证失败',
                      'api_error': '接口出错', 'api': '接口出错', 'server_error': '服务出错',
                      'billing_error': '额度不足', 'overloaded_error': '服务繁忙',
                      'network_error': '网络出错', 'timeout': '请求超时'},
          'en': {'rate_limit': 'requests were rate limited', 'rate_limit_error': 'requests were rate limited',
                 'authentication_failed': 'authentication failed', 'authentication_error': 'authentication failed',
                 'api_error': 'the API returned an error', 'api': 'the API returned an error',
                 'server_error': 'the service returned an error', 'billing_error': 'the quota ran out',
                 'overloaded_error': 'the service is busy', 'network_error': 'the network failed',
                 'timeout': 'the request timed out'},
          'ja': {'rate_limit': 'リクエストが制限された', 'rate_limit_error': 'リクエストが制限された',
                 'authentication_failed': '認証に失敗した', 'authentication_error': '認証に失敗した',
                 'api_error': 'API でエラーが出た', 'api': 'API でエラーが出た', 'server_error': 'サービスでエラーが出た',
                 'billing_error': '利用枠が足りない', 'overloaded_error': 'サービスが混んでいる',
                 'network_error': 'ネットワークでエラーが出た', 'timeout': 'リクエストがタイムアウトした'}}
LINES = {'zh-Hans': {'check': '{agent} 在 {project} 的 {label} 测试没通过', 'check_offer': '打开会话查看',
                     'check_reply': '打开会话查看 {project} 的 {label} 没通过的原因',
                     'error_default': '会话执行出错',
                     'error': '{agent} 在 {project} 中止：{detail}', 'error_offer': '查看错误详情',
                     'error_reply': '检查 {project} 中止会话的错误原因', 'done': '{agent} 在 {project} 已完成：{sentence}',
                     'files': '改了 {n} 个文件', 'passed': '测试通过', 'failed': '测试没通过', 'left': '还剩 {n} 项',
                     'join': '，', 'period': '。', 'space': '',
                     'task': '任务', 'approval': '{agent} 等待批准 {target}（已等待 {minutes} 分钟）',
                     'quiet': '{agent} 的 {target} 已无活动 {minutes} 分钟', 'quiet_offer': '检查会话状态',
                     'quiet_reply': '检查 {project} 会话是否已阻塞'},
         'en': {'check': "{agent}'s tests ({label}) did not pass in {project}", 'check_offer': 'Open a session to look?',
                'check_reply': "Open a session to look at why {project}'s {label} did not pass",
                'error_default': 'the session hit an error',
                'error': '{agent} stopped in {project}: {detail}', 'error_offer': 'Want me to look at the error?',
                'error_reply': 'Look at why that session in {project} stopped',
                'done': '{agent} finished in {project}: {sentence}', 'task': 'the task',
                'files': '{n} file{s} changed', 'passed': 'tests passed', 'failed': 'tests did not pass', 'left': '{n} item{s} left',
                'join': ', ', 'period': '.', 'space': ' ',
                'approval': '{agent} has been waiting {minutes} min for you to approve {target}',
                'quiet': "{agent}'s {target} has been quiet for {minutes} min",
                'quiet_offer': 'Want me to check whether it is stuck?',
                'quiet_reply': 'Check whether that session in {project} is stuck'},
         'ja': {'check': '{agent} の「{project}」でテスト（{label}）が通らなかった', 'check_offer': 'セッションを開いて見てみる？',
                'check_reply': 'セッションを開いて、{project} の {label} がなぜ通らなかったか見て',
                'error_default': 'セッションでエラーが出た',
                'error': '{agent} が {project} で止まった：{detail}', 'error_offer': 'エラーを見てみようか？',
                'error_reply': '{project} のあのセッションがなぜ止まったか見て',
                'done': '{agent} が {project} で終わった：{sentence}', 'task': 'タスク',
                'files': 'ファイルを {n} 件変更', 'passed': 'テストに合格', 'failed': 'テストに失敗', 'left': '残り {n} 件',
                'join': '、', 'period': '。', 'space': '',
                'approval': '{agent} が {target} の承認を {minutes} 分待っている',
                'quiet': '{agent} の {target} が {minutes} 分動いていない', 'quiet_offer': '止まっていないか見てみようか？',
                'quiet_reply': '{project} のあのセッションが止まっていないか見て'}}
REPEAT = {'zh-Hans': '最近 7 天里，你有 {days} 天在{what}', 'en': 'On {days} of the past 7 days, you were {what}',
          'ja': 'この 7 日間のうち {days} 日、「{what}」という作業をしていたね'}
MARKDOWN = re.compile(r'^#+\s*|\*+|`+|__')
HEADING = re.compile(r'^#+\s.*$', re.M)
STRUCTURED = re.compile(r'\{|\[\s*[\[{"\]\d-]')


def _words(text, offer=None, reply=None):
    return {'text': text, 'offer': offer, 'reply': reply}


def _with_facts(done, turn, lines):
    if turn is None:
        return done
    facts = []
    if files := len(turn['files']):
        facts.append(lines['files'].format(n=files, s='s' if files > 1 else ''))
    results = {check['result'] for check in turn['checks']}
    if 'failed' in results:
        facts.append(lines['failed'])
    elif results == {'passed'}:
        facts.append(lines['passed'])
    if left := len(turn['left']):
        facts.append(lines['left'].format(n=left, s='s' if left > 1 else ''))
    if not facts:
        return done
    if not done.endswith(tuple('。！？.!?')):
        done += lines['period']
    return done + lines['space'] + lines['join'].join(facts).capitalize() + lines['period']


def transition(was, state):
    """The kind of trigger a session gives by going from state was (None: new) to state, or None."""
    if state == was:
        return None
    if state == 'thinking':
        return 'started' if was in STARTED_FROM else None
    return ENDS.get(state)


class Signals:
    """What the user's coding sessions and finished days give her to say; most of it in ready-made words."""

    def __init__(self, gate, thoughts, registry, *, sessions=None, presence=lambda: "unknown",
                 allowed=lambda row: True, pending=lambda: [], clock=time.time, worklog=None,
                 semantic, language, egress, read_turn, spawn=_thread,
                 work_allowed=lambda row: True, look=lambda app: None):
        """language() -> the code of the ready-made lines' language."""
        self.gate, self.thoughts, self.registry = gate, thoughts, registry
        self.sessions, self.presence, self.allowed, self.pending, self.clock = sessions, presence, allowed, pending, clock
        self.look, self.read_turn = look, read_turn
        self._lock = threading.RLock()
        self._turns = {}
        self._failing = collections.OrderedDict()  # (display_session, label) -> publication event, until the check passes
        self._tick_at = None
        self.worklog, self.semantic, self.language = worklog, semantic, language
        self.egress = egress
        self.spawn, self.work_allowed = spawn, work_allowed
        self._repeat_day = None
        self._repeat_checked = None  # clock time

    def _own(self, sid):
        return sid.startswith('own:') or self.sessions is not None and self.sessions.own_id(sid) != sid

    def _turn(self, event):
        return self._turns.setdefault(event.key, {'start': event.ts, 'failures': {}, 'work': None, 'ended': False,
                                                 'message': '', 'error': ''})

    def on_hook(self, event, body):
        if event.kind == 'tool_start' and not self._own(event.session_id) and self.gate.moment().look:
            app = computer_use_app(event.tool_name, body.get('tool_input'))
            if app is not None:
                self.look(app)
        if event.agent_id or self._own(event.session_id):
            return
        with self._lock:
            if event.kind == 'prompt_submit':
                self._turns.pop(event.key, None)
            turn = self._turn(event)
            if turn['ended'] and event.kind != 'prompt_submit':
                return
            if event.kind in ('tool_end', 'tool_failure'):
                result = parse(event.tool_name, body.get('tool_input'), body)
                if result is not None:
                    label, failed = result
                    if failed:
                        turn['failures'][label] = True
                    else:
                        turn['failures'].pop(label, None)
                        self._failing.pop((f'{event.source}:{event.session_id}', label), None)
            if event.kind == 'stop':
                message = body.get('last_assistant_message')
                turn['message'] = self.egress.without_keys(message) if isinstance(message, str) else ''
            if event.kind == 'stop_failure':
                error = body.get('error_type') or body.get('error')
                turn['error'] = error if isinstance(error, str) else ''

    def on_transition(self, row, event, was):
        """The registry took event: row is its session now, was its state before."""
        if row is None or not self.allowed(row):
            if event.kind == 'session_end':
                with self._lock:
                    self._turns.pop(event.key, None)
            return
        if event.agent_id or self._own(event.session_id) or not self._ended(row, event):
            self._turned(row, transition(was, row['state']))

    def _ended(self, row, event):
        """Follows the turn; whether event ended it with something to tell."""
        with self._lock:
            if event.kind == 'prompt_submit' and self._turn(event)['ended']:
                self._turns.pop(event.key)
            turn = self._turn(event)
            if turn['ended']:
                return False
            state = row['effective_state']
            if state in ('running_tool', 'thinking'):
                turn['work'] = state
            elif state != 'stale':
                turn['work'] = None
            turn['ended'] = event.kind in ('stop', 'stop_failure', 'interrupt', 'session_end')
            if event.kind not in ('stop', 'stop_failure'):
                return False
            agent, project = APPS.get(row['source'], row['source']), self._session_name(row, event.ts)
            lines = self._lines()
            failures = [label for label in turn['failures']
                        if not (prior := self._failing.get((row['display_session'], label))) or not prior.is_set()]
            if failures:
                label = ', '.join(failures)
                published = threading.Event()
                if self._tell('check_failed', row, turn, lines['check'].format(agent=agent, project=project, label=label), lines['check_offer'],
                              lines['check_reply'].format(project=project, label=label), published=published):
                    for failed in failures:
                        remember(self._failing, (row['display_session'], failed), published, HISTORY)
                return True
            if event.kind == 'stop_failure':
                detail = localized(ERRORS, self.language()).get(turn['error'], lines['error_default'])
                self._tell('session_error', row, turn, lines['error'].format(agent=agent, project=project, detail=detail),
                           lines['error_offer'], lines['error_reply'].format(project=project))
                return True
            if event.ts - turn['start'] < 600 or not turn['message']:
                return False
        message = turn['message'].strip()
        sentence = '' if STRUCTURED.match(message) else \
            re.split(r'(?<=[。！？])|(?<=[.!?])\s+|\n', MARKDOWN.sub('', HEADING.sub('', message)).strip(), maxsplit=1)[0]
        done = lines['done'].format(agent=agent, project=project, sentence=sentence)
        readable = (self.thoughts.loaded() and self.gate.enabled and 'session' not in self.gate.muted
                    and not self.gate.user()['overrides']['hidden'])
        result = self.read_turn(row['display_session'], event.ts) if readable else None
        if result is not None and result['started_at'] < turn['start'] - PROMPT_LAG:
            result = None  # this turn's prompt is not in what the log may tell: these are the facts of an earlier one
        self._tell('turn_done', row, turn, _with_facts(done if sentence else done.rstrip(':： '), result, lines))
        return True

    def _turned(self, row, kind):
        now, session, since = self.clock(), row['display_session'], row['since']
        if kind is None or kind == 'started' and now - (row['started_at'] or 0) < PROMPTED:
            return
        facts, states = TURNED[kind]
        self.thoughts.tell(Trigger(kind, (session, since), facts, session=session, expires=now + HOLD,
                                   still=lambda: self.allowed(row) and self._state(row) in states))

    def tick(self, now):
        with self._lock:
            if self._tick_at is not None and now - self._tick_at < EVERY:
                return
            self._tick_at = now
            rows = self.registry.snapshot(now)['sessions']
            live = {(r['source'], r['session_id']): r for r in rows}
            pending = {r['request_id'] for r in self.pending()}
            # A turn may be silent for longer than the registry keeps its session.
            self._turns = {key: turn for key, turn in self._turns.items()
                           if key in live or not turn['ended'] and now - turn['start'] < LONGEST}
            lines = self._lines()
            for row in rows:
                if self._own(row['session_id']) or not self.allowed(row):
                    self._turns.pop((row['source'], row['session_id']), None)
                    continue
                turn = self._turns.get((row['source'], row['session_id']))
                if turn is None or turn['ended']:
                    continue
                if row['effective_state'] == 'awaiting_approval' and now - row['since'] >= 90 \
                        and (own_app_wait(row) or not pending.intersection(row['pending_approvals'])):
                    self._tell('approval_wait', row, turn, self._approval_text(row, now),
                               still=lambda row=row: self._state(row, since=row['since']) == 'awaiting_approval')
                elif row['effective_state'] == 'stale' and turn['work'] in ('running_tool', 'thinking') \
                        and now - row['observed_at'] >= 900:
                    name = self._session_name(row, now)
                    text = lines['quiet'].format(agent=APPS.get(row['source'], row['source']),
                                                 target=row.get('tool_target') or row.get('last_tool_target') or name,
                                                 minutes=int((now - row['observed_at']) / 60))
                    self._tell('run_quiet', row, turn, text, lines['quiet_offer'],
                               lines['quiet_reply'].format(project=name),
                               subject=('quiet', row['display_session'], turn['start']),
                               still=lambda row=row: self._state(row) == 'stale')
            self._repeat(now)

    def _state(self, row, *, since=None):
        """The state of the session of row now."""
        with self.registry.cv:
            session = self.registry.sessions.get((row['source'], row['session_id']))
            if session and since is not None and session.effective_since != since:
                return None
            return session and session.effective_state

    def _tell(self, kind, row, turn, *words, subject=None, still=None, published=None):
        """Told until the session begins another turn; what ended while the user was away or played cards with her waits."""
        key = row['source'], row['session_id']

        def same():
            with self._lock:
                return self.allowed(row) and self._turns.get(key, turn) is turn and (still is None or still())
        away = self.presence() in ABSENT
        return self.thoughts.tell(Trigger(kind, subject or (row['display_session'], row['since']), words=_words(*words), ready=True,
                                          session=row['display_session'], ended_away=away and still is None, still=same,
                                          expires=math.inf if away or self.gate.at_table() else self.clock() + HOLD, published=published))

    def _session_name(self, row, now):
        names = session_names(self.registry.snapshot(now)['sessions'], self.registry.titles(named=True))
        return self.egress.without_keys(names[row['display_session']])

    def _approval_text(self, row, now):
        return self._lines()['approval'].format(agent=APPS.get(row['source'], row['source']), target=self._target(row),
                                                minutes=max(1, int((now - row['since']) / 60)))

    def _target(self, row):
        return row.get('tool_target') or row.get('last_tool_target') or self._lines()['task']

    def _lines(self):
        return localized(LINES, self.language())

    def _version(self):
        worklog = self.worklog  # None at any moment: the brief's switch takes it away
        return worklog and (worklog.character(), worklog.generation)

    def _summary_allowed(self, summary):
        sid = summary['session_key']
        return not self._own(sid) and self.work_allowed(summary) and self.allowed(
            {'source': summary.get('agent') or 'worklog', 'session_id': sid, 'cwd': summary.get('cwd')})

    def _repeat(self, now):
        moment, worklog, version = datetime.datetime.fromtimestamp(now), self.worklog, self._version()
        if version is None or self._repeat_day == moment.date() or (moment.hour, moment.minute) < REPEAT_FROM \
                or self._repeat_checked is not None and now - self._repeat_checked < REPEAT_RECHECK \
                or self.gate.check('repeat') is not None or self.semantic.away('repeat') is not None:
            return
        if datetime.date.fromtimestamp(self.thoughts.log.last('repeat')) == moment.date():
            self._repeat_day = moment.date()
            return
        summaries = [s for n in range(7)
                     for s in worklog.sessions_on((moment.date() - datetime.timedelta(days=n)).isoformat())
                     if s['state'] == 'completed' and self._summary_allowed(s)]
        if len({s['day'] for s in summaries}) < 3:
            self._repeat_checked = now
            return
        self._repeat_day, self._repeat_checked = moment.date(), None
        self.spawn(lambda: self._find_repeat(summaries, version, moment.date()))

    def _find_repeat(self, summaries, version, day):
        def valid():
            if self.gate.check('repeat') is not None:
                self._repeat_day = None
                return False
            return version == self._version() and all(self._summary_allowed(s) for s in summaries)
        reply = self.semantic.reply()
        for _ in range(2):
            if not valid():
                return
            found = find_repeat(summaries, self.semantic, egress=self.egress, reply=reply, valid=valid)
            if found is None or reply is None or not mismatch(reply, found['what']):
                break
        else:
            return
        if found is None:
            if self.semantic.away('repeat') is not None:
                self._repeat_day = None  # the engine was away: it is looked for once that is over
            return
        evidence = [s for s in summaries if s['id'] in found['evidence']]
        what, language = found['what'], self.language()
        text = localized(REPEAT, language).format(days=len({s['day'] for s in evidence}), what=what)
        self.thoughts.tell(Trigger(
            'repeat', ('repeat', day), words=_words(text, *(reminder_offer(what, language) if found['cadence'] == 'daily' else ())),
            ready=True, still=lambda: version == self._version() and all(self._summary_allowed(s) for s in evidence)))
