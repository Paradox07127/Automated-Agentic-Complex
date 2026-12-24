"""Her work: what she hands to the background or to the user's Claude Code or Codex, and a word into it."""
from pathlib import Path

from brain.language import localized
from character_agent.services.approvals import refusal
from character_agent.services.interactions import asked_text, question_text, said_before
from sessions.danger import secret_path
from sessions.tasks import DONE_BEFORE
from tool_gateway.registry import tool

WAITING, OPEN = 'waiting for the user', ('waiting for the user', 'running', 'queued')
STATES = {'proposed': WAITING, 'waiting_user': WAITING, 'approved': 'running', 'running': 'running', 'queued': 'queued',
          **dict.fromkeys(('succeeded', *DONE_BEFORE), 'done'), 'failed': 'failed',
          **dict.fromkeys(('cancelled', 'interrupted', 'denied', 'expired'), 'stopped')}
STORED_OPEN = ','.join(repr(state) for state, shown in STATES.items() if shown in OPEN)
ENDED_FOR = 86400  # seconds after its end a piece of work is still at hand
LISTED = 50
STEP_CHARS = 120
FOLDER_CARD = {'zh-Hans': '读取这个文件夹，以后不再问：{}', 'en': 'Read this folder and don’t ask again: {}',
               'ja': 'このフォルダーの読み取りを許可し、今後は確認しない：{}'}
SENT = {'here': 'This closes your question. Go on yourself, now, with what they answered.',
        'answered': 'It took this as the answer to its question and goes on.',
        'joined': 'It has this now and works it in.',
        'later': 'It reads this as soon as what it is doing now is done, and then goes on.',
        'resumed': 'It goes on from where it ended, with this.'}
UNPRESSED = ' Its card is not answered by this: it goes on only when the user presses it.'


def works(controller, work_id=None):
    """Her jobs, her coding sessions and the file tasks of a chat, the open ones first, then the last changed.
    card: the approval one waits for; question: her question one waits for, a piece of its own ('question') when the chat turn that
    asked it had no task."""
    server = controller.server

    def rows(store, key, columns, table):
        with store.lock:
            return store.db.execute(
                f"SELECT {key},title,state,updated_at,{columns} FROM {table} WHERE title!=''" +
                (f' AND {key}=?' if work_id else '') +
                f' ORDER BY state IN ({STORED_OPEN}) DESC,updated_at DESC,rowid DESC LIMIT {LISTED}',
                (work_id,) if work_id else ()).fetchall()
    jobs = rows(controller.jobs.store, 'job_id', "conversation_id,run_id,previous_run_id,json_extract(payload,'$.resume_run_id')",
                'personal_jobs') if controller.jobs else []
    tasks = rows(server.tasks, 'task_id', "target,session_id,json_extract(requested_by,'$.conversation_id'),"
                 "json_extract(requested_by,'$.character_id')", 'tasks')
    run_ids, task_ids = [run_id for job in jobs for run_id in job[5:] if run_id], [task[0] for task in tasks]
    with controller.store.lock:
        runs = controller.store.db.execute(
            'SELECT run_id,task_id,conversation_id,character_id FROM character_runs WHERE task_id IS NOT NULL AND '
            f"(run_id IN ({','.join('?' * len(run_ids))}) OR task_id IN ({','.join('?' * len(task_ids))}))"
            ' ORDER BY started_at', (*run_ids, *task_ids)).fetchall()
    of_a_job = {task_id for run_id, task_id, *_ in runs if run_id in run_ids}
    found = [dict(id=ident, kind='job', title=title, state=STATES[state], at=at, conversation_id=conversation, engine=None,
                  session_id=None, runs=[run_id]) for ident, title, state, at, conversation, run_id, *_ in jobs]
    for ident, title, state, at, target, session_id, conversation, character in tasks:
        own = [run for run in runs if run[1] == ident]
        if target == 'character':
            if not own or ident in of_a_job:
                continue
            target, conversation, character = None, *own[-1][2:]
        if character in (None, server.character):
            found.append(dict(id=ident, kind='session' if target else 'task', title=title, state=STATES[state], at=at,
                              conversation_id=conversation, engine=target, session_id=session_id, runs=[run[0] for run in own]))
    cards = {card['run_id']: card for card in controller.approvals.pending(server.character)}
    questions = {row['run_id']: row for row in controller.interactions.list() if row['data']['character_id'] == server.character}
    for work in found:
        work['card'] = next((cards[run_id] for run_id in work['runs'] if run_id in cards), None)
        work['question'] = next((questions.pop(run_id) for run_id in work['runs'] if run_id in questions), None)
        session = work['session_id'] and server.sessions and server.sessions.sessions.get(work['session_id'])
        if work['card'] or session and session.state == 'awaiting_approval':
            work['state'] = WAITING
    for run_id, row in questions.items():
        if work_id in (None, run_id) and not row['data']['job_id'] and not (controller.store.get(run_id) or {}).get('task_id'):
            found.append(dict(id=run_id, kind='question', state=WAITING, at=row['created_at'],
                              title=' / '.join(question['question'] for question in row['data']['questions']),
                              conversation_id=row['conversation_id'], engine=None, session_id=None, runs=[run_id], card=None, question=row))
    return sorted(found, key=lambda work: (work['state'] not in OPEN, -work['at']))


