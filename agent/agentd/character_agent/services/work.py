"""Her work: what she hands to the background or to the user's Claude Code or Codex, and a word into it."""
from pathlib import Path

from brain.language import localized
from character_agent.services.approvals import refusal
from character_agent.services.coding_sessions import work_source
from character_agent.services.interactions import question_text
from character_agent.services import work_list
from character_agent.services.workspace import home_folder
from sessions.danger import secret_path
from tool_gateway.registry import tool

WAITING, OPEN = 'waiting for the user', ('waiting for the user', 'running', 'queued')
ENDED_FOR = 86400  # seconds after its end a piece of work is still at hand
STEP_CHARS = 120
RESULT_CHARS, RESULT_FILES = 4000, 12
FOLDER_CARD = {'zh-Hans': '读取这个文件夹，以后不再问：{}', 'en': 'Read this folder and don’t ask again: {}',
               'ja': 'このフォルダーの読み取りを許可し、今後は確認しない：{}'}
HOME_CARD = {'zh-Hans': '读取你的整个个人文件夹，只用于这一次的工作：{}', 'en': 'Read your whole home folder, for this work only: {}',
             'ja': 'ホームフォルダー全体の読み取りを、この作業に限って許可する：{}'}
SENT = {'here': 'This closes your question. Go on yourself, now, with what they answered.',
        'answered': 'It took this as the answer to its question and goes on.',
        'joined': 'It has this now and works it in.',
        'later': 'It reads this as soon as what it is doing now is done, and then goes on.',
        'resumed': 'It goes on from where it ended, with this.'}
UNPRESSED = ' Its card is not answered by this: it goes on only when the user presses it.'


def works(controller, work_id=None):
    """work_list.works() of her work, its states in the words her model reads."""
    return [{**work, 'state': WAITING if work['state'] == 'waiting' else work['state']} for work in work_list.works(controller, work_id)]


def coding_session(server, work):
    """(the coding session that does the work, None when what it says must not reach her model; whether the user hides it)."""
    session = server.sessions and server.sessions.sessions.get(work['session_id'])
    hidden = server._session_hidden({'source': work['engine'], 'cwd': work['cwd'],
                                     'session_id': session and session.native_id or work['session_id'] or ''})
    return session if not hidden and server.consent.snapshot()[0]['agent_sessions'] else None, hidden


