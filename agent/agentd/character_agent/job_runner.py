from datetime import datetime
import json
import os
import threading
import time
import uuid

from brain import language
from brain.persona import called, localized, render_brief_persona
from character.binding import bound, effective
from character_agent import turn_context
from character_agent.engine import DEFAULT_MODEL, finished_attrs
from character_agent.harness.registry import native_web
from character_agent.harness.transport import unserved
from character_agent.runtime import PersonalAgentRuntime, undone
from character_agent.services.coding_sessions import session_brief
from character_agent.services.interactions import QuestionTurn, asked_text, native_questions, said_before
from character_agent.services.jobs import JobStore, named_files, revisions
from character_agent.services.work_list import changed
from character_agent.services.workspace import home_folder
from infra import paths, plugins
from infra.localtime import local_time
from infra.secrets import ModelError
from sessions.own import MODES, SessionRun
from tool_gateway.policy import UNTIL_ANSWERED
from traces.trace_store import TURN_TRACE, new_span_id

ADDED_NOTE = ("The user has just said this about the work you are doing, and knows that you have it. Change the work as it asks, "
              "then go on.\n\n")
GO_ON = {'zh-Hans': '继续', 'en': 'Continue', 'ja': '続けて'}
CODING_ENDS = {'completed': ('succeeded', None), 'interrupted': ('cancelled', 'interrupted')}  # how a turn ended -> the job's state and why
JOB_FAILURE_REASONS = frozenset({'auth_expired', 'credentials_rejected', 'rate_limited', 'quota_exhausted', 'native_login_required'})