def coding_session(server, work, cwd=None):
    """(the coding session that does the work, None when what it says must not reach her model; whether the user hides it)."""
    session = server.sessions and server.sessions.sessions.get(work['session_id'])
    hidden = server._session_hidden({'source': work['engine'], 'cwd': session.cwd if session else cwd,
                                     'session_id': session and session.native_id or work['session_id'] or ''})
    return session if not hidden and server.consent.snapshot()[0]['agent_sessions'] else None, hidden


def latest_step(controller, work):
    """What running work does now, in its own words; None when it has not said."""
    server = controller.server
    if work['state'] != 'running':
        return None
    if work['kind'] == 'session':
        session, _ = coding_session(server, work)
        step = session and session.last_line
    else:
        step = controller.store.latest_step(work['runs'][-1])
    return step and ' '.join(step.split())[-STEP_CHARS:]


class WorkTurn:
    def __init__(self, controller, text, config, character_id, scope_id, run_id, shown=None):
        """shown: what of text the user typed, said or read on the button that sent it; None: all of it."""
        self.controller, self.text, self.config, self.shown = controller, text, config, shown
        self.character_id, self.scope_id, self.run_id = character_id, scope_id, run_id
        self.current, self.spawned = lambda: False, []

    def open(self, current):
        self.current = current

    @staticmethod
    def tool_definitions():
        return [
            tool('work_start', 'Hand work over to the background and keep talking with the user. Use it for what takes several steps or more '
                 'than about 20 seconds: writing files, going through material, changing code. What you can say or do quickly, do yourself now. '
                 'You are told when it ends or needs the user, so do not promise a result yet. Not for a change to work already under way: '
                 'that is work_manage send. Returns its work_id and state; "waiting for the user" means a card asks them first and nothing has begun.',
                 {'title': {'type': 'string', 'minLength': 1, 'maxLength': 200, 'description': 'Short name the user sees in the task list.'},
                  'instruction': {'type': 'string', 'minLength': 1, 'maxLength': 8000, 'description': 'The whole assignment: goal, material, '
                                  'constraints and what to hand in, readable without this conversation.'},
                  'folder': {'type': 'string', 'minLength': 1, 'maxLength': 1024, 'description': 'The user\'s folder it is about: a project folder\'s '
                             'name, or the absolute path when the user gave one. The first time in a folder a card asks the user.'},
                  'changes_files': {'type': 'boolean', 'description': 'With engine: true when the work must change files in the folder, such as '
                                    'fixing a bug. Where the user lets the engine only read, a card then asks them again.'},
                  'engine': {'type': 'string', 'enum': ['claude', 'codex'], 'description': 'Runs it in the user\'s own Claude Code (claude) or '
                             'Codex (codex): when the user names one, or their own project must change. Omit it to do the work yourself.'}},
                 ('title', 'instruction')),
            tool('work_manage', 'Read, change or stop work you handed over. read: its state, latest step, result and files; without work_id, all of it, '
                 'older work too. send: pass on what the user just said about it, whether it is running, waits for their answer or has ended: '
                 'it takes that in and goes on ("make the title blue", "carry on"). stop: end it, only when the user asks for that. '
                 'Without work_id it takes the only piece it can mean, else it changes nothing and returns the candidates: ask the user which one. '
                 'Work that waits for the user to approve something goes on only when they press its card: told "approve it", say where the card is. '
                 'already_answered: they answered on its card, and it goes on by itself after your reply, with that and what they say here. '
                 'scope_revoked: the user took its folder back, so it goes on only as new work, for which work_start asks them.',
                 {'action': {'type': 'string', 'enum': ['read', 'send', 'stop']},
                  'work_id': {'type': 'string', 'minLength': 1, 'maxLength': 200},
                  'text': {'type': 'string', 'maxLength': 4000, 'description': 'send: what the user\'s words mean for this work, when they do not '
                           'say it by themselves. Their own words always go along.'}},
                 ('action',)),
        ]

    def call(self, name, args):
        try:
            if not self.current():
                raise ValueError('run_cancelled')
            if not self.controller.server.tasks.open:
                raise ValueError('plugin_off')
            return self._start(args) if name == 'work_start' else self._manage(args)
        except ValueError as exc:
            return {'error': {'code': getattr(exc, 'code', str(exc))}}

    def _start(self, args):
        c, server, engine = self.controller, self.controller.server, args.get('engine')
        found = self._folder(args.get('folder')) if engine or 'folder' in args else None
        if found and 'error' in found:
            return found
        if engine:
            run, writes = c.store.get(self.run_id), args.get('changes_files', False)
            granted = c.workspace.folder_scope(found['cwd'], moded=True)
            mode = granted and granted['mode']
            if writes and mode == 'read_only': mode = None
            mask = server.egress.without_keys
            work_id = server.dispatcher.propose(
                engine, found['cwd'], mask(args['instruction']), mask(args['title']), utterance=mask(self.text)[:500],
                cwd_from={'source': 'agent', 'project': args.get('folder'), 'matched': found['matched']},
                requested_by={'kind': 'agent', 'run_id': self.run_id, 'character_id': self.character_id,
                              'conversation_id': run['conversation_id'] if run else None},
                mode=mode, changes_files=writes, allowed=lambda mode: c.workspace.allow_folder(found['cwd'], mode))
            return {'work_id': work_id, 'state': 'running' if mode else WAITING, 'folder': found['cwd'],
                    **({'mode': mode} if mode else {})}
        scope_id = self.scope_id
        # What the user attached to this chat is given already.
        given = c.workspace.get_scope(scope_id)['roots'] if scope_id else ()
        if found and not any(Path(found['cwd']).is_relative_to(root['path']) for root in given):
            granted = c.workspace.folder_scope(found['cwd'])
            if granted is None:
                outcome, reason = c.approvals.ask(
                    self.run_id, 'work_start', found['cwd'], title=localized(FOLDER_CARD, server.word_language()).format(found['cwd']),
                    valid=lambda: self.current() and server.tasks.open)
                if outcome != 'allowed':
                    return refusal(outcome, reason) if server.tasks.open else {'error': {'code': 'plugin_off'}}
                granted = c.workspace.allow_folder(found['cwd'])
            scope_id = granted['scope_id']
        return self._handed_over(c.submit_job(args['title'], self.text, args['instruction'], scope_id, config=self.config,
                                              character_id=self.character_id, source_run_id=self.run_id, shown=self.shown, valid=self.current))

    def _handed_over(self, job):
        self.spawned.append(job['job_id'])
        return {'work_id': job['job_id'], 'state': 'queued'}

    @staticmethod
    def _directory(value):
        path = Path(value)
        if not path.is_absolute() or secret_path(path.as_posix()):
            raise ValueError('invalid_folder')
        try:
            resolved = path.resolve(strict=True)
            home = Path.home().resolve()
            # samefile: one folder has names that differ, in case or by a macOS firmlink.
            if not resolved.is_dir() or resolved == Path(resolved.anchor) \
                    or any(resolved.samefile(holder) for holder in (home, *home.parents)) or secret_path(resolved.as_posix()):
                raise ValueError('invalid_folder')
        except (OSError, RuntimeError):
            raise ValueError('invalid_folder') from None
        return str(resolved)

    def _folder(self, value):
        """The folder value names, by default that of the session in front, else the workspace."""
        c, server = self.controller, self.controller.server
        if value and Path(value).is_absolute():
            return {'cwd': self._directory(value), 'matched': 'cwd'}
        snapshot = server.registry.snapshot()
        # A session the lists hide lends no folder: neither by its project name nor as the focus.
        shown = [s for s in snapshot['sessions'] if not server._session_hidden(s)]
        paths = [s['cwd'] for s in shown if s.get('cwd')] + c.workspace.folders()
        with server.tasks.lock:
            paths += [row[0] for row in server.tasks.db.execute(
                "SELECT cwd FROM own_sessions UNION SELECT cwd FROM tasks WHERE target!='character'").fetchall()]
        front = snapshot['focus']['display_session']
        focused = next((s.get('cwd') for s in shown if s['display_session'] == front), None)

        def usable(path):
            try:
                return self._directory(path)
            except ValueError:
                return None
        if value:
            known = {path for path in map(usable, paths) if path}
            matches = sorted(path for path in known if Path(path).name.casefold() == value.casefold())
            if len(matches) == 1:
                return {'cwd': matches[0], 'matched': 'project'}
            return {'error': {'code': 'which_folder', 'candidates': matches}} if matches else \
                {'error': {'code': 'unknown_folder', 'known': sorted({Path(path).name for path in known})}}
        if focused and (cwd := usable(focused)):
            return {'cwd': cwd, 'matched': 'focus'}
        return {'cwd': self._directory(str(c.settings.workspace())), 'matched': 'workspace'}

    def _manage(self, args):
        c, action = self.controller, args['action']
        listed = [work for work in works(c, args.get('work_id')) if self.run_id not in work['runs']]
        if 'work_id' in args:
            if not listed:
                raise ValueError('unknown_work')
        elif action == 'read':
            return {'works': [self._public(work) for work in listed]}
        else:
            now = c.server.clock()
            listed = [work for work in listed if work['state'] in OPEN or action == 'send' and now - work['at'] < ENDED_FOR]
            if len(listed) != 1:
                return {'error': {'code': 'which_work' if listed else 'no_work'}, 'works': [self._public(work) for work in listed]}
        [work] = listed
        if action == 'read':
            return self._read(work)
        if action == 'stop':
            if work['state'] not in OPEN:
                return {'error': {'code': 'already_ended'}, **self._public(work)}
            return {**self._public(work), 'stopped': self._stop(work)}
        sent = self._send(work, args.get('text') or '')
        if sent == 'here':
            return {'work_id': work['id'], 'title': work['title'], 'message': SENT[sent]}
        if sent in ('answered', 'resumed'):
            return {**self._public({**work, 'question': None}), 'state': 'running', 'message': SENT[sent]}
        return {**self._public(work), 'message': SENT[sent] + (UNPRESSED if work['state'] == WAITING else '')}

    def _public(self, work):
        step, card, question = latest_step(self.controller, work), work['card'], work['question']
        return {'work_id': work['id'], 'title': work['title'], 'state': work['state'], **({'to_approve': card['title']} if card else {}),
                **({'to_answer': question_text(question)} if question else {}),
                **({'engine': work['engine']} if work['engine'] else {}), **({'latest_step': step} if step else {})}

    def _read(self, work):
        c, server = self.controller, self.controller.server
        if work['kind'] == 'session':
            task = server.tasks.get(work['id'])
            session, hidden = coding_session(server, work, task['cwd'])
            said = server.sessions.lines(session.session_id, 0)[0] if session else ()
            reply = next((line['text'] for line in reversed(said) if line['role'] in ('agent', 'error')), None)
            files = []
            detail = {'folder': None if hidden else task['cwd'], 'mode': task['mode'], 'reason': (task['result'] or {}).get('reason')}
        else:
            files = [file for run_id in work['runs'] for file in c.workspace.run_artifacts(run_id)]
            job = c.jobs.store.get(work['id'], private=True) if work['kind'] == 'job' else None
            result = (job['result'] if job else server.tasks.get(work['id'])['result']) or {}
            reply, detail = result.get('reply') or c.store.answer(work['runs'][-1]), {'reason': result.get('error') or result.get('reason')}
            if job and job['run_id'] in (job['payload'] or {}).get('unsaid', ()): reply = None  # it may repeat words since taken back
        return {**self._public(work), **{key: value for key, value in detail.items() if value},
                **({'result': reply[:4000]} if reply else {}), 'files': [file['absolute_path'] for file in files[:12]]}

    def _stop(self, work):
        c = self.controller
        if work['kind'] == 'job':
            return c.jobs.cancel(work['id'])
        if work['kind'] == 'task':
            return c.cancel_task(work['id'])
        if work['kind'] == 'question':
            return c.cancel_run(work['id'], c.store.get(work['id'])['generation'])[0] == 202
        if not work['session_id']:
            return c.server.dispatcher.withdraw(work['id'])
        return c.server.sessions.interrupt(work['session_id']) == 'interrupted'

    def _send(self, work, meant):
        c = self.controller
        if work['kind'] == 'job':
            sent = c.job_runner.send(work['id'], self.text, meant, said_in=self.run_id, shown=self.shown)
            self.spawned.append(work['id'])
            return sent
        if work['kind'] in ('task', 'question'):
            return self._go_on(work, meant)
        if not work['session_id']:
            raise ValueError('not_started')
        words = c.server.egress.without_keys('\n'.join(filter(None, (self.text, meant))))
        sent = c.server.sessions.pass_on(work['session_id'], words, self.run_id)
        if sent not in ('started', 'noted'):
            raise ValueError(sent if sent in ('plugin_off', 'scope_revoked') else 'session_' + sent)
        return 'resumed' if sent == 'started' else 'later'

    def _go_on(self, work, meant):
        c, asked = self.controller, work['question']
        if asked:
            if c.interactions.claim(asked['request_id'], 'pending') is None: raise ValueError('already_answered')
            meant = '\n'.join(filter(None, (meant, said_before(asked), asked_text(asked))))
        elif any(card['run_id'] in work['runs'] for card in c.interactions.held(resuming=True)): raise ValueError('already_answered')
        try:
            if asked and c.resumable(asked['run_id']) is None:
                c.end_lost_task(asked['run_id'])
                sent = 'here'
            else:
                self._handed_over(c.job_runner.adopt_task(work['id'], self.text, meant or self.text, config=self.config,
                                                          character_id=self.character_id, source_run_id=self.run_id, shown=self.shown,
                                                          valid=self.current))
                sent = 'answered' if asked else 'resumed'
        except ValueError as error:
            if asked: c.interactions.give_back(asked['request_id'], 'resuming', getattr(error, 'code', str(error)))
            raise
        if asked: c.interactions.settle(asked['request_id'])
        return sent
