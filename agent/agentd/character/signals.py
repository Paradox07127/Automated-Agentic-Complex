"""Session and work signals rendered as quiet thoughts with their own delivery budget."""
import collections
import datetime
import re
import secrets
import threading
import time

from brain.egress import EgressPolicy
from brain.language import mismatch
from character.reminder_offer import offer as reminder_offer
from character.repeat_finder import find as find_repeat
from character.thoughts import _thread, _typing, session_names
from character_agent.services.semantic import room
from personal.rituals import REPORT_TIME
from sessions.check_result import parse
from sessions.events import _clip, computer_use_app
from sessions.registry import APPS, HISTORY, own_app_wait
from brain.language import localized

EVERY = 5.0
DAILY_CAP = 12
TASK_EVERY = 60
REPEAT_RECHECK = 300  # seconds between evidence counts once a day is short of the three days a repeat needs
HOLD = 120  # seconds a signal held for typing waits for the pause; then it is dropped
RUNNING = ('running_tool', 'thinking', 'compacting', 'subagent')
CATEGORIES = {'task_stalled': 'task', 'repeat': 'repeat'}  # reason -> its once-a-day category
# How much each signal matters, against the 主动程度 bar (Gate.bar).
VALUES = {'approval_wait': .8, 'own_approval': .8, 'check_failed': .7, 'session_error': .7, 'run_quiet': .6, 'turn_done': .5,
          'task_stalled': .55, 'repeat': .5}
# Error code -> reason, by reply language code; "harness" (None) takes the Chinese ones.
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
# The session and task lines by reply language code; "harness" (None) takes the Chinese ones.
LINES = {'zh-Hans': {'check_exit': '{agent} 的 {label} 未通过（退出码 {exit}）',
                     'check_one': '{agent} 的 {label} 失败 {n} 项，均为 {suite}',
                     'check_some': '{agent} 的 {label} 失败 {n} 项：{suites} 等', 'check_n': '{agent} 的 {label} 失败 {n} 项',
                     'list': '、', 'check_offer': '打开会话查看',
                     'check_reply_n': '打开会话查看 {project} 的 {label} 失败原因（{n} 项）',
                     'check_reply_exit': '打开会话查看 {project} 的 {label} 未通过原因',
                     'error_default': '会话执行出错', 'tool': '工具', 'error_tools': '连续 3 次 {target} 失败',
                     'error': '{agent} 在 {project} 中止：{detail}', 'error_offer': '查看错误详情',
                     'error_reply': '检查 {project} 中止会话的错误原因', 'done': '{agent} 在 {project} 已完成：{sentence}',
                     'task': '任务', 'approval': '{agent} 等待批准 {target}（已等待 {minutes} 分钟）',
                     'own_approval': '等你批准：{title}',
                     'quiet': '{agent} 的 {target} 已无活动 {minutes} 分钟', 'quiet_offer': '检查会话状态',
                     'quiet_reply': '检查 {project} 会话是否已阻塞',
                     'stalled': '「{title}」已停滞一天，上次步骤：{step}', 'stalled_bare': '「{title}」已停滞一天'},
         'en': {'check_exit': "{agent}'s {label} did not pass (exit code {exit})",
                'check_one': "{agent}'s {label} has {n} failing, all in {suite}",
                'check_some': "{agent}'s {label} has {n} failing: {suites} and more",
                'check_n': "{agent}'s {label} has {n} failing", 'list': ', ', 'check_offer': 'Open a session to look?',
                'check_reply_n': "Open a session to look at why {project}'s {label} has {n} failing",
                'check_reply_exit': "Open a session to look at why {project}'s {label} did not pass",
                'error_default': 'the session hit an error', 'tool': 'a tool', 'error_tools': '{target} failed 3 times in a row',
                'error': '{agent} stopped in {project}: {detail}', 'error_offer': 'Want me to look at the error?',
                'error_reply': 'Look at why that session in {project} stopped',
                'done': '{agent} finished in {project}: {sentence}', 'task': 'the task',
                'approval': '{agent} has been waiting {minutes} min for you to approve {target}',
                'own_approval': 'Waiting for your approval: {title}',
                'quiet': "{agent}'s {target} has been quiet for {minutes} min",
                'quiet_offer': 'Want me to check whether it is stuck?',
                'quiet_reply': 'Check whether that session in {project} is stuck',
                'stalled': '"{title}" has not moved for a day; it last stopped at: {step}',
                'stalled_bare': '"{title}" has not moved for a day'},
         'ja': {'check_exit': '{agent} の {label} が通らなかった（終了コード {exit}）',
                'check_one': '{agent} の {label} で {n} 件失敗、すべて {suite}',
                'check_some': '{agent} の {label} で {n} 件失敗：{suites} など', 'check_n': '{agent} の {label} で {n} 件失敗',
                'list': '、', 'check_offer': 'セッションを開いて見てみる？',
                'check_reply_n': 'セッションを開いて、{project} の {label} がなぜ {n} 件失敗したか見て',
                'check_reply_exit': 'セッションを開いて、{project} の {label} がなぜ通らなかったか見て',
                'error_default': 'セッションでエラーが出た', 'tool': 'ツール', 'error_tools': '{target} が 3 回続けて失敗',
                'error': '{agent} が {project} で止まった：{detail}', 'error_offer': 'エラーを見てみようか？',
                'error_reply': '{project} のあのセッションがなぜ止まったか見て',
                'done': '{agent} が {project} で終わった：{sentence}', 'task': 'タスク',
                'approval': '{agent} が {target} の承認を {minutes} 分待っている',
                'own_approval': '承認待ち：{title}',
                'quiet': '{agent} の {target} が {minutes} 分動いていない', 'quiet_offer': '止まっていないか見てみようか？',
                'quiet_reply': '{project} のあのセッションが止まっていないか見て',
                'stalled': '「{title}」が一日止まっている。前回は：{step}', 'stalled_bare': '「{title}」が一日止まっている'}}
