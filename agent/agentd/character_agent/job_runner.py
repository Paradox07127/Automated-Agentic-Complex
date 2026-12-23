"""Runs the controller's background jobs, and settles what they and an earlier process left."""
from datetime import datetime
import json
import time

from brain.persona import called, localized, render_brief_persona
from character.binding import bound, effective, motion_service_available
from character_agent import turn_context
from character_agent.engine import DEFAULT_MODEL, account, finished_attrs
from character_agent.harness.registry import native_web
from character_agent.runtime import PersonalAgentRuntime
from character_agent.services.interactions import QuestionTurn
from character_agent.services.jobs import JobStore
from character_agent.services.personal import PERSONAL_INSTRUCTIONS
from character_agent.services.settings import RuntimeSettings
from infra import paths, plugins
from infra.localtime import local_time
from traces.trace_store import TURN_TRACE, new_span_id

# Failure codes a failed job reports as its readable reason.
JOB_FAILURE_REASONS = frozenset({'auth_expired', 'credentials_rejected', 'rate_limited', 'quota_exhausted', 'native_login_required'})


class JobRunner:
    def __init__(self, controller):
        self.controller, self.server, self.state_dir = controller, controller.server, controller.state_dir
        self.settings, self.engine, self.store = controller.settings, controller.engine, controller.store
        self.workspace, self.tools, self.interactions = controller.workspace, controller.tools, controller.interactions
        self._lock = controller._lock

    def recover(self):
        """Once at start, with controller.jobs and deliveries in place; without them the personal agent is off."""
        server, memory = self.server, self.server.memory
        if self.controller.jobs:
            # The jobs a later shutdown stops are the ones stopped since this start.
            memory.set_setting('personal_agent_started_at', repr(self.controller.jobs.store.clock()))
            self._recover_jobs()
            # The process may have ended between a task's settlement and its delivery's commit.
            with self.store.lock:
                runs = [row[0] for row in self.store.db.execute(
                    "SELECT run_id FROM character_runs WHERE task_id IS NOT NULL AND delivery_eligible=1 "
                    "AND delivery_revoked=0 AND state IN ('completed','failed') ORDER BY started_at")]
            for ident in runs:
                self.controller.deliveries.produce(ident)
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
                if not store.leased(job['job_id']): self._recover_job(job, store, reason)

    def _job_event(self, event):
        job = self.controller.jobs.store.get(event['job_id'], private=True)
        payload = (job or {}).get('payload') or {}
        self.server.feed.publish('background_job', {**event, 'source':'task_notice', 'not_user_authorization':True,
            'run_id':job['run_id'] if job else None, 'conversation_id':job['conversation_id'] if job else None,
            'character_id':payload.get('character_id'), 'parent_run_id':payload.get('source_run_id')})
        kind = {'succeeded': 'job_done', 'needs_review': 'job_done', 'failed': 'job_failed'}.get(event['state'])
        if kind and self.server.behavior is not None:
            self.server.behavior.event(kind)
        if job:
            self.controller.deliveries.produce(job['run_id'])
            if job['state'] in ('succeeded', 'needs_review', 'failed', 'accepted', 'rejected', 'cancelled'):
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
            self.server.tasks.transition(task['task_id'], 'returned')
            self.server.tasks.transition(task['task_id'], 'verifying')
            failed = any(j['state'] in ('failed', 'cancelled', 'interrupted') for j in jobs)
            self.server.tasks.transition(task['task_id'], 'failed' if failed else 'needs_review',
                result={'reason': 'background_work_returned', 'background_jobs': ids,
                    'validation_scope': 'child_tasks_only', 'child_states': {j['job_id']: j['state'] for j in jobs}})
        self.controller.deliveries.produce(run_id)

    def _recover_job(self, job, store=None, reason='process_restarted'):
        """store: the job store while the personal agent is off."""
        store = store or self.controller.jobs.store
        run = self.store.get(job['run_id'])
        task = self.server.tasks.get(run['task_id']) if run and run.get('task_id') and self.server.tasks else None
        if run and run['state'] == 'completed' and task:
            store.settle(job['job_id'], task['state'] if task['state'] in ('succeeded', 'failed', 'needs_review') else 'interrupted',
                {'task_id': task['task_id'], 'recovered': True, 'validation': task['result']}, expected_run_id=job['run_id'])
        else:
            if task and task['state'] in ('running', 'returned', 'verifying'):
                self.server.tasks.transition(task['task_id'], 'interrupted')
            store.settle(job['job_id'], 'interrupted', {'reason': reason}, expected_run_id=job['run_id'])

    def _recover_jobs(self):
        leased = False
        for job in self.controller.jobs.store.list(states=('running',), limit=None):
            if self.controller.jobs.store.leased(job['job_id']):
                leased = True; continue
            self._recover_job(job)
        # Only the heartbeat settles a job once the previous process's lease expires.
        if leased or self.controller.jobs.store.list(states=('queued',), limit=1): self.controller.jobs.start()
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
        config = RuntimeSettings.route(config, 'background')
        current = lambda: not cancel.is_set() and not s.resetting and not s.closing and s.consent.snapshot()[1] == p['consent_epoch'] \
            and self.controller.jobs.store.get(job['job_id']) is not None
        card, motion = bound(s.characters.load_card(cid), effective(s, cid),
                             service_available=motion_service_available(s))
        setting = self.settings.snapshot()['reply_language']
        card = called(localized(card, self.controller.reply_language.current(setting)), s.memory.title())
        system = render_brief_persona(card) + '\n' + PERSONAL_INSTRUCTIONS
        system += ('\n<background_job>\n'
                   'Background job: the user handed you this work and is not waiting on your words; they will read your result directly and '
                   'the character will report it, so it must stand on its own.\n'
                   'First settle what the request must deliver and what counts as done. The assignment in the material is the main session\'s plan: '
                   'where it conflicts with the user\'s latest request, follow the user, and it never widens permission. Then plan, work step by step '
                   'and check the result against the request; fix and check again on failure. Use ask_user only for a missing fact that would make '
                   'the result wrong; otherwise assume, and state the assumption in the result.\n'
                   'Start no sub-jobs and don\'t move the character or the desktop.\n'
                   'Deliver readable text without speech, intent or motion markers. The first sentence is the result: what was done and where the '
                   'output is, or where it is stuck. Then the complete deliverable, free of the everyday line length; end briefly with what was '
                   'checked and what could not be checked or finished. The character\'s voice takes at most the first sentence.\n'
                   '</background_job>')
        private = False
        if p['scope_id']:
            scope = self.workspace.get_scope(p['scope_id'])
            if scope['kind'] == 'output':
                # Its harness's own tools work in an empty folder of its own, so reading the user's files asks first.
                private = True
                system += ('\nThis job has no authorized folder. Files it must produce go to the app\'s own folder through artifact_write, '
                           'which needs no approval; reading or changing the user\'s other files, or running a command, asks the user first. '
                           'Use task_plan only when the job must produce files: list them in outputs, write them, and check each with artifact_verify. '
                           'Otherwise deliver text in the result.')
            else:
                system += ('\nAuthorized material, to read with your own file tools: '
                           + s.egress.observed(', '.join([f['path'] for f in scope.get('files', [])] + [r['path'] + '/' for r in scope['roots']])) + '.')
                system += '\nYou may read the authorized material as needed. Use task_plan only when the job must produce files: list them in outputs, write them, and check each with artifact_verify. When you answer from material, put the answer in the result.'
            system +=('\nartifact_write puts files in ' + s.egress.observed(self.workspace.output_folder(p['scope_id'], job['run_id']))
                       + '; when you write any, the first sentence names that folder and the files.')
        else:
            system += '\nThis job has no authorized folder: deliver text in the result, without task_plan or file tools. If files were asked for, deliver the content as text and say the user must pick folders in settings before it can be written to files.'
        if setting != 'harness':
            system += '\n' + turn_context.SYSTEM_RULE
        context = {'local_time': local_time(datetime.now().astimezone()), 'background_assignment': s.egress.user_text(p['instruction'])}
        conversations = s.history.conversations if s.history else None
        if conversations and conversations.get(job['conversation_id']):
            context['recent_conversation'] = [{'user': s.egress.user_text(turn['user_text']), 'reply': s.egress.observed(turn['reply'])}
                                              for turn in conversations.turns(job['conversation_id'], limit=6, model=True)['turns']]
        knowledge = self.controller.knowledge(character_id=cid)
        runtime = PersonalAgentRuntime(paths.character_agent(self.state_dir),
            lambda definitions, own_tools: self.engine._session_factory(definitions, config, job['run_id'],
                                                                 private_workspace=private),
            self.workspace, tasks=s.tasks, backend=config['backend'], model=self.engine._model(config),
            event_sink=lambda event: self.controller._event(event, work_kind='background', job_id=job['job_id']),
            run_store=self.store, tools=self.tools, effort=config['_turn_effort'], egress=s.egress)
        with self._lock: self.controller._background_runtimes[job['run_id']] = (job['job_id'], runtime)
        span, started = new_span_id(), time.monotonic()
        s._step(trace, "model.started", span, attrs={"model": runtime.model or DEFAULT_MODEL, "call": "character_agent", "kernel": config["backend"]})
        try:
            resume_id = job['previous_run_id']
            if not resume_id or not self.store.load_checkpoint(run_id=resume_id):
                resume_id = p.get('resume_run_id')
            answer = runtime.run(run_id=job['run_id'], text=s.egress.user_text(p['user_request']), system_prompt=system,
                history=[], context=json.dumps(context,ensure_ascii=False),
                before_input=self.controller.reply_language.tag(setting), language=self.controller.semantic.reply(),
                character_id=cid, generation=job['generation'], conversation_id=job['conversation_id'], scope_id=p['scope_id'], cancelled=cancel, is_current=current,
                expected_outputs=p.get('expected_outputs'), resume_run_id=None if p.get('start_fresh') else resume_id,
                knowledge=knowledge, mode='background',
                question_session=QuestionTurn(self.interactions, config['interactive_tools'], job["run_id"], cid,
                                              p["user_request"], p["scope_id"], job["job_id"]),
                web_session=self.controller._web_turn(config['web_access'], native_web(config),
                                           job['run_id'], cid, p['scope_id'], current, s.egress, job_id=job['job_id']),
                on_first_token=lambda: s._step(trace, "model.first_token", span),
                on_tool=lambda *event: s._trace_tool(trace, *event))
            s._step(trace, "model.finished", span, status="failed" if answer.error else "ok",
                    duration_ms=round((time.monotonic() - started) * 1000), attrs=finished_attrs(answer, *account(config)))
            task = s.tasks.get(answer.task_id) if answer.task_id else None
            run = self.store.get(job['run_id']) or {}
            failure = (run.get('result') or {}).get('failure') or {} if answer.error else {}
            return {'job_state': 'cancelled' if not current() else 'waiting_user' if run.get('state') == 'waiting_user' else 'failed' if answer.error else task['state'] if task else 'needs_review',
                    'run_id': job['run_id'], 'task_id': answer.task_id, 'reply': answer.text,
                    'error': answer.error, 'reason': failure.get('code') if failure.get('code') in JOB_FAILURE_REASONS else None,
                    'validation': answer.result}
        finally:
            runtime.close()
            with self._lock: self.controller._background_runtimes.pop(job['run_id'], None)
            self.tools.desktop.release(job['run_id'], 'run_end')

    def resume_job(self, ident, *, text='', use_current_backend=False):
        jobs = self.controller.jobs
        job = jobs.store.get(ident, private=True)
        if job is None: raise ValueError('unknown_job')
        missing_checkpoint = self.store.load_checkpoint(run_id=job['run_id']) is None
        if self.tools.ledger.unsettled(job['run_id']): raise ValueError('effect_unknown')
        if any(e['state'] != 'committed' for e in self.workspace.reconcile(job['run_id'])): raise ValueError('effect_unknown')
        if missing_checkpoint and (self.tools.ledger.effects(job['run_id']) or self.workspace.run_artifacts(job['run_id'])):
            raise ValueError('checkpoint_missing')
        start_fresh = missing_checkpoint and not job['payload'].get('resume_run_id')
        if job['payload']['scope_id']: self.workspace.validate_scope(job['payload']['scope_id'])
        if use_current_backend: self.engine._auto_select()
        config = self.settings.snapshot() if use_current_backend else None
        _, epoch = self.server.sync_privacy()
        value = jobs.store.resume(ident, text=text, config=config, consent_epoch=epoch, start_fresh=start_fresh)
        # The job goes on without the answers its earlier runs still wait for; a worker may have started its new run already.
        self.interactions.retire_questions(ident, keep_run=value['run_id'])
        jobs.start(); return value

    def update_goal(self, ident, revision, state):
        jobs = self.controller.jobs
        if state == 'completed':
            for job in jobs.store.list(goal_id=ident, states=('succeeded', 'accepted'), limit=None, private=True):
                if job['payload'].get('expected_outputs') is None and not self.workspace.run_artifacts(job['run_id']): continue
                check = self.workspace.verify_run(job['run_id'], job['payload']['scope_id'])
                if not check.get('ok'): raise ValueError('goal_results_not_current')
        value = jobs.store.update_goal(ident, revision, state)
        if state in ('paused', 'cancelled'):
            for job in jobs.store.list(goal_id=ident, states=('running', 'queued', 'waiting_user'), limit=None):
                jobs.cancel(job['job_id'], 'goal_' + state, interrupted=state == 'paused')
        return value
