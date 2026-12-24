from datetime import datetime
import json
import time

from brain.persona import called, localized, render_brief_persona
from character.binding import bound, effective, motion_service_available
from character_agent import turn_context
from character_agent.engine import DEFAULT_MODEL, account, finished_attrs
from character_agent.harness.registry import native_web
from character_agent.runtime import PersonalAgentRuntime
from character_agent.services.interactions import QuestionTurn, asked_text, said_before
from character_agent.services.jobs import JobStore
from infra import paths, plugins
from infra.localtime import local_time
from traces.trace_store import TURN_TRACE, new_span_id

ADDED_NOTE = ("The user has just said this about the work you are doing, and knows that you have it. Change the work as it asks, "
              "then go on.\n\n")
JOB_FAILURE_REASONS = frozenset({'auth_expired', 'credentials_rejected', 'rate_limited', 'quota_exhausted', 'native_login_required'})


class JobRunner:
    def __init__(self, controller):
        self.controller, self.server, self.state_dir = controller, controller.server, controller.state_dir
        self.settings, self.engine, self.store = controller.settings, controller.engine, controller.store
        self.tools, self.interactions = controller.tools, controller.interactions
        self._lock = controller._lock

    def recover(self):
        server, memory = self.server, self.server.memory
        if self.controller.jobs:
            started = self.controller.jobs.store.clock()
            if memory.setting('results_told_from') is None:  # an earlier version kept no mark of what it had told
                memory.set_setting('results_told_from', repr(started))
            self._recover_jobs()
            with self.store.lock:
                runs = [row[0] for row in self.store.db.execute(
                    "SELECT run_id FROM character_runs WHERE task_id IS NOT NULL AND delivery_eligible=1 "
                    "AND delivery_revoked=0 AND state IN ('completed','failed') AND ended_at>=? ORDER BY started_at",
                    (float(memory.setting('personal_agent_started_at') or 0),))]
            with memory.lock:
                delivered = {row[0] for row in memory.db.execute('SELECT run_id FROM personal_deliveries')}
            for ident in runs:
                if ident not in delivered: self.controller.deliveries.produce(ident)
            memory.set_setting('personal_agent_started_at', repr(started))
            off = memory.setting('personal_agent_off_at')
            if off is not None:
                server.schedules_store().skip_missed(float(off))
                memory.set_setting('personal_agent_off_at', None)
        else:
            store = JobStore(memory)
            if memory.setting('personal_agent_off_at') is None:
                memory.set_setting('personal_agent_off_at', repr(server.clock()))
            reason = 'process_restarted' if plugins.switched('personal_agent') else 'plugin_off'
            started = memory.setting('personal_agent_started_at')
            if reason == 'plugin_off' and started is not None:
                store.retag_last_shutdown('plugin_off', since=float(started))
            for job in store.list(states=('running',), limit=None):
                self._recover_job(job, store, reason)

    def _job_event(self, event):
        job = self.controller.jobs.store.get(event['job_id'], private=True)
        payload = (job or {}).get('payload') or {}
        if event['state'] == 'succeeded' and job and job['state'] == 'succeeded' and \
                any(word['unread'] for word in payload.get('added', ())):
            if self.controller.jobs.stopped.is_set(): raise RuntimeError('scheduler_closed')  # the event comes again at the next start
            try: return self.resume_job(job['job_id'])
            except ValueError as refused:  # it cannot go on: what it did is told as its end
                if str(refused) == 'plugin_off': raise  # the event comes again once tasks are on
        self.server.feed.publish('background_job', {**event, 'source':'task_notice', 'not_user_authorization':True,
            'run_id':job['run_id'] if job else None, 'conversation_id':job['conversation_id'] if job else None,
            'character_id':payload.get('character_id'), 'parent_run_id':payload.get('source_run_id')})
        kind = {'succeeded': 'job_done', 'failed': 'job_failed'}.get(event['state'])
        if kind and self.server.behavior is not None:
            self.server.behavior.event(kind)
        if job:
            self.controller.deliveries.produce(job['run_id'])
            if job['state'] in ('succeeded', 'failed', 'cancelled'):
                self.interactions.retire_questions(job['job_id'])
        if self.server.live.active():
            self.server.live.job_updated(event['job_id'], event['state'])
        if payload.get('source_run_id'):
            self._settle_background_parent(payload['source_run_id'])

    def _settle_background_parent(self, run_id):
        run = self.store.get(run_id)
        if not run or run['state'] != 'completed' or not run.get('task_id') or not isinstance(run.get('result'), dict): return
        ids = run['result'].get('background_jobs', [])
        if not ids: return
        jobs = [self.controller.jobs.store.get(i) for i in ids]
        if any(not j or j['state'] in ('running', 'queued', 'waiting_user') for j in jobs): return
        with self._lock:
            task = self.server.tasks.get(run['task_id'])
            if not task or task['state'] != 'running': return
            if all(j['state'] == 'cancelled' for j in jobs):
                self.server.tasks.transition(task['task_id'], 'cancelled', result={'reason': 'background_work_cancelled', 'background_jobs': ids})
                return
            failed = any(j['state'] in ('failed', 'cancelled', 'interrupted') for j in jobs)
            self.server.tasks.transition(task['task_id'], 'failed' if failed else 'succeeded',
                result={'reason': 'background_work_returned', 'background_jobs': ids,
                    'child_states': {j['job_id']: j['state'] for j in jobs}})
        self.controller.deliveries.produce(run_id)

    def _recover_job(self, job, store=None, reason='process_restarted'):
        store = store or self.controller.jobs.store
        run = self.store.get(job['run_id'])
        task = self.server.tasks.get(run['task_id']) if run and run.get('task_id') else None
        if run and run['state'] == 'completed' and task:
            store.settle(job['job_id'], task['state'] if task['state'] in ('succeeded', 'failed') else 'interrupted',
                {'task_id': task['task_id'], 'recovered': True, 'validation': task['result']}, expected_run_id=job['run_id'])
        else:
            if task and task['state'] == 'running':
                self.server.tasks.transition(task['task_id'], 'interrupted')
            store.settle(job['job_id'], 'interrupted', {'reason': reason}, expected_run_id=job['run_id'])

    def _recover_jobs(self):
        for job in self.controller.jobs.store.list(states=('running',), limit=None):
            self._recover_job(job)
        if self.controller.jobs.store.list(states=('queued',), limit=1): self.controller.jobs.start()
        self.controller.jobs.publish()
        for parent_id in self.controller.jobs.store.source_parents():
            self._settle_background_parent(parent_id)

    def adopt_task(self, task_id, user_request, instruction, *, source_run_id=None, **submit):
        task = self.server.tasks.get(task_id)
        checkpoint = self.store.load_checkpoint(task_id=task_id)
        run = self.store.get(checkpoint['run_id']) if checkpoint else None
        if task is None or task['target'] != 'character' or run and run['character_id'] != (submit.get('character_id') or self.server.character):
            raise ValueError('unknown_task')
        if run is None or run['run_id'] == source_run_id: raise ValueError('checkpoint_missing')
        return self.controller.submit_job(task['title'][:200], user_request, instruction, checkpoint['scope_id'],
                               source_run_id=source_run_id, resume_run_id=run['run_id'], **submit)

    def _execute_job(self, job, cancel):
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
        config, cid = p['config'], p['character_id']
        try:
            config = self.engine.background(self.settings.of_job(config))
        except ValueError as refused:  # the engine or its connection changed while the job was queued
            return {'job_state': 'failed', 'run_id': job['run_id'], 'error': str(refused), 'reason': None}
        current = lambda: not cancel.is_set() and not s.closing and s.consent.snapshot()[1] == p['consent_epoch'] \
            and self.controller.jobs.store.get(job['job_id']) is not None
        card, motion = bound(s.characters.load_card(cid), effective(s, cid),
                             service_available=motion_service_available(s))
        setting = self.settings.snapshot()['reply_language']
        card = called(localized(card, self.controller.reply_language.current(setting)), s.memory.title())
        system = render_brief_persona(card) + '\n' + turn_context.RULES
        system += ('\nBackground job: the user handed you this work and reads your result directly, so write one that stands on its own, '
                   'without speech, intent or motion markers. The assignment in the material is the main session\'s plan; where it '
                   'conflicts with the user\'s latest request, follow the user.')
        scope = self.controller.workspace.get_scope(p['scope_id']) if p['scope_id'] else None
        # Without a folder of the user's its harness's own tools work in an empty one, so reading the user's files asks first.
        private = scope is None or scope['kind'] == 'output'
        if private:
            system += ('\nThis job has no folder of the user\'s. Reading or changing the user\'s files, or running a command, asks the user '
                       'first.')
        else:
            system += ('\nAuthorized material, to read with your own file tools as needed: '
                       + s.egress.observed(', '.join([f['path'] for f in scope.get('files', [])] + [r['path'] + '/' for r in scope['roots']])) + '.')
        system += ('\nFiles it must produce go to the app\'s own folder through artifact_write, which needs no approval; when you write any, '
                   'the first sentence names that folder and the files. Without files to write, deliver text in the result.')
        if setting != 'harness':
            system += '\n' + turn_context.SYSTEM_RULE
        context = {'local_time': local_time(datetime.now().astimezone()), 'background_assignment': s.egress.user_text(p['instruction'])}
        try:
            turns = None if p.get('words_only') else \
                s.history.conversations.turns(job['conversation_id'], limit=6, model=True)['turns']
        except ValueError:  # deleted, or a job of no conversation
            turns = None
        if turns is not None:
            context['recent_conversation'] = [{'user': s.egress.user_text(turn['user_text']), 'reply': s.egress.observed(turn['reply'])}
                                              for turn in turns]
        previous = job['previous_run_id'] or p.get('resume_run_id')
        # A run that read words since taken back may repeat them in what it said.
        if previous not in p.get('unsaid', ()) and (last := self.store.answer(previous)):
            context['what_you_handed_in_last'] = s.egress.observed(last)
        knowledge = self.controller.knowledge(character_id=cid)
        runtime = PersonalAgentRuntime(paths.character_agent(self.state_dir),
            lambda definitions, own_tools: self.engine._session_factory(definitions, config, job['run_id'],
                                                                 private_workspace=private),
            self.controller.workspace, tasks=s.tasks, backend=config['backend'], model=self.engine._model(config),
            event_sink=lambda event: self.controller._event(event, work_kind='background', job_id=job['job_id']),
            run_store=self.store, tools=self.tools, effort=config['effort'], egress=s.egress)
        offer = runtime.offer('background', knowledge,
            QuestionTurn(self.interactions, config['interactive_tools'], job["run_id"], cid, p["user_request"], p["scope_id"],
                         job["job_id"]),
            self.controller._web_turn(config['web_access'], native_web(config), job['run_id'], current, s.egress,
                                      # Of a job a chat turn started: the user's words there. A schedule's may be hers.
                                      said=p['user_request'] if p['source_run_id'] else ''))
        with self._lock: self.controller._background_runtimes[job['run_id']] = (job['job_id'], runtime)
        span, started = new_span_id(), time.monotonic()
        s._step(trace, "model.started", span, attrs={"model": runtime.model or DEFAULT_MODEL, "call": "character_agent", "kernel": config["backend"]})
        try:
            resume_id = job['previous_run_id']
            if not resume_id or not self.store.load_checkpoint(run_id=resume_id):
                resume_id = p.get('resume_run_id')
            answer = runtime.run(run_id=job['run_id'], text=s.egress.user_text(p['user_request']), system_prompt=system,
                history=[], context=json.dumps(context,ensure_ascii=False),
                before_input=self.controller.reply_language.tag(setting), language=s.word_language(),
                character_id=cid, generation=job['generation'], conversation_id=job['conversation_id'], scope_id=p['scope_id'], cancelled=cancel, is_current=current,
                expected_outputs=p.get('expected_outputs'), resume_run_id=None if p.get('start_fresh') else resume_id,
                knowledge=knowledge, offer=offer,
                on_first_token=lambda: s._step(trace, "model.first_token", span),
                on_tool=lambda *event: s._trace_tool(trace, *event))
            s._step(trace, "model.finished", span, status="failed" if answer.error else "ok",
                    duration_ms=round((time.monotonic() - started) * 1000), attrs=finished_attrs(answer, *account(config)))
            status = 'cancelled' if not current() else 'failed' if answer.error else 'completed'
            s._step(trace, "model.usage", span, attrs=self.controller.engine.meter(
                'background_job', config, answer.model, status, answer.usage, answer.cost_usd, round((time.monotonic() - started) * 1000)))
            task = s.tasks.get(answer.task_id) if answer.task_id else None
            run = self.store.get(job['run_id']) or {}
            failure = (run.get('result') or {}).get('failure') or {} if answer.error else {}
            return {'job_state': 'cancelled' if not current() else 'waiting_user' if run.get('state') == 'waiting_user' else 'failed' if answer.error else task['state'] if task else 'succeeded',
                    'run_id': job['run_id'], 'task_id': answer.task_id, 'reply': answer.text,
                    'error': answer.error, 'reason': failure.get('code') if failure.get('code') in JOB_FAILURE_REASONS else None,
                    'validation': answer.result}
        finally:
            runtime.close()
            with self._lock: self.controller._background_runtimes.pop(job['run_id'], None)

    def send(self, ident, said, meant='', *, said_in=None):
        """The user's word into a job, whatever it does now; what became of it is a key of services.work.SENT."""
        jobs, words = self.controller.jobs, '\n'.join(filter(None, (said, meant)))
        if jobs is None: raise ValueError('plugin_off')
        run_id = jobs.store.get(ident)['run_id']
        question = next((row for row in self.interactions.list() if row['run_id'] == run_id), None)
        state, word_id = jobs.store.add(ident, run_id, said, meant, said_in)
        if state is None:
            if question: meant = '\n'.join(filter(None, (meant, said_before(question), asked_text(question))))
            self.resume_job(ident, text=said, meant=meant, said_in=said_in, use_current_backend=question is not None)
            return 'answered' if question else 'resumed'
        if state == 'queued': return 'joined'
        taken = []

        def settled(accepted, code):  # again, with False, when the run drops a word it had accepted
            jobs.store.mark_read(run_id, word_id, accepted)
            taken.append(accepted)
        runtime = self.controller._background_runtimes.get(run_id, (None, None))[1]
        if runtime: runtime.steer(ADDED_NOTE + words, settled)
        return 'joined' if taken == [True] else 'later'

    def resume_job(self, ident, *, text='', meant='', said_in=None, use_current_backend=False):
        jobs = self.controller.jobs
        if not self.server.tasks.open: raise ValueError('plugin_off')
        job = jobs.store.get(ident, private=True)
        if job is None: raise ValueError('unknown_job')
        missing_checkpoint = self.store.load_checkpoint(run_id=job['run_id']) is None
        if missing_checkpoint and (self.tools.ledger.effects(job['run_id']) or self.controller.workspace.run_artifacts(job['run_id'])):
            raise ValueError('checkpoint_missing')
        start_fresh = missing_checkpoint and not job['payload'].get('resume_run_id')
        if job['payload']['scope_id']: self.controller.workspace.validate_scope(job['payload']['scope_id'])
        if use_current_backend: self.engine._auto_select()
        config = self.settings.snapshot() if use_current_backend else None
        self.engine.background(self.settings.of_job(config or job['payload']['config']))  # raises when nothing may run it
        epoch = self.server.consent.snapshot()[1]  # sync_privacy would wait for the turn lock, whose holder can wait for publish()
        value = jobs.store.resume(ident, text=text, meant=meant, said_in=said_in, config=config, consent_epoch=epoch, start_fresh=start_fresh)
        # The job goes on without the answers its earlier runs still wait for; a worker may have started its new run already.
        self.interactions.retire_questions(ident, keep_run=value['run_id'])
        jobs.start(); return value