def latest_step(controller, work):
    """What running work does now, in its own words; None when it has not said."""
    server = controller.server
    if work['state'] != 'running':
        return None
    if work['engine']:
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
                 'that is work_manage send. Returns its work_id and state; "waiting for the user" means a card asks them first and nothing has begun. '
                 'To continue the user\'s session in a new one, pass its coding_sessions id as from_session. Engine and folder default to its own. '
                 'Nothing starts on unknown_session (unavailable) or session_busy (any state except done, error, idle or gone) to avoid conflicting edits.',
                 {'title': {'type': 'string', 'minLength': 1, 'maxLength': 200, 'description': 'Short name the user sees in the task list.'},
                  'instruction': {'type': 'string', 'minLength': 1, 'maxLength': 8000, 'description': 'With from_session, give only what to do next. '
                                  'The engine gets a summary of the last turn. Otherwise give the goal, material, constraints and what to hand in, '
                                  'readable without this conversation.'},
                  'folder': {'type': 'string', 'minLength': 1, 'maxLength': 1024, 'description': 'The user\'s folder it is about: a project folder\'s '
                             'name, or the absolute path when the user gave one. The first time in a folder a card asks the user, and each time for their whole home folder.'},
                  'changes_files': {'type': 'boolean', 'description': 'With engine or from_session, true when the work must change files in the folder, such as '
                                    'fixing a bug. Where the user lets the engine only read, a card then asks them again.'},
                  'engine': {'type': 'string', 'enum': ['claude', 'codex'], 'description': 'Runs it in the user\'s own Claude Code (claude) or '
                             'Codex (codex) when the user names one or their own project must change. Omit both engine and from_session to do it yourself.'},
                  'from_session': {'type': 'string', 'minLength': 1, 'maxLength': 200, 'description': 'Always given when the user asks to go on with or '
                                   'take over one of their own Claude Code or Codex sessions, in either engine: its id from coding_sessions.'},
                  'files': {'type': 'array', 'items': {'type': 'string', 'minLength': 1}, 'description': 'Without engine or from_session, only files the user '
                            'asked for by name, such as "report.md". The result says when one was not found.'}},
                 ('title', 'instruction')),
            tool('work_manage', 'Read, change or stop work you handed over. read: summaries of all work, older work too; with work_id, '
                 'one with its result and files. result_truncated and files_omitted tell you when you only see part of them. '
                 'send: pass on what the user just said about it, whether it is running, waits for their answer or has ended: '
                 'it takes that in and goes on ("make the title blue", "carry on"). stop: end it, only when the user asks for that. '
                 'For send or stop without work_id it takes the only piece it can mean, else it changes nothing and returns the candidates: ask the user which one. '
                 'Work that waits for the user to approve something goes on only when they press its card: told "approve it", say where the card is. '
                 'already_answered: they answered on its card, and it goes on by itself after your reply, with that and what they say here. '
                 'scope_revoked: the user took its folder back, so it goes on only as new work, for which work_start asks them.',
                 {'action': {'type': 'string', 'enum': ['read', 'send', 'stop']},
                  'work_id': {'type': 'string', 'minLength': 1, 'maxLength': 200},
                  'text': {'type': 'string', 'maxLength': 4000, 'description': 'send: what the user\'s words mean for this work, when they do not '
                           'say it by themselves. Their own words always go along.'},
                  'files': {'type': 'array', 'items': {'type': 'string', 'minLength': 1}, 'description': 'send: only when the user now asks for '
                            'other files by name than before, or no longer wants one: all it must still write, [] for none.'}},
                 ('action',)),
        ]

    def call(self, name, args):
        try:
            if not self.current():
                raise ValueError('run_cancelled')
            if not self.controller.takes_work and (name == 'work_start' or self.controller.jobs is not None):
                raise ValueError('plugin_off')
            return self._start(args) if name == 'work_start' else self._manage(args)
        except ValueError as exc:
            # Which engine it is that is not ready, so that she can name it.
            return {'error': {'code': getattr(exc, 'code', str(exc)), **({'engine': exc.runtime} if hasattr(exc, 'runtime') else {})}}

    def _start(self, args):
        c, server, engine = self.controller, self.controller.server, args.get('engine')
        source = work_source(server, args['from_session']) if 'from_session' in args else None
        if source:
            engine = engine or source['agent']
        if source and 'folder' not in args:
            found = {'cwd': self._directory(source['cwd'] or ''), 'matched': 'cwd'}
        else:
            found = self._folder(args.get('folder')) if engine or 'folder' in args else None
        if found and 'error' in found:
            return found
        if engine:
            writes = args.get('changes_files', False)
            granted = c.workspace.folder_scope(found['cwd'], moded=True)
            mode = granted and granted['mode']
            if writes and mode == 'read_only': mode = None
            mask = server.egress.without_keys
            if not self.current(): raise ValueError('run_cancelled')  # the folder took its time to find
            job = c.job_runner.hand_over(
                mask(args['title']), engine=engine, folder=found['cwd'], instruction=mask(args['instruction']), user_request=self.text,
                mode=mode, changes_files=writes, cwd_from={'source': 'agent', 'project': args.get('folder'), 'matched': found['matched']},
                source_run_id=self.run_id, character_id=self.character_id, shown=self.shown, from_session=args.get('from_session'))
            return {'work_id': job['job_id'], 'state': 'running' if mode else WAITING, 'folder': found['cwd'],
                    **({'mode': mode} if mode else {})}
        scope_id = self.scope_id
        # What the user attached to this chat is given already.
        given = c.workspace.get_scope(scope_id)['roots'] if scope_id else ()
        if found and not any(Path(found['cwd']).is_relative_to(root['path']) for root in given):
            granted, home = c.workspace.folder_scope(found['cwd']), found['cwd'] == home_folder()
            if granted is None:
                outcome, reason = c.approvals.ask(
                    self.run_id, 'work_start', found['cwd'], title=localized(HOME_CARD if home else FOLDER_CARD, server.word_language()).format(found['cwd']),
                    valid=lambda: self.current() and c.takes_work)
                if outcome != 'allowed':
                    return refusal(outcome, reason) if c.takes_work else {'error': {'code': 'plugin_off'}}
                granted = c.workspace.create_scope(files=[found['cwd']]) if home else c.workspace.allow_folder(found['cwd'])
            scope_id = granted['scope_id']
        job = c.submit_job(args['title'], self.text, args['instruction'], scope_id, config=self.config,
                           character_id=self.character_id, source_run_id=self.run_id, named_files=args.get('files', ()), shown=self.shown, valid=self.current)
        self.spawned.append(job['job_id'])
        return {'work_id': job['job_id'], 'state': 'queued'}

    @staticmethod
    def _directory(value):
        path = Path(value)
        if not path.is_absolute() or secret_path(path.as_posix()):
            raise ValueError('invalid_folder')
        try:
            resolved = path.resolve(strict=True)
            home = Path(home_folder())
            # samefile: one folder has names that differ, in case or by a macOS firmlink.
            if resolved.samefile(home):
                return str(home)
            if not resolved.is_dir() or resolved == Path(resolved.anchor) \
                    or any(map(resolved.samefile, home.parents)) or secret_path(resolved.as_posix()):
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

        def usable(path):
            try:
                found = self._directory(path)
            except ValueError:
                return None
            return found if found != home_folder() else None  # only the user names all of it
        if value:
            paths = [s['cwd'] for s in shown if s.get('cwd')] + c.workspace.folders()
            with server.memory.lock:
                paths += [row[0] for row in server.memory.db.execute(
                    "SELECT cwd FROM own_sessions UNION SELECT json_extract(payload,'$.folder') FROM personal_jobs"
                    " WHERE json_extract(payload,'$.folder') IS NOT NULL")]
            known = {path for path in map(usable, paths) if path}
            matches = sorted(path for path in known if Path(path).name.casefold() == value.casefold())
            if len(matches) == 1:
                return {'cwd': matches[0], 'matched': 'project'}
            return {'error': {'code': 'which_folder', 'candidates': matches}} if matches else \
                {'error': {'code': 'unknown_folder', 'known': sorted({Path(path).name for path in known})}}
        front = snapshot['focus']['session']
        focused = next((s.get('cwd') for s in shown if s['display_session'] == front), None)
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
            return {**self._public(work), 'stopped': work_list.stop(c, work)}
        sent, ident = work_list.send(c, work, self.text, args.get('text') or '', said_in=self.run_id, shown=self.shown, files=args.get('files'),
                                     config=self.config, character_id=self.character_id, valid=self.current)
        if not work['engine'] and sent != 'here': self.spawned.append(ident)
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
        files = [file for written in c.workspace.written(work['runs']).values() for file in written]
        job = c.jobs.store.get(work['id'], private=True) if work['kind'] == 'job' else None
        result = (job['result'] if job else work['result']) or {}
        reply, detail = result.get('reply') or c.store.answer(work['runs'][-1]), {'reason': result.get('error') or result.get('reason')}
        if work['engine']:
            session, hidden = coding_session(server, work)
            detail.update(folder=None if hidden else work['cwd'], mode=job['payload']['mode'])
            reply = None if session is None else server.sessions.last_text(session.session_id) if work['state'] in OPEN else reply
        if job and job['run_id'] in (job['payload'] or {}).get('unsaid', ()): reply = None  # it may repeat words since taken back
        if reply:
            detail['result'] = reply[:RESULT_CHARS]
            if len(reply) > RESULT_CHARS: detail['result_truncated'] = True
        if len(files) > RESULT_FILES: detail['files_omitted'] = len(files) - RESULT_FILES
        return {**self._public(work), **{key: value for key, value in detail.items() if value},
                'files': [file['absolute_path'] for file in files[:RESULT_FILES]]}