# The repeat line by reply language code; "harness" (None) takes the Chinese one.
REPEAT = {'zh-Hans': '这周你有 {days} 天都在{what}', 'en': 'This week, on {days} days, you were {what}',
          'ja': '今週は {days} 日、「{what}」をしていたね'}
MARKDOWN = re.compile(r'^#+\s*|\*+|`+|__')  # heading, emphasis and code markers of an assistant message
HEADING = re.compile(r'^#+\s.*$', re.M)  # a heading line, which is no sentence of the message
STRUCTURED = re.compile(r'\{|\[\s*[\[{"\]\d-]')  # a JSON object or array; a masked secret's "[…:…]" is text


class Signals:
    def __init__(self, gate, thoughts, registry, *, sessions=None, presence=lambda: "unknown",
                 allowed=lambda row: True, pending=lambda: [], clock=time.time, worklog=None,
                 semantic=None, report_time=REPORT_TIME, egress=None, spawn=_thread,
                 work_allowed=lambda row: True, absent=lambda: False, look=lambda app: None):
        """presence() -> user_now's presence, whose present run a stalled task waits for; absent() -> user_now has an
        absence open; a signal that comes then waits for returned(). look(app): her glance at app, which a
        computer-use call of the user's own session acts on."""
        self.gate, self.thoughts, self.registry = gate, thoughts, registry
        self.sessions, self.presence, self.allowed, self.pending, self.clock = sessions, presence, allowed, pending, clock
        self.absent, self.look = absent, look
        self._lock = threading.RLock()
        self._turns = {}
        self._seen = collections.OrderedDict()
        self._held = None
        self._held_at = None  # clock time _held was held for typing; None when held for an absence
        self._day, self._count, self._tick_at = None, 0, None
        self.worklog, self.semantic, self.report_time = worklog, semantic, report_time
        self.egress = egress if egress is not None else EgressPolicy()
        self.spawn, self.work_allowed = spawn, work_allowed
        self._task_at = self._present_since = self._repeat_day = None
        self._repeat_checked = None  # clock time of the last evidence count that found too few days
        self._category_days = {}
        self._repeat_running = False
        self._generation = 0  # each reset() adds 1, so a repeat found before it is dropped
        self._seed()

    def _seed(self):
        """The once-a-day categories come back from the signal thoughts proactive_log kept."""
        log = self.thoughts.log
        if log is None:
            return
        for trigger, _, _, at in log.thoughts_from('signal.'):
            reason = trigger.removeprefix('signal.')
            self._category_days[CATEGORIES.get(reason, reason)] = datetime.date.fromtimestamp(at)

    def reset(self):
        """POST /reset: the turns, the held signal and what the day counts remember go."""
        with self._lock:
            self._generation += 1
            self._turns.clear()
            self._seen.clear()
            self._held = self._held_at = None
            self._day, self._count = None, 0
            self._category_days.clear()

    def _own(self, sid):
        return sid.startswith('own:') or self.sessions is not None and self.sessions.own_id(sid) != sid

    def _turn(self, event):
        return self._turns.setdefault(event.key, {'start': event.ts, 'check': None, 'sent': set(),
                                                 'work': None, 'ended': False, 'message': '', 'error': ''})

    def on_hook(self, event, body):
        # registry.quiet holds on the quiet and offstage stages and under do-not-disturb
        if event.kind == 'tool_start' and not self._own(event.session_id) and not self.registry.quiet:
            app = computer_use_app(event.tool_name, body.get('tool_input'))
            if app is not None:
                self.look(app)
        if event.agent_id or self._own(event.session_id):
            return
        with self._lock:
            if event.kind == 'prompt_submit':
                self._turns.pop(event.key, None)
                if self._held is not None and self._held[1]['display_session'] == f'{event.source}:{event.session_id}':
                    self._held = None
            turn = self._turn(event)
            if turn['ended'] and event.kind != 'prompt_submit':
                return
            if event.kind in ('tool_end', 'tool_failure'):
                result = parse(event.tool_name, body.get('tool_input'), body)
                if result is not None:
                    turn['check'] = result
            if event.kind == 'stop':
                message = body.get('last_assistant_message')
                turn['message'] = self.egress.user_text(message) if isinstance(message, str) else ''
            if event.kind == 'stop_failure':
                error = body.get('error_type') or body.get('error')
                turn['error'] = error if isinstance(error, str) else ''

    def on_transition(self, was, row, event):
        if row is None or event.agent_id or self._own(event.session_id) or not self.allowed(row):
            return False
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
            agent = APPS.get(row['source'], row['source'])
            handled = False
            check = turn['check']
            language = self._language()
            lines = localized(LINES, language)
            if event.kind in ('stop', 'stop_failure') and check and (check['failed'] or check['exit'] not in (0, None)):
                n, label, suites = check['failed'] or None, check['label'], check['suites']
                if n is None:
                    text = lines['check_exit'].format(agent=agent, label=label, exit=check['exit'])
                elif len(suites) == 1:
                    text = lines['check_one'].format(agent=agent, label=label, n=n, suite=suites[0])
                elif suites:
                    text = lines['check_some'].format(agent=agent, label=label, n=n, suites=lines['list'].join(suites[:2]))
                else:
                    text = lines['check_n'].format(agent=agent, label=label, n=n)
                handled = self._emit('check_failed', row, text, lines['check_offer'],
                                     lines['check_reply_n' if n is not None else 'check_reply_exit'].format(
                                         project=self._session_name(row, event.ts), label=label, n=n),
                                     subject=(row['display_session'], label, tuple(sorted(check['names']))))
            if not handled and state == 'error' and was != 'error':
                target = row.get('last_tool_target') or event.tool_target or event.tool_name or lines['tool']
                detail = localized(ERRORS, language).get(turn['error'], lines['error_default']) \
                    if event.kind == 'stop_failure' else lines['error_tools'].format(target=target)
                project = self._session_name(row, event.ts)
                handled = self._emit('session_error', row, lines['error'].format(agent=agent, project=project, detail=detail),
                                     lines['error_offer'], lines['error_reply'].format(project=project))
            if event.kind == 'stop' and not handled and not turn['sent'].intersection(('check_failed', 'session_error')) \
                    and event.ts - turn['start'] >= 600 and turn['message']:
                message = turn['message'].strip()
                # Structured output reads as code: the line says only that the turn finished.
                sentence = '' if STRUCTURED.match(message) else \
                    re.split(r'(?<=[。！？.!?])\s*|\n', MARKDOWN.sub('', HEADING.sub('', message)).strip(), maxsplit=1)[0]
                done = lines['done'].format(agent=agent, project=self._session_name(row, event.ts), sentence=_clip(sentence, 40))
                handled = self._emit('turn_done', row, done if sentence else done.rstrip(':： '))
            if event.kind in ('stop', 'stop_failure', 'interrupt', 'session_end'):
                turn['ended'] = True
            return handled

    def tick(self, now):
        with self._lock:
            if self._tick_at is not None and now - self._tick_at < EVERY:
                return
            self._tick_at = now
            if self.presence() != 'present':
                self._present_since = None
            elif self._present_since is None:
                self._present_since = now
            rows = self.registry.snapshot(now)['sessions']
            live = {(r['source'], r['session_id']): r for r in rows}
            pending = {r['request_id'] for r in self.pending()}
            if self._held_at is not None and now - self._held_at >= HOLD:
                self._held = self._held_at = None
            if self._held is not None and self._held_at is not None and not _typing(self.gate) and not self.absent():
                self._release(now, live, pending)
            held_key = None if self._held is None else (self._held[1]['source'], self._held[1]['session_id'])
            self._turns = {key: turn for key, turn in self._turns.items() if key in live or key == held_key}
            lines = localized(LINES, self._language())
            for row in rows:
                if self._own(row['session_id']) or not self.allowed(row):
                    self._turns.pop((row['source'], row['session_id']), None)
                    continue
                turn = self._turns.get((row['source'], row['session_id']))
                if turn is None or turn['ended']:
                    continue
                agent = APPS.get(row['source'], row['source'])
                target = row.get('tool_target') or row.get('last_tool_target') or lines['task']
                if row['effective_state'] == 'awaiting_approval' and now - row['since'] >= 90 \
                        and (own_app_wait(row) or not pending.intersection(row['pending_approvals'])):
                    self._emit('approval_wait', row, self._approval_text(row, now), now=now)
                elif row['effective_state'] == 'stale' and turn['work'] in ('running_tool', 'thinking') \
                        and now - row['observed_at'] >= 900:
                    minutes = int((now - row['observed_at']) / 60)
                    self._emit('run_quiet', row, lines['quiet'].format(agent=agent, target=target, minutes=minutes),
                               lines['quiet_offer'],
                               lines['quiet_reply'].format(project=session_names(rows)[row['display_session']]), now=now)
            if self.worklog is not None:
                if self._task_at is None or now - self._task_at >= TASK_EVERY:
                    self._task_at = now
                    self._tasks(now, rows)
                self._repeat(now)

    def returned(self):
        """user_now's return: the signal held for the absence goes out, or waits for the user to stop typing."""
        with self._lock:
            if self._held is None or self._held_at is not None:
                return
            now = self.clock()
            if _typing(self.gate):
                self._held_at = now
                return
            rows = self.registry.snapshot(now)['sessions']
            self._release(now, {(r['source'], r['session_id']): r for r in rows}, {r['request_id'] for r in self.pending()})

    def _release(self, now, live, pending):
        """The held signal goes out if it still holds; the caller holds the lock."""
        args = self._held
        self._held = self._held_at = None
        reason, held_row = args[:2]
        key = (held_row['source'], held_row['session_id'])
        turn = self._turns.get(key)
        if turn is not None:
            turn['sent'].discard(reason)
        current = live.get(key)
        valid = reason not in ('approval_wait', 'run_quiet')
        if reason == 'approval_wait':
            valid = current is not None and current['effective_state'] == 'awaiting_approval' \
                and now - current['since'] >= 90 \
                and not pending.intersection(current['pending_approvals'])
            if valid:  # the approval waiting now, which may not be the one held, for as long as it has
                args = (reason, current, self._approval_text(current, now)) + args[3:]
        elif reason == 'run_quiet':
            valid = current is not None and current['effective_state'] == 'stale' \
                and current['observed_at'] == held_row['observed_at']
        if valid:
            self._emit(*args, now=now)

    def own_approval(self, request_id, title):
        """Her own run's new approval card as one thought naming what it asks; the card is its subject."""
        now = self.clock()
        moment = datetime.datetime.fromtimestamp(now)
        candidate = repr(('own_approval', request_id))
        with self._lock:
            refused = self.gate.check('session', moment, 'P2', subject=candidate, value=VALUES['own_approval']) \
                or self.gate.check('thought', moment, 'P2')
            if refused is not None:
                self.gate.refuse('session', 'P2', refused, subject=candidate)
                return
            thought_id = secrets.token_hex(6)
            if not self.gate.admit('session', 'P2', moment, key=thought_id, commit=False, subject=candidate,
                                   value=VALUES['own_approval'])[0]:
                return
            self.gate.voiced(thought_id)
            most = 60 if self.semantic is None else room(60, self.semantic.reply())
            lines = localized(LINES, self._language())
            text = lines['own_approval'].format(title=title if isinstance(title, str) and title else lines['task'])
            self.thoughts.post({'id': thought_id, 'text': _clip(text, most), 'reason': 'signal.own_approval'})

    def _session_name(self, row, now):
        """row's name as the turn context gives it: numbered among the registry's sessions."""
        return session_names(self.registry.snapshot(now)['sessions'])[row['display_session']]

    def _approval_text(self, row, now):
        lines = localized(LINES, self._language())
        target = row.get('tool_target') or row.get('last_tool_target') or lines['task']
        return lines['approval'].format(agent=APPS.get(row['source'], row['source']), target=target,
                                        minutes=max(1, int((now - row['since']) / 60)))

    def _language(self):
        return None if self.semantic is None else self.semantic.reply()

    def _version(self):
        return self.worklog.character(), self.worklog.generation

    def _summary_allowed(self, summary):
        sid = summary['session_key']
        return not self._own(sid) and self.work_allowed(summary) and self.allowed(
            {'source': summary.get('agent') or 'worklog', 'session_id': sid, 'cwd': summary.get('cwd')})

    def _task_eligible(self, card, now, rows):
        """Whether card is a stalled task: active, allowed, untouched for a day while the user has been present."""
        if card['status'] != 'active' or not self.work_allowed(card):
            return False
        linked = self.worklog.sessions_for_task(card['id'])
        if any(not self._summary_allowed(s) for s in linked):
            return False
        running = {(r['source'], r['session_id']) for r in rows if r['effective_state'] in RUNNING}
        return self._present_since is not None and now - self._present_since >= 300 \
            and card['last_at'] < now - 86400 \
            and not any((s.get('agent'), s['session_key']) in running for s in linked)

    def _tasks(self, now, rows):
        language = self._language()
        lines = localized(LINES, language)
        for card in self.worklog.tasks(('active',)):
            if not self._task_eligible(card, now, rows):
                continue
            title, step = card['title'], card['next_step']
            row = {'category': 'task', 'source': 'task', 'session_id': card['id'],
                   'display_session': f"task:{card['id']}", 'observed_at': now, 'card': card, 'version': self._version()}
            offer, reply = reminder_offer(title, step, now, language=language) or (None, None)
            self._emit('task_stalled', row, lines['stalled' if step else 'stalled_bare'].format(title=title, step=step),
                       offer, reply, now=now)

    def _work_valid(self, row, now):
        if self.worklog is None or row['version'] != self._version():
            return False
        if row['category'] == 'task':
            card = next((c for c in self.worklog.tasks(('active',)) if c['id'] == row['card']['id']), None)
            return card == row['card'] and self._task_eligible(card, now, self.registry.snapshot(now)['sessions'])
        return all(self._summary_allowed(s) for s in row['evidence'])

    def _repeat(self, now):
        moment = datetime.datetime.fromtimestamp(now)
        if self.semantic is None or self._repeat_running or self._repeat_day == moment.date() \
                or (moment.hour, moment.minute) < self.report_time \
                or self._repeat_checked is not None and now - self._repeat_checked < REPEAT_RECHECK:
            return
        if any(self.gate.check(category, moment, 'P2', value=VALUES.get(category, 1.0)) is not None
               for category in ('repeat', 'thought')):
            return
        version, generation = self._version(), self._generation
        summaries = [s for n in range(7)
                     for s in self.worklog.sessions_on((moment.date() - datetime.timedelta(days=n)).isoformat())
                     if s['state'] == 'completed' and self._summary_allowed(s)]
        if len({s['day'] for s in summaries}) < 3:
            self._repeat_checked = now
            return
        self._repeat_day, self._repeat_checked = moment.date(), None
        self._repeat_running = True
        self.spawn(lambda: self._find_repeat(summaries, version, generation))

    def _find_repeat(self, summaries, version, generation):
        try:
            if version != self._version() or not all(self._summary_allowed(s) for s in summaries):
                return
            language = self.semantic.reply()
            for _ in range(2):  # a finding clearly in another language than the reply's is generated once more
                found = find_repeat(summaries, self.semantic, egress=self.egress, reply=language)
                if found is None or language is None or not mismatch(language, found['what']):
                    break
            else:
                return
            if found is None:
                return
            evidence = [s for s in summaries if s['id'] in found['evidence']]
            what, days = found['what'], len({s['day'] for s in evidence})
            now = self.clock()
            row = {'category': 'repeat', 'source': 'repeat', 'session_id': what,
                   'display_session': f'repeat:{what}', 'observed_at': now, 'version': version, 'evidence': evidence}
            # Reminders repeat only daily: a weekday or unclear routine gets no reminder chip.
            offer, reply = found['cadence'] == 'daily' and reminder_offer(what, '', now, repeat='daily',
                                                                          language=language) or (None, None)
            text = localized(REPEAT, language).format(days=days, what=what)
            with self._lock:
                if generation == self._generation:
                    self._emit('repeat', row, text, offer, reply, now=now)
        finally:
            with self._lock:
                self._repeat_running = False

    def _emit(self, reason, row, text, offer=None, reply=None, subject=None, *, now=None):
        """A signal thought is a gate candidate on its session (or task, or routine) and reason, or on subject when
        given: said once before the user's next turn, and never again once dismissed."""
        now = self.clock() if now is None else now
        category = row.get('category', 'session')
        if not self.allowed(row) or (self._own(row['session_id']) if category == 'session'
                                     else not self._work_valid(row, now)):
            return False
        turn = self._turns.get((row['source'], row['session_id']))
        if category == 'session' and (turn is None or reason in ('approval_wait', 'run_quiet') and reason in turn['sent']):
            return False
        key = (reason, subject) if subject is not None else None
        candidate = repr(key or (reason, row['display_session']))
        most = 60 if self.semantic is None else room(60, self.semantic.reply())
        shown = _clip(text, most)
        if key in self._seen or self.gate.waiting(category, candidate):
            return False
        moment = datetime.datetime.fromtimestamp(now)
        away = self.absent()
        typing = not away and _typing(self.gate)
        # An absence's offstage, or the user typing, holds the signal; its release rechecks.
        held = ('offstage',) if away else ('typing', 'quiet') if typing else ()
        refused = self.gate.check(category, moment, 'P2', subject=candidate, value=VALUES[reason]) \
            or self.gate.check('thought', moment, 'P2')
        if refused in held:  # the gate names a hold before dismissed, said or low_value: such a signal is not held
            refused = self.gate.own_reason(category, 'P2', candidate, VALUES[reason])
        if refused is not None:
            self.gate.refuse(category, 'P2', refused, subject=candidate)
            return False
        if self._day != moment.date():
            self._day, self._count = moment.date(), 0
        if self._count >= DAILY_CAP:
            return False
        if category in ('task', 'repeat') and self._category_days.get(category) == moment.date():
            return False
        if held:
            if turn is not None:
                turn['sent'].add(reason)
            if self._held is None or row['observed_at'] >= self._held[1]['observed_at']:
                self._held = (reason, row, text, offer, reply, subject)
                self._held_at = None if away else now
            return True
        thought_id = secrets.token_hex(6)
        if not self.gate.admit(category, 'P2', moment, key=thought_id, commit=False, subject=candidate,
                               value=VALUES[reason])[0]:
            return False
        self.gate.voiced(thought_id)
        self.thoughts.post({'id': thought_id, 'text': shown, 'offer': offer, 'reply': reply,
                            'reason': f'signal.{reason}',
                            'session_id': row['display_session'] if category == 'session' else None})
        self._count += 1
        if turn is not None:
            turn['sent'].add(reason)
        if category in ('task', 'repeat'):
            self._category_days[category] = moment.date()
        if key is not None:
            self._seen[key] = True
            while len(self._seen) > HISTORY:
                self._seen.popitem(last=False)
        return True