class JobRunner:
    def __init__(self, controller):
        self.controller, self.server, self.state_dir = controller, controller.server, controller.state_dir
        self.settings, self.engine, self.store = controller.settings, controller.engine, controller.store
        self.tools, self.interactions = controller.tools, controller.interactions
        self._lock = controller._lock

    def recover(self):
        memory = self.server.memory
        if self.controller.jobs:
            started = self.controller.jobs.store.clock()
            if memory.setting('results_told_from') is None:  # an earlier version kept no mark of what it had told
                memory.set_setting('results_told_from', repr(started))
            for job in self.controller.jobs.store.list(states=('running',), limit=None):
                self._recover_job(job)
            memory.set_setting('personal_agent_started_at', repr(started))
        else:
            store = JobStore(memory)
            reason = 'process_restarted' if plugins.switched('personal_agent') else 'plugin_off'
            started = memory.setting('personal_agent_started_at')
            if reason == 'plugin_off' and started is not None:
                store.retag_last_shutdown('plugin_off', since=float(started))
            for job in store.list(states=('running',), limit=None):
                self._recover_job(job, store, reason)

    def _job_event(self, event):
        job = self.controller.jobs.store.get(event['job_id'], private=True)
        payload = (job or {}).get('payload') or {}
        if 'from_session' in payload and event['state'] in ('succeeded', 'failed', 'cancelled', 'interrupted'):
            self.server.external_changed(payload['from_session'].split(':', 1))
        if job and event['state'] == job['state'] == 'succeeded' and any(word['unread'] for word in payload.get('added', ())):
            if self.controller.jobs.stopped.is_set(): raise RuntimeError('scheduler_closed')  # the event comes again at the next start
            try: return self.resume_job(job['job_id'])
            except ValueError as refused:  # it cannot go on: what it did is told as its end
                if str(refused) in ('plugin_off', 'deletion_pending'): raise  # replay when work can start
        kind = {'succeeded': 'job_done', 'failed': 'job_failed'}.get(event['state'])
        if kind and self.server.behavior is not None:
            turn = self.server.turn_of(self.server.sessions and self.server.sessions.of_job(event['job_id']))
            result = (job or {}).get('result') or {}
            down = unserved(None, result.get('reply')) if payload.get('engine') else unserved(result.get('error'))
            self.server.behavior.event(kind, turn or event['event_id'], not down)
        if job and job['state'] in ('succeeded', 'failed', 'cancelled'):
            self.interactions.retire_questions(job['job_id'])
        if self.server.live.active():
            self.server.live.job_updated(event['job_id'], event['state'])
        if event['state'] == 'succeeded' and payload.get('engine') and self.server.timed is not None:
            session = self.server.sessions and self.server.sessions.of_job(event['job_id'])
            self.server.timed.happened('session_done', agent=payload['engine'], session_id=session and session.session_id,
                                       project=payload['folder'], dispatched=True)
        changed(self.server, event['job_id'])

    def _recover_job(self, job, store=None, reason='process_restarted'):
        store = store or self.controller.jobs.store
        run = self.store.get(job['run_id'])
        if run and run['state'] == 'completed':
            validation = run['result'] or {}
            reply = '\n\n'.join(filter(None, (*undone(validation, self.server.word_language()), self.store.answer(job['run_id']))))
            store.settle(job['job_id'], 'succeeded', {'recovered': True, 'reply': reply, 'validation': validation},
                         expected_run_id=job['run_id'])
        else:
            store.settle(job['job_id'], 'interrupted', {'reason': reason}, expected_run_id=job['run_id'])

    def start(self):
        """agentd is up: what waited when it ended goes on."""
        JobStore(self.server.memory).consent_from(self.server.consent.snapshot()[1])
        if self.controller.jobs: self.go_on()

    def go_on(self):
        """What waited when agentd ended or her tasks were off: the jobs in line, and the cards of those the user has yet to allow."""
        jobs = self.controller.jobs
        if not jobs.publish() or jobs.store.list(states=('queued',), limit=1): jobs.start()
        for job in jobs.store.list(states=('waiting_user',), limit=None, private=True):
            if not self._allowed(job): self._ask(job)

    def adopt_task(self, work, user_request, instruction, *, source_run_id=None, **submit):
        """A job that goes on with the last turn of a chat's piece of work."""
        checkpoint = self.store.load_checkpoint(task_id=work['id'])
        run = self.store.get(checkpoint['run_id']) if checkpoint else None
        if run and run['character_id'] != (submit.get('character_id') or self.server.character): raise ValueError('unknown_task')
        if run is None or run['run_id'] == source_run_id: raise ValueError('checkpoint_missing')
        return self.controller.submit_job(work['title'][:200], user_request, instruction, checkpoint['scope_id'],
                               source_run_id=source_run_id, resume_run_id=run['run_id'], **submit)

    @staticmethod
    def _allowed(job):
        """Whether its work may have begun: what the user's own Claude Code or Codex does needs their yes to the folder first."""
        payload = job['payload'] or {}
        return not payload.get('engine') or payload['mode'] is not None

    def hand_over(self, title, *, engine, folder, instruction, user_request, mode, changes_files, cwd_from, source_run_id, character_id, shown,
                  from_session=None):
        """A job for the user's own Claude Code or Codex. mode: what the user lets it do in this folder, None to ask them on a card, which
        offers writing first for work that changes_files."""
        jobs, source = self.controller.require_jobs(), self.store.get(source_run_id)
        payload = {'engine': engine, 'folder': folder, 'instruction': instruction, 'user_request': user_request, 'mode': mode,
                   'changes_files': changes_files, 'cwd_from': cwd_from, 'source_run_id': source_run_id, 'character_id': character_id}
        if shown is not None: payload['shown'] = shown
        if from_session is not None: payload['from_session'] = from_session
        job = jobs.store.submit(title[:200], payload, conversation_id=source and source['conversation_id'], source_turn_id=source_run_id,
                                state='waiting_user' if mode is None else 'queued')
        if from_session is not None: self.server.external_changed(from_session.split(':', 1))
        if mode is None: self._ask(jobs.store.get(job['job_id'], private=True))
        else: jobs.start()
        return job

    def _ask(self, job):
        """Opens the card that lets a coding engine into a folder. It stays until the user answers or drop_cards()."""
        jobs, broker, ident, p = self.controller.jobs, self.server.broker, job['job_id'], job['payload']
        card = broker.open('agentd', ident, p['engine'], request_id=ident, kind='dispatch', tool_summary=p['instruction'],
                           window=UNTIL_ANSWERED, dispatch={
                               'target': p['engine'], 'cwd': p['folder'], 'prompt': p['instruction'], 'source': 'agent', 'title': job['title'],
                               'utterance': self.server.egress.without_keys(p['user_request'])[:500], 'cwd_from': p['cwd_from'], 'modes': list(MODES),
                               'once': (home := p['folder'] == home_folder()),
                               'mode': 'workspace_write' if p['changes_files'] else 'read_only',
                               'requested_by': {'run_id': p['source_run_id'], 'conversation_id': job['conversation_id']}})
        self.drop_cards()  # the job may have ended before its card was there

        def answered():
            decision = broker.wait(ident)
            if decision == 'deny':
                jobs.cancel(ident, 'denied', run_id=job['run_id'])
            elif decision == 'allow':
                try:
                    if card.mode and not home: self.controller.workspace.allow_folder(p['folder'], card.mode)
                except (OSError, ValueError) as gone:
                    line = self.server.sessions.text('start_failed', target=p['engine'], error=type(gone).__name__)
                    jobs.store.settle(ident, 'failed', {'reason': 'not_started', 'reply': line}, from_states=('waiting_user',))
                    return jobs.publish()
                if jobs.store.allow(ident, mode=card.mode or 'read_only', once=home or card.mode is None): jobs.start()
        threading.Thread(target=answered, daemon=True).start()

    def drop_cards(self):
        """Closes the cards of work that no longer waits to begin, all of them while her tasks are off."""
        for card in self.server.broker.pending():
            if card['kind'] == 'dispatch' and not (self.controller.takes_work and (
                    self.controller.jobs.store.get(card['request_id']) or {}).get('state') == 'waiting_user'):
                self.server.broker.cancel_session('agentd', card['request_id'])

    def _begin_coding(self, job, cancel):
        """Gives the user's own Claude Code or Codex its next turn of a job; coding_turn_ended() hears its end."""
        ident, p, sessions, store = job['job_id'], job['payload'], self.server.sessions, self.controller.jobs.store
        session = sessions.of_job(ident)
        added = [word for word in p.get('added', ()) if not word.get('sent')]
        words = '\n'.join(filter(None, (part for word in added for part in (word['said'], word['meant']))))
        if first := session is None or not p.get('begun'): words = p['instruction']  # with the words added to it
        words = self.server.egress.without_keys(words or language.localized(GO_ON, self.server.word_language()))
        run = SessionRun(job['run_id'], cancel, first=first, sends=lambda: store.sends(ident, job['run_id']),
                         heard=lambda: store.heard(ident, job['run_id'], {word['id'] for word in added}),
                         asks=lambda questions: self._coding_asks(job, cancel, questions))
        if first and 'from_session' in p:
            try:
                run.brief, run.shared = session_brief(self.server, p['from_session'])
            except (ValueError, OSError):
                return {'job_state': 'failed', 'reason': 'source_unavailable', 'reply': sessions.text('source_unavailable')}
        if session is None:
            sessions.create(p['engine'], p['folder'], words, title=job['title'], origin=ident, mode=p['mode'], run=run)
        elif (refused := sessions.message(session.session_id, words, run)) in ('unknown', 'archived'):
            raise RuntimeError(refused)

    def _coding_asks(self, job, cancel, questions):
        """Puts a question of the user's own Codex on a card, whose answer goes on with the job. False: it gets none."""
        if not self.settings.snapshot()['interactive_tools']: return False
        try:
            self.interactions.ask(job['run_id'], native_questions(questions), valid=lambda: not cancel.is_set(), character_id=job['payload']['character_id'],
                                  user_text=job['payload']['user_request'], job_id=job['job_id'], conversation_id=job['conversation_id'])
        except ValueError as asked:
            return str(asked) == 'interaction_pending'

    def coding_turn_ended(self, session, run_id, status, text, reason):
        state, why = CODING_ENDS.get(status, ('failed', reason))
        if self.controller.jobs: self.controller.jobs.ended(session.origin, run_id, state, {'reply': text or '', 'reason': why})

    def _may_go_on(self, job):
        """Raises when the user's own Claude Code or Codex may not take the job up again."""
        p, session = job['payload'], self.server.sessions.of_job(job['job_id'])
        if not self._allowed(job): raise ValueError('not_started')
        if session is not None and session.archived: raise ValueError('archived')
        if not p.get('once'): self.may_work_in(p['folder'], p['mode'])

    def may_work_in(self, folder, mode):
        """Raises when a coding engine she handed work to may not go on in folder."""
        self.controller.require_jobs()
        if not self.lets_work_in(folder, mode): raise ValueError('scope_revoked')

    def lets_work_in(self, folder, mode):
        """Whether the user's lasting yes to folder, or to one around it, lets a coding engine work there in this mode."""
        scope = self.controller.workspace.folder_scope(folder, moded=True)
        return (scope and scope['mode']) in (mode, 'workspace_write')

    def _execute_job(self, job, cancel):
        if job['payload'].get('engine'): return self._begin_coding(job, cancel)
        server = self.server
        started = time.monotonic()
        trace = server._open_trace(job['run_id'], job['generation'], 'background', '', remember=False, detached=True)
        traced = TURN_TRACE.set(trace['trace_id'])
        result = {}
        error = None
        try:
            result = self._run_job(job, cancel, trace)
            error = result.get('error')
            return result
        except Exception as exc:
            error = exc
            raise
        finally:
            run = self.store.get(job['run_id'])
            state = run['state'] if run and run['state'] != 'running' else 'cancelled' if cancel.is_set() else 'failed'
            server._turn_settled(trace, state, started, error, result.get('job_state'),
                                 detail=((run or {}).get('result') or {}).get('failure', {}).get('detail'))
            TURN_TRACE.reset(traced)

    def _run_job(self, job, cancel, trace):
        s, p = self.server, job['payload']
        try:
            config = self.engine.background(self.settings.of_job(p['config']))
        except ModelError as error:
            return {'job_state': 'failed', 'error': str(error)}
        cid = p['character_id']
        store = self.controller.jobs.store

        def current():
            return not cancel.is_set() and s.consent.snapshot()[1] == p['consent_epoch']

        def requested_files():
            latest = store.by_run(job['run_id'], private=True)
            if latest is None:
                cancel.set()
                return ()
            return named_files(latest['payload'])

        card, _ = bound(s.characters.load_card(cid), effective(s, cid))
        setting = self.settings.snapshot()['reply_language']
        card = called(localized(card, self.controller.reply_language.current(setting)), s.memory.title())
        system = render_brief_persona(card) + '\n' + turn_context.rules(
            config['backend'], self.engine.approval_in_force(config['backend'], config['approval_mode']), s.privacy_config)
        system += ('\nBackground job: the user handed you this work and reads your result directly, so write one that stands on its own, '
                   'without speech, intent or motion markers.\nLook before you ask. Before your first tool call tell the user in one or two sentences what you will '
                   'make and the guess that would change it most if wrong; leave this out when nothing was guessed. Then go on at once. Ask only when '
                   'different answers give different work and a wrong guess costs more than the wait: then ask for that one thing alone, in one short '
                   'question, before you make anything. Every other gap you fill with a usual choice and name in the result, and what you can look up is '
                   'no question. When the work is long, first finish a small part of it that the user can judge, and go on without waiting.')
        scope = self.controller.workspace.get_scope(p['scope_id'])
        # Without a folder of the user's its harness's own tools work in the one its files are handed over from.
        own = self.controller.workspace.output_folder(p['scope_id'], job['run_id'])
        folder = own if scope['kind'] == 'output' else None
        if folder:
            system += ('\nThis job has no folder of the user\'s; its own tools start in an empty one of the app\'s. '
                       'Each file left in it is handed to the user, so remove drafts.')
        else:
            system += ('\nAuthorized material, to read with your own file tools as needed: '
                       + s.egress.observed(', '.join([f['path'] for f in scope.get('files', [])] + [r['path'] + '/' for r in scope['roots']])) + '.')
            if config['backend'] == 'claude':  # which loads them only of a project whose hooks it also runs, without a card
                rules = [os.path.join(folder, 'CLAUDE.md') for folder in (self.settings.workspace(), *(r['path'] for r in scope['roots']))]
                if rules := [path for path in rules if os.path.isfile(path)]:
                    system += '\nRead these first, they say how to work there: ' + s.egress.observed(', '.join(rules)) + '.'
        system += (f'\nWrite files where the user asked. With no place named, they go to the app\'s own folder, {own} (create it if it is missing); '
                   'for a text file there, artifact_write keeps the version before, so that the user can go back to it. When you write files, '
                   'the first sentence names them and their folder. Without files to write, deliver text in the result.')
        if setting != 'harness':
            system += '\n' + turn_context.SYSTEM_RULE
        context = {'local_time': local_time(datetime.now().astimezone())}
        request = p.get('original_request', p['user_request'])
        task = ''
        if p['instruction'] and p['instruction'] != request:
            task = ('<background_assignment>\n' + p['instruction'] + '\n</background_assignment>\nThe block above is your task, as the main session wrote '
                    'it down. The user\'s own words follow; where the two differ, follow the user.\n')
        words_only = p.get('words_only', False)
        conversation = None if words_only else job['conversation_id']
        try:
            turns = s.history.conversations.turns(conversation, limit=6, model=True)['turns'] if conversation else None
        except ValueError:  # conversation deleted
            turns = None
        if turns is not None:
            given = {job['source_turn_id'], *(word['run_id'] for word in p.get('added', ()))} - {None}
            context['recent_conversation'] = [{'user': '' if turn['turn_id'] in given else turn['user_text'], 'reply': s.egress.observed(turn['reply'])}
                                              for turn in turns]
        previous = job['previous_run_id'] or p.get('resume_run_id')
        # A run that read words since taken back may repeat them in what it said.
        if previous not in p.get('unsaid', ()) and (last := self.store.answer(previous)):
            context['what_you_handed_in_last'] = s.egress.observed(last)
        knowledge = self.controller.knowledge(character_id=cid, words_only=words_only)
        config['_awaits_agents'] = True
        runtime = PersonalAgentRuntime(paths.character_agent(self.state_dir),
            lambda definitions, own_tools: self.engine._session_factory(definitions, config, job['run_id'], folder=folder),
            self.controller.workspace, backend=config['backend'], model=self.engine._model(config),
            event_sink=lambda event: self.controller._event(event, work_kind='background', job_id=job['job_id']),
            run_store=self.store, tools=self.tools, egress=s.egress, own_folder=None if folder else self.settings.workspace)
        offer = runtime.offer('background', knowledge,
            QuestionTurn(self.interactions, config['interactive_tools'], job["run_id"], cid, p["user_request"], p["scope_id"],
                         job["job_id"]),
            self.controller._web_turn(config['web_access'], native_web(config), job['run_id'], conversation, current, s.egress,
                                      engine=config['backend'], said='\n'.join(p['users_words'])))
        # Before the instructions read a memory: forget_facts() finds the work that has one here.
        with self._lock: self.controller._background_runtimes[job['run_id']] = (knowledge, runtime)
        span, started = new_span_id(), time.monotonic()
        s._step(trace, "model.started", span, attrs={"model": runtime.model or DEFAULT_MODEL, "call": "character_agent", "kernel": config["backend"]})
        try:
            if known := knowledge.known():
                system += '\n' + known
            resume_id = job['previous_run_id']
            checkpoint = resume_id and self.store.load_checkpoint(run_id=resume_id)
            if not checkpoint:
                resume_id = p.get('resume_run_id')
            if checkpoint and checkpoint['goal'] == request:
                request = "Continue the user's request in the checkpoint goal."
            request += revisions(p.get('added', ()))
            answer = runtime.run(run_id=job['run_id'], text=request, system_prompt=system,
                history=[], context=json.dumps(context,ensure_ascii=False),
                before_input='\n'.join(filter(None, (self.controller.reply_language.tag(setting), task))), language=s.word_language(),
                character_id=cid, generation=job['generation'], conversation_id=job['conversation_id'], scope_id=p['scope_id'], cancelled=cancel, is_current=current,
                resume_run_id=resume_id,
                named_files=requested_files,
                knowledge=knowledge, offer=offer,
                on_first_token=lambda: s._step(trace, "model.first_token", span),
                on_tool=lambda *event: s._trace_tool(trace, *event))
            status = 'cancelled' if not current() else 'failed' if answer.error else 'completed'
            duration_ms = round((time.monotonic() - started) * 1000)
            s._step(trace, "model.finished", span, status="ok" if status == "completed" else status,
                    duration_ms=duration_ms, attrs=finished_attrs(answer, *self.engine.account(config)))
            s._step(trace, "model.usage", span, attrs=self.engine.meter(
                'background_job', config, answer.model, status, answer.usage, answer.cost_usd, duration_ms))
            run = self.store.get(job['run_id']) or {}
            failure = (run.get('result') or {}).get('failure') or {} if answer.error else {}
            reply = answer.text
            if run.get('state') == 'completed' and (last := self.store.answer(job['run_id'])):
                reply = '\n\n'.join([*undone(answer.result or {}, s.word_language()), last])
            return {'job_state': 'cancelled' if not current() else 'waiting_user' if run.get('state') == 'waiting_user' else 'failed' if answer.error else 'succeeded',
                    'run_id': job['run_id'], 'reply': reply,
                    'error': answer.error, 'reason': failure.get('code') if failure.get('code') in JOB_FAILURE_REASONS else None,
                    'validation': answer.result}
        finally:
            runtime.close()
            with self._lock: self.controller._background_runtimes.pop(job['run_id'], None)

    def join_chat(self, run_ids, words):
        """The user's words into a task's chat turn under way."""
        runtime = self.controller.runtime
        with runtime._lock if runtime else self._lock:
            under_way = runtime and runtime.active and runtime.active.run_id in run_ids and runtime.active.run_id
        # With a turn_id the run ends only once the model has read the words, also those its engine did not take.
        if under_way and runtime.steer(ADDED_NOTE + words, lambda *_: None, run_id=under_way, turn_id=uuid.uuid4().hex) is not None: return 'joined'
        raise ValueError('character_busy')

    def send(self, ident, said, meant='', *, said_in=None, shown=None, files=None):
        """The user's word into a job, whatever it does now; what became of it is a key of services.work.SENT."""
        jobs, words = self.controller.jobs, '\n'.join(filter(None, (said, meant)))
        if jobs is None: raise ValueError('plugin_off')
        run_id = jobs.store.get(ident)['run_id']
        question = next((row for row in self.interactions.list() if row['run_id'] == run_id), None)
        state, word_id = jobs.store.add(ident, run_id, said, meant, said_in, shown, files)
        if state is None:
            if question: meant = '\n'.join(filter(None, (meant, said_before(question), asked_text(question))))
            self.resume_job(ident, text=said, meant=meant, said_in=said_in, shown=shown, files=files)
            return 'answered' if question else 'resumed'
        if state == 'queued': return 'joined'
        taken = []

        def settled(accepted, code):  # again, with False, when the run drops a word it had accepted
            jobs.store.mark_read(run_id, word_id, accepted)
            taken.append(accepted)
        runtime = self.controller._background_runtimes.get(run_id, (None, None))[1]
        session = self.server.sessions and self.server.sessions.of_job(ident)
        if runtime: runtime.steer(ADDED_NOTE + words, settled)
        elif session and self.server.sessions.steer(session, self.server.egress.without_keys(words),
                                                    lambda: jobs.store.heard(ident, run_id, {word_id})):
            settled(True, None)
        return 'joined' if taken == [True] else 'later'

    def resume_job(self, ident, *, text='', meant='', said_in=None, shown=None, files=None):
        """The job goes on, on the engine set now."""
        jobs = self.controller.require_jobs()
        job = jobs.store.get(ident, private=True)
        if job is None: raise ValueError('unknown_job')
        if (job['payload'] or {}).get('engine'):
            self._may_go_on(job)
            value = jobs.store.resume(ident, text=text, meant=meant, said_in=said_in, shown=shown)
            self.interactions.retire_questions(ident, keep_run=value['run_id'])
            jobs.start(); return value
        missing_checkpoint = self.store.load_checkpoint(run_id=job['run_id']) is None
        if missing_checkpoint and (self.tools.ledger.effects(job['run_id']) or self.controller.workspace.run_artifacts(job['run_id'])):
            raise ValueError('checkpoint_missing')
        if job['payload']['scope_id']: self.controller.workspace.validate_scope(job['payload']['scope_id'])
        self.engine._auto_select()
        config = self.settings.snapshot()
        epoch = self.server.consent.snapshot()[1]  # sync_privacy would wait for the turn lock, whose holder can wait for publish()
        value = jobs.store.resume(ident, text=text, meant=meant, said_in=said_in, shown=shown, files=files,
                                  config=config, consent_epoch=epoch)
        # The job goes on without the answers its earlier runs still wait for; a worker may have started its new run already.
        self.interactions.retire_questions(ident, keep_run=value['run_id'])
        jobs.start(); return value
