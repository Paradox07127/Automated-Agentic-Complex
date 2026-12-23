"""Connect Agentic Complex's personal services to interchangeable, private harness sessions."""
import copy
from collections import deque
from datetime import datetime
import json
import logging
import os
from pathlib import Path
import shutil
import sys
import threading
import time
import uuid

from brain.markers import MarkerStream, unsounded
from brain.persona import called, localized, render_brief_persona
from brain.product_guide import ProductGuideTurn
from character.binding import bound, effective, motion_service_available
from character_library import own_model
from character_agent.services.knowledge import DERIVED, KnowledgeService
from character_agent.services.interactions import InteractionService, QuestionTurn, approved
from character_agent.services.memory_service import MemoryJournal
from character_agent.services.capabilities import describe as describe_capabilities, own_tools_in_chat
from character_agent.services.jobs import JobCoordinator, JobStore
from character_agent.services.orchestration import OrchestrationTurn
from character_agent.services.personal import PERSONAL_INSTRUCTIONS
from character_agent.presentation import PreparedReply
from character_agent.runtime import PersonalAgentRuntime
from character_agent.services.settings import RETENTION, ROUTES, RuntimeSettings
from character_agent.services.store import RunStore
from personal import conversation_deletion
from character_agent import turn_context
from character_agent.turn_context import STEER_NOTE, _egressed
from character_agent.harness import deepseek
from character_agent.harness.discovery import DiscoveryService
from character_agent.harness.registry import DISCOVERED, HARNESSES, acp_agent, native_web, pi_catalog
from character_agent.harness.transport import HarnessError
from character_agent.services.workspace import READ_SUFFIXES, WorkspaceError, WorkspaceService, _is_env_file
from infra import paths, plugins
from infra.localtime import local_time
from infra.platform import shell_quote
from infra.secrets import MemorySecrets
from infra.store import checkpoint
from infra.urls import api_url_problem
from personal.worklog import work_row_allowed
from sessions.danger import COMMAND_TOOLS, FILE_TOOLS
from tool_gateway.desktop import recent_input
from tool_gateway.gateway import SessionKey, ToolGateway
from tool_gateway.policy import POLICY
from tool_gateway.web import WebSearchSettings, WebTurn, page_host
from traces.trace_store import TURN_TRACE, new_span_id, new_trace_id

# Failure codes a failed job reports as its readable reason.
JOB_FAILURE_REASONS = frozenset({'auth_expired', 'credentials_rejected', 'rate_limited', 'quota_exhausted', 'native_login_required'})
# A model span's model while the harness runs its own default: the trace format refuses an empty one.
DEFAULT_MODEL = "default"
NO_CHARACTER_CONTEXT = "character_context_unavailable"
# Seconds a failed read of Pi's catalog prices stands before a runtime snapshot reads it again.
PRICES_RETRY_SECONDS = 60
_INFER_CONVERSATION = object()


def finished_attrs(answer, provider, channel):
    """model.finished's attrs; the cache reads, reasoning tokens, last prompt size and cost only when the harness reported them."""
    attrs = {"model": answer.model or DEFAULT_MODEL, "provider": provider, "account_label": channel,
             "input_tokens": answer.usage.get("input_tokens") or 0, "output_tokens": answer.usage.get("output_tokens") or 0,
             "stop_reason": answer.error or "end_turn"}
    attrs.update({key: answer.usage[name] for key, name in (("cached_tokens", "cache_read_input_tokens"),
                  ("reasoning_tokens", "reasoning_output_tokens")) if isinstance(answer.usage.get(name), int)})
    if isinstance(answer.context_tokens, int):
        attrs["context_tokens"] = answer.context_tokens
    if answer.prompt_truncated:
        attrs["prompt_truncated"] = {key: answer.prompt_truncated[key] for key in ("served_window", "context_tokens")}
    return attrs if answer.cost_usd is None else {**attrs, "cost_usd": answer.cost_usd}


def run_trace(server, run_id):
    """The server's current turn trace when it is run_id's and still traced, else None."""
    trace = server._turn_trace
    return trace if trace and trace['turn_id'] == run_id and server._traced(trace) else None


def turn_mode(trace, source, main_session, native):
    """The tool mode (tool_gateway.registry.MODES) of one line. 'plugin', a user plug-in action's, is in no family's
    modes, so that line is offered no tool."""
    if trace.get('plugin'):
        return 'plugin'
    return 'embodied_only' if main_session and trace.get('remember', True) and source in ('gift', 'ritual', 'tap', 'proactive') \
        else 'actions' if native else 'read_only'


def harness_danger(request):
    """(dangerous, rule) of a harness permission request: the command it runs, or the paths it edits, deletes or moves.
    Claude Code sends no kind; its title names the tool before the colon."""
    kind, raw = request.get("kind"), request.get("raw_input")
    if kind is None:
        tool = str(request.get("title") or "").split(":", 1)[0]
        kind = "execute" if tool in COMMAND_TOOLS else "edit" if tool in FILE_TOOLS else None
    if kind == "execute":
        command = raw.get("command") if isinstance(raw, dict) else None
        return POLICY.danger("Bash", (command if isinstance(command, str) else str(request.get("title") or ""),))
    if kind in ("edit", "delete", "move"):
        return POLICY.danger("Write", tuple(p for p in request.get("locations") or () if isinstance(p, str)))
    return False, None


class KernelNotReady(ValueError):
    def __init__(self, code, runtime):
        super().__init__(code)
        self.code, self.runtime = code, runtime


class NoPiConnection(ValueError):
    """The saved model connection gives pi none; the code says why."""


class CharacterAgentController:
    def __init__(self, server, state_dir, *, python=None, session_factory=None, credential=None, harness_sites=None,
                 secrets=None):
        """secrets: the daemon's secret store, which keeps the web search key; None keeps it in memory."""
        self.server, self.state_dir = server, Path(state_dir)
        self.harness_sites = harness_sites or {}
        from character_agent.harness.profile_cleanup import purge_runner_indexes, purge_idle_runner_actors
        runner_root = paths.runner(self.state_dir)
        # Remove vendor history indexes before any runtime can use them, but
        # do not let recursive disposal of idle actors block backend readiness.
        if plugins.on("harness_bridge"):
            purge_runner_indexes(runner_root)
            from character_agent.harness.codex_runner import discard_log_db
            discard_log_db(runner_root / 'codex')
        self.settings = RuntimeSettings(state_dir)
        self.web_search = WebSearchSettings(state_dir, MemorySecrets() if secrets is None else secrets)
        self.python = python or sys.executable
        self.session_factory_override, self.credential_override = session_factory, credential
        self._auto_chosen = False
        self.workspace = (WorkspaceService(paths.character_files(self.state_dir), egress=server.egress)
                          if plugins.on("personal_agent") else None)
        self.runtime = None
        self._closing = False
        history = server.history
        self.store = RunStore(paths.runs_db(self.state_dir), retention=self.retention,
                              accepts_run=history.conversations.accepts_run if history else lambda _: True)
        domain = server.history or server.memory
        if domain is not None:
            try:
                conversation_deletion.recover(domain.db, domain.lock, None, runs=self.store)
            except Exception:
                self.store.close()
                raise
        self.tools = ToolGateway(self.store, computer_control=lambda: server.computer_control,
                                 egress=lambda: server.egress, report=server.broker.report,
                                 user_input=lambda: recent_input(server.user_now.snapshot()))
        from character.looks import Looks
        self.looks = Looks(server)
        self._presentation_lock = threading.RLock()
        self._presentation_fault = False
        self._role_outcomes = deque(maxlen=256)
        self._continuation_epoch = uuid.uuid4().hex
        self.interactions = InteractionService(self.store, self._interaction_event,
            resume=self.continue_interaction, waiting=self._waiting_interaction)
        self.discovery = (DiscoveryService(path=self.state_dir / "runtime-discovery.json", on_change=self._runtime_changed)
                          if plugins.on("harness_bridge") else None)
        self._runtime_config = None
        self._lock = threading.RLock()
        self._configure_lock = threading.Lock()
        self._last_public = None
        # What the last Pi session with Pi's own tools reported: SDK version, tools and shells found, approval, folder.
        self._pi_facts = None
        # Pi provider -> (monotonic time read, {model id: whether Pi's offline catalog prices it}, None when the read failed).
        self._pi_prices = {}
        # Pi providers whose catalog a background thread is reading.
        self._pi_pricing = set()
        # ACP registry id -> initialize probe of its local command, from the last refresh.
        self._acp_probes = {}
        # (kernel, ACP agent, auth source, executable[, Pi connection's provider, base URL, catalog provider])
        # -> (monotonic time, GET /character/models body)
        self._kernel_models = {}
        # ACP registry id -> whether its last session start got past the agent's authentication.
        self._acp_logins = {}
        from character_agent.services.kernel_login import KernelLogin
        self.logins = KernelLogin(self.state_dir, on_acp_login=self._acp_signed_in, on_change=self._runtime_changed)
        self.memory_journal = (MemoryJournal(server.memory, interactions=self.interactions, language=lambda: server.ui_language)
                               if server.memory is not None else None)
        from character_agent.services.semantic import SemanticService
        from character_agent.services.memory_pipeline import MemoryPipeline
        from brain.language import ReplyLanguage
        self.reply_language = ReplyLanguage(server.ui_language, voice=lambda: (
            server.speech.language if server.speech is not None and server.character_voice_enabled and not server.muted
            else None))
        self.semantic = SemanticService(self)
        self.memory_pipeline = MemoryPipeline(self) if plugins.on("light_ai") else None
        from character_agent.services.observation_briefs import ObservationBriefs
        self.observation_briefs = ObservationBriefs(self) if plugins.on("daily_brief") and server.memory is not None else None
        from character_agent.services.observation import ObservationService
        self.observations = ObservationService(self) if plugins.on("screen_awareness") and server.memory is not None else None
        if self.observations: self.observations.restore_report_consents()
        from character_agent.services.worklog import WorkLogService
        self.worklog = WorkLogService(self) if plugins.on("daily_brief") and server.memory is not None else None
        self._background_runtimes = {}
        self._side_runtimes = {}  # line_id of a side line or one she starts herself -> (cancel event, the runtime it runs on)
        # (route config, character, runtime) started with its session ahead of the next side line on a warm-start
        # harness; else None.
        self._side_spare = None
        # () -> None, after a settings change or a character switch closed the chat runtime; agentd prewarms its
        # replacement there.
        self.on_configured = None
        # The runtime her own lines share (runner actor 'embodied-…'), and the route config and conversation it was built for.
        self._embodied, self._embodied_config, self._embodied_conversation = None, None, None
        # As _main_line, _main_heard and _main_seen, for the lines on self._embodied.
        self._embodied_line, self._embodied_heard, self._embodied_seen = None, [], ([], [])
        self._main_line, self._main_heard = None, []  # the latest line on self.runtime, and the turns its delivery left
        # That line's history at its prepare, and the replies that may add its own turn (StreamedReply, PreparedReply).
        self._main_seen = ([], [])
        self._turn = threading.local()  # native_tools: False while this thread runs a side or unremembered role turn
        self._foreground_request = ''  # the start of the latest foreground input, for a side line's brief
        self.jobs = JobCoordinator(JobStore(server.memory), self._execute_job, self._cancel_job,
            emit=self._job_event, recover=self._recover_job) if plugins.on("personal_agent") and server.memory is not None else None
        from character_agent.services.deliveries import DeliveryService
        self.deliveries = DeliveryService(server.memory, self.store, server.tasks, self.jobs.store,
            emit=lambda event: server.feed.publish("delivery", event), validate_scope=self.workspace.validate_scope,
            scope_lock=self.workspace.lock) if self.jobs else None
        if self.jobs:
            # The jobs a later shutdown stops are the ones stopped since this start.
            server.memory.set_setting('personal_agent_started_at', repr(self.jobs.store.clock()))
            self._recover_jobs()
            self._recover_deliveries()
            off = server.memory.setting('personal_agent_off_at')
            if off is not None:
                # What came due while the feature was off is skipped, not run late now.
                server.schedules_store().skip_missed(float(off))
                server.memory.set_setting('personal_agent_off_at', None)
        elif server.memory is not None:
            store = JobStore(server.memory)
            if server.memory.setting('personal_agent_off_at') is None:
                server.memory.set_setting('personal_agent_off_at', repr(server.clock()))
            # Only the user's own switch stops jobs as plugin_off: switching it takes a restart, which stopped the jobs then
            # running. Off for want of another plug-in, they were stopped as by any restart.
            reason = 'process_restarted' if plugins.switched('personal_agent') else 'plugin_off'
            started = server.memory.setting('personal_agent_started_at')
            if reason == 'plugin_off' and started is not None:
                store.retag_last_shutdown('plugin_off', since=float(started))
            for job in store.list(states=('running',), limit=None):
                # As _recover_jobs: a job still leased may yet be settled by the process holding it.
                if not store.leased(job['job_id']): self._recover_job(job, store, reason)
        self._runner_cleanup_stop = threading.Event()
        def clean_idle():
            try: purge_idle_runner_actors(runner_root, stopped=self._runner_cleanup_stop.is_set)
            except (OSError, ValueError) as exc:
                print('idle runner cleanup: ' + type(exc).__name__, file=sys.stderr)
        self._runner_cleanup = None
        if plugins.on("light_ai") or plugins.on("harness_bridge"):  # light_ai's Pi semantic runs keep actors too
            self._runner_cleanup = threading.Thread(target=clean_idle, name='idle-runner-cleanup', daemon=True)
            self._runner_cleanup.start()

    def _recover_deliveries(self):
        """Reconcile a process exit between task settlement and delivery commit."""
        if self.deliveries is None: return
        with self.store.lock:
            runs = [row[0] for row in self.store.db.execute(
                "SELECT run_id FROM character_runs WHERE task_id IS NOT NULL AND delivery_eligible=1 AND delivery_revoked=0 AND state IN ('completed','failed') ORDER BY started_at")]
        for ident in runs:
            self.deliveries.produce(ident)

    def _waiting_interaction(self, run_id, job_id):
        checkpoint = self.store.load_checkpoint(run_id=run_id)
        if checkpoint:
            task_id = checkpoint['task_id']
            self.store.finish(run_id, 'waiting_user', task_id=task_id, dependencies=checkpoint['dependencies'])
            if task_id and self.server.tasks.get(task_id)['state'] == 'running':
                self.server.tasks.transition(task_id, 'waiting_user')
        if job_id and self.jobs:
            self.jobs.store.settle(job_id, 'waiting_user', expected_run_id=run_id)
            self.jobs.publish()

    def _job_event(self, event):
        job = self.jobs.store.get(event['job_id'], private=True)
        payload = job.get('payload') or {} if job else {}
        self.server.feed.publish('background_job', {**event, 'source':'task_notice', 'not_user_authorization':True,
            'run_id':job['run_id'] if job else None, 'conversation_id':job['conversation_id'] if job else None,
            'character_id':payload.get('character_id'), 'parent_run_id':payload.get('source_run_id')})
        kind = {'succeeded': 'job_done', 'needs_review': 'job_done', 'failed': 'job_failed'}.get(event['state'])
        if kind and self.server.behavior is not None:
            self.server.behavior.event(kind)
        if job and self.deliveries:
            self.deliveries.produce(job['run_id'])
        if job and job['state'] in ('succeeded', 'needs_review', 'failed', 'accepted', 'rejected', 'cancelled'):
            self.interactions.retire_questions(job['job_id'])
        if self.server.live.active():
            self.server.live.job_updated(event['job_id'], event['state'])
        if job and job['payload'] and job['payload'].get('source_run_id'):
            self._settle_background_parent(job['payload']['source_run_id'])

    def _settle_background_parent(self, run_id):
        run = self.store.get(run_id)
        if not run or run['state'] != 'completed' or not run.get('task_id') or not isinstance(run.get('result'), dict): return
        ids = run['result'].get('background_jobs', [])
        if not ids: return
        jobs = [self.jobs.store.get(i) for i in ids]
        if any(not j or j['state'] in ('running', 'queued', 'waiting_user') for j in jobs): return
        # No parent-specific content check was run. Child completion alone does
        # not certify a larger goal, even when each child passed its own checks.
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
        if self.deliveries: self.deliveries.produce(run_id)

    def _recover_job(self, job, store=None, reason='process_restarted'):
        """Settles a running job of store (else the job store's), and its task, that no worker holds and no lease covers:
        at startup and in the lease heartbeat."""
        store = store or self.jobs.store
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
        for job in self.jobs.store.list(states=('running',), limit=None):
            if self.jobs.is_active(job['job_id'], job['run_id']): continue
            if self.jobs.store.leased(job['job_id']):
                leased = True; continue
            self._recover_job(job)
        # Only the heartbeat settles a job once the previous process's lease expires.
        if leased or self.jobs.store.list(states=('queued',), limit=1): self.jobs.start()
        self.jobs.publish()
        for parent_id in self.jobs.store.source_parents():
            self._settle_background_parent(parent_id)

    def submit_job(self, title, user_request, instruction, scope_id=None, *, goal_id=None, config=None,
                   character_id=None, source_run_id=None, expected_outputs=None, resume_run_id=None,
                   conversation_id=_INFER_CONVERSATION, valid=lambda: True):
        if self.jobs is None: raise ValueError('job_store_unavailable')
        if not isinstance(user_request, str) or not 1 <= len(user_request) <= 8000 or not isinstance(instruction, str) or not 1 <= len(instruction) <= 8000:
            raise ValueError('invalid_job_instruction')
        if scope_id: self.workspace.validate_scope(scope_id)
        if not config:
            self._auto_select()
            route = self.public()['routes']['background']
            if not route['ready']: raise KernelNotReady(route['error'], route['backend'])
        config = dict(config or self.settings.snapshot())
        if config['backend'] not in HARNESSES: raise ValueError('unsupported_harness')
        _, epoch = self.server.sync_privacy()
        if not valid() or self.server.resetting or self.server.closing: raise ValueError('run_cancelled')
        require_conversation = conversation_id is not _INFER_CONVERSATION and conversation_id is not None
        if conversation_id is _INFER_CONVERSATION:
            source = self.store.get(source_run_id) if source_run_id else None
            conversation_id = source['conversation_id'] if source else self.server.history.conversations.active if self.server.history else None
            require_conversation = conversation_deletion.is_conversation_id(conversation_id)
            if not valid():
                raise ValueError('run_cancelled')
        # A job given no folder writes its files to the app's own folder; one that continues a run keeps that run's scope.
        own = None if scope_id or resume_run_id else self.workspace.create_output_scope()['scope_id']
        payload = {'user_request': user_request, 'instruction': instruction, 'scope_id': scope_id or own,
                   'config': config, 'character_id': character_id or self.server.character, 'consent_epoch': epoch,
                   'source_run_id': source_run_id, 'expected_outputs': expected_outputs}
        if resume_run_id: payload['resume_run_id'] = resume_run_id
        try:
            job = self.jobs.store.submit(title, payload, goal_id, conversation_id=conversation_id, source_turn_id=source_run_id,
                                         require_conversation=require_conversation)
        except BaseException:
            if own: self.workspace.discard_output_scope(own)
            raise
        self.jobs.start(); return job

    def _job_tasks(self):
        """{task_id: job} over every job's current run and the run it resumes."""
        owned = {}
        for job in self.jobs.store.list(limit=None, private=True) if self.jobs else ():
            for run_id in (job['run_id'], job['previous_run_id'], (job['payload'] or {}).get('resume_run_id')):
                task_id = (self.store.get(run_id) or {}).get('task_id') if run_id else None
                if task_id: owned.setdefault(task_id, job)
        return owned

    def adopt_task(self, task_id, user_request, instruction, *, source_run_id=None, **submit):
        """A queued background job that resumes the latest checkpoint of a foreground task of this character."""
        task = self.server.tasks.get(task_id) if self.server.tasks else None
        checkpoint = self.store.load_checkpoint(task_id=task_id)
        run = self.store.get(checkpoint['run_id']) if checkpoint else None
        if task is None or task['target'] != 'character' or run and run['character_id'] != (submit.get('character_id') or self.server.character):
            raise ValueError('unknown_task')
        if run is None or run['run_id'] == source_run_id: raise ValueError('checkpoint_missing')
        return self.submit_job(task['title'][:200], user_request, instruction, checkpoint['scope_id'],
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
            and self.jobs.store.get(job['job_id']) is not None
        card, motion = bound(s.characters.load_card(cid), effective(s, cid),
                             service_available=motion_service_available(s))
        setting = self.settings.snapshot()['reply_language']
        card = called(localized(card, self.reply_language.current(setting)), None if s.memory is None else s.memory.title())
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
        knowledge = self.knowledge(character_id=cid)
        runtime = PersonalAgentRuntime(paths.character_agent(self.state_dir),
            self._session_factory_bound(config, job['run_id'], private_workspace=private),
            lambda: knowledge, self.workspace, tasks=s.tasks, backend=config['backend'], model=self._model(config),
            event_sink=lambda event: self._event(event, work_kind='background', job_id=job['job_id']),
            run_store=self.store, tools=self.tools, effort=config['_turn_effort'], egress=s.egress)
        with self._lock: self._background_runtimes[job['run_id']] = (job['job_id'], runtime)
        span, started = new_span_id(), time.monotonic()
        s._step(trace, "model.started", span, attrs={"model": runtime.model or DEFAULT_MODEL, "call": "character_agent", "kernel": config["backend"]})
        try:
            resume_id = job['previous_run_id']
            if not resume_id or not self.store.load_checkpoint(run_id=resume_id):
                resume_id = p.get('resume_run_id')
            answer = runtime.run(run_id=job['run_id'], text=s.egress.user_text(p['user_request']), system_prompt=system,
                history=[], context=json.dumps(context,ensure_ascii=False), before_input=self.reply_language.tag(setting), language=self.semantic.reply(),
                character_id=cid, generation=job['generation'], conversation_id=job['conversation_id'], scope_id=p['scope_id'], cancelled=cancel, is_current=current,
                expected_outputs=p.get('expected_outputs'), resume_run_id=None if p.get('start_fresh') else resume_id,
                knowledge_service=knowledge, mode='background',
                question_session=QuestionTurn(self.interactions, config['interactive_tools'], job["run_id"], cid,
                                              p["user_request"], p["scope_id"], job["job_id"]),
                web_session=self._web_turn(config['web_access'], native_web(config),
                                           job['run_id'], cid, p['scope_id'], current, s.egress, job_id=job['job_id']),
                on_first_token=lambda: s._step(trace, "model.first_token", span),
                on_tool=lambda *event: s._trace_tool(trace, *event))
            adapter = HARNESSES.get(runtime.backend)
            s._step(trace, "model.finished", span, status="failed" if answer.error else "ok",
                    duration_ms=round((time.monotonic() - started) * 1000), attrs=finished_attrs(
                        answer, adapter.provider or config.get('provider') or 'unknown', runtime.backend + "_" + config["auth_source"]))
            task = s.tasks.get(answer.task_id) if answer.task_id and s.tasks else None
            # A run refused before it began (scope_changed, effect_unknown) has no row.
            run = self.store.get(job['run_id']) or {}
            failure = (run.get('result') or {}).get('failure') or {} if answer.error else {}
            return {'job_state': 'cancelled' if not current() else 'waiting_user' if run.get('state') == 'waiting_user' else 'failed' if answer.error else task['state'] if task else 'needs_review',
                    'run_id': job['run_id'], 'task_id': answer.task_id, 'reply': answer.text,
                    'error': answer.error, 'reason': failure.get('code') if failure.get('code') in JOB_FAILURE_REASONS else None,
                    'validation': answer.result}
        finally:
            runtime.close()
            with self._lock: self._background_runtimes.pop(job['run_id'], None)
            self.tools.desktop.release(job['run_id'], 'run_end')

    def _cancel_job(self, ident):
        with self._lock:
            runtimes = [runtime for job_id, runtime in self._background_runtimes.values() if job_id == ident]
        job = self.jobs.store.get(ident, private=True)
        interrupted = job['state'] == 'interrupted'
        reason = job['result']['reason'] if interrupted else 'user_cancelled_task'
        # Under the store's lock: its runtime can be ending the same suspended run at once.
        with self.store.lock:
            run = self.store.get(job['run_id'])
            if run and run['state'] == 'waiting_user':
                self.store.finish(run['run_id'], job['state'], task_id=run['task_id'], dependencies=run['dependencies'],
                    result={'error': reason})
                if run['task_id']: self.server.tasks.transition(run['task_id'], job['state'])
        if run:
            self.interactions.invalidate(run_ids={run['run_id']})  # a card can be up before its run is suspended
        elif run is None and (job['payload'] or {}).get('resume_run_id'):
            original = self.store.get(job['payload']['resume_run_id'])
            if original and original['state'] == 'waiting_user' and original['task_id']:
                task = self.server.tasks.get(original['task_id'])
                if task and task['state'] == 'waiting_user':
                    self.server.tasks.transition(original['task_id'], job['state'])
        for runtime in runtimes: runtime.cancel(reason, interrupted=interrupted)

    def resume_job(self, ident, *, text='', use_current_backend=False):
        job = self.jobs.store.get(ident, private=True) if self.jobs else None
        if job is None: raise ValueError('unknown_job')
        missing_checkpoint = self.store.load_checkpoint(run_id=job['run_id']) is None
        if self.tools.ledger.unsettled(job['run_id']): raise ValueError('effect_unknown')
        if any(e['state'] != 'committed' for e in self.workspace.reconcile(job['run_id'])): raise ValueError('effect_unknown')
        if missing_checkpoint and (self.tools.ledger.effects(job['run_id']) or self.workspace.run_artifacts(job['run_id'])):
            raise ValueError('checkpoint_missing')
        start_fresh = missing_checkpoint and not job['payload'].get('resume_run_id')
        if job['payload']['scope_id']: self.workspace.validate_scope(job['payload']['scope_id'])
        if use_current_backend: self._auto_select()
        config = self.settings.snapshot() if use_current_backend else None
        if config and config['backend'] not in HARNESSES: raise ValueError('unsupported_harness')
        _, epoch = self.server.sync_privacy()
        value = self.jobs.store.resume(ident, text=text, config=config, consent_epoch=epoch, start_fresh=start_fresh)
        # The job goes on without the answers its earlier runs still wait for; a worker may have started its new run already.
        self.interactions.retire_questions(ident, keep_run=value['run_id'])
        self.jobs.start(); return value

    def update_goal(self, ident, revision, state):
        if state == 'completed':
            for job in self.jobs.store.list(goal_id=ident, states=('succeeded', 'accepted'), limit=None, private=True):
                # A text-only result has no files to check again.
                if job['payload'].get('expected_outputs') is None and not self.workspace.run_artifacts(job['run_id']): continue
                check = self.workspace.verify_run(job['run_id'], job['payload']['scope_id'])
                if not check.get('ok'): raise ValueError('goal_results_not_current')
        value = self.jobs.store.update_goal(ident, revision, state)
        if state in ('paused', 'cancelled'):
            for job in self.jobs.store.list(goal_id=ident, states=('running', 'queued', 'waiting_user'), limit=None):
                self.jobs.cancel(job['job_id'], 'goal_' + state, interrupted=state == 'paused')
        return value

    def _credential(self, config=None):
        config = config or self.settings.snapshot()
        if self.credential_override:
            return self.credential_override()
        h = HARNESSES.get(config["backend"])
        if h and h.provider is None and not config["provider"]:
            return self._pi_route(config)[1]
        provider = h.provider if h and h.provider else config["provider"]
        if provider == "anthropic":
            return self.settings.credential(self.server.models)
        models = self.server.models.snapshot() if self.server.models else {}
        value = models.get("backends", {}).get(provider, {})
        base_url = value.get("base_url")
        if base_url and api_url_problem(base_url):
            raise ValueError("invalid_api_url")
        if not value.get("api_key"):
            raise ValueError("missing_provider_api_key")
        return value["api_key"]

    def installed_runtimes(self, refresh=False, *, wait=True):
        if self.discovery is None:
            return []
        rows = self.discovery.scan(refresh, wait=wait)["runtimes"]
        return [{**row, "backend": backend,
                 "login_command": shell_quote(row["path"]) + HARNESSES[backend].login_suffix
                 if row.get("path") and backend in HARNESSES and HARNESSES[backend].login_suffix else None}
                for row in rows for backend in (DISCOVERED.get(row["backend"], row["backend"]),)]

    def _selected_runtime(self, config, *, wait=True):
        if config['runtime_source'] == 'local' and config['executable'] and self.discovery is not None:
            found = self.discovery.inspect_runtime(config['executable'],
                HARNESSES[config['backend']].discovery_name, wait=wait)
            return {**found, 'backend': config['backend']} if found else None
        candidates = [r for r in self.installed_runtimes(wait=wait) if r["backend"] == config["backend"] and
                      (not config["executable"] or r["path"] == config["executable"])]
        if not candidates and config["executable"]:
            found = self.discovery.inspect_runtime(config["executable"],
                HARNESSES[config["backend"]].discovery_name)
            if found:
                candidates = [{**found, "backend": config["backend"]}]
        candidates.sort(key=lambda r: (not r.get("entry_supported", False), not r["authenticated"]))
        return candidates[0] if candidates else None

    def program(self, backend):
        """The executable of a session dispatched to codex or claude: the one AI engine settings name, else the best found;
        None when there is none."""
        if self.discovery is None:
            return None
        config = self.settings.snapshot()
        mine = config["backend"] == backend and config["runtime_source"] == "local"
        found = self._selected_runtime({"backend": backend, "runtime_source": "local",
                                        "executable": config["executable"] if mine else None})
        return found["path"] if found else None

    def _auto_select(self, refresh=False, *, wait=True):
        """Without a saved choice, keep the bundled pi; only when it is unavailable or 「pi 账号与凭据」 gives it no
        connection, take a logged-in local Codex.
        Turn paths pass refresh False: after the first choice they skip discovery, whose probes take seconds."""
        if self.settings.saved or self.settings.error or self.session_factory_override is not None:
            return False
        if self._auto_chosen and not refresh:
            return True
        choice = {}
        pi = next(row for row in self.available_backends(wait=wait) if row["id"] == "pi")["available"]
        if pi:
            try:
                self._pi_route(RuntimeSettings.validate({}))
            except ValueError as failure:
                pi = not isinstance(failure, NoPiConnection) and str(failure) != "pi_connection_missing"
        if not pi:
            rows = self.installed_runtimes(wait=wait)
            if not rows and not wait: return False
            if any(r["backend"] == "codex" and r["entry_supported"] and r["authenticated"] for r in rows):
                choice = {"backend": "codex", "runtime_source": "local", "executable": None,
                          "auth_source": "existing_login"}
        self.settings.apply_default(choice)
        self._auto_chosen = True
        return True

    def _pi_available(self):
        from character_agent.harness.pi_config import resolve_pi_runtime
        node, runtime = resolve_pi_runtime(self.harness_sites.get("harness.pi"))
        return Path(node).is_file() and (Path(runtime) / "node_modules/@earendil-works/pi-coding-agent/package.json").is_file()

    def available_backends(self, *, wait=True):
        rows = self.installed_runtimes(wait=wait)
        pi = plugins.on("light_ai") and self._pi_available()
        from character_agent.harness import acp_agents
        acp = self.discovery is not None and (bool(acp_agents.find_local()) or any(
            shutil.which(runner, path=acp_agents.search_path()) for runner in ("npx", "uvx")))
        found = {row["backend"] for row in rows if row["entry_supported"]}
        # An executable the user picked outside PATH and the known install folders is one discovery never scans.
        config = self.settings.snapshot()
        h = HARNESSES.get(config["backend"])
        if (config["executable"] and h and h.discovery_name and config["backend"] not in found and self.discovery is not None
                and self.discovery.inspect_runtime(config["executable"], h.discovery_name, wait=wait)):
            found.add(config["backend"])
        if pi: found.add("pi")
        if acp: found.add("acp")
        return [self._backend_row(key, found) for key in HARNESSES]

    def _backend_row(self, key, found):
        """The available_backends row of backend key; found: the backends whose runtime is present."""
        enabled = plugins.on("light_ai" if key == "pi" else "harness_bridge")
        available = enabled and (key in found or self.session_factory_override is not None)
        reason = None if available else "runtime_missing" if enabled else "plugin_off"
        return {"id": key, "title": HARNESSES[key].title, "available": available, "reason": reason}

    def public(self, discover=False, *, wait=True):
        if discover and self.discovery is not None:
            self.discovery.scan(refresh=True)
            wait = True
        pending = (not wait and self.discovery is not None and
                   self.discovery.scan(wait=False)['scanned_at'] is None)
        auto_selected = self._auto_select(refresh=discover, wait=wait)
        config = self.settings.snapshot()
        available = self.available_backends(wait=wait)
        error, selected = self._readiness(config, available, pending, wait, self.settings.error)
        h = HARNESSES.get(config["backend"])
        routes = {}
        for purpose in ROUTES:
            entry = config["routes"].get(purpose)
            if entry is None:
                routes[purpose] = {"backend": config["backend"], "acp_agent": config["acp_agent"] if config["backend"] == "acp" else None,
                                   "model": None, "effort": None, "follows_main": True, "ready": error is None, "error": error}
            else:
                failure = self._readiness(RuntimeSettings.route(config, purpose), available, pending, wait)[0]
                routes[purpose] = {**entry, "follows_main": False, "ready": failure is None, "error": failure}
        value = {**config, "routes": routes, "ready": error is None, "error": error, "auto_selected": auto_selected, "available_backends": available,
                "installed_runtimes": self.installed_runtimes() if discover else [],
                # True until the first discovery scan ends; the feed's runtime notice follows when it does.
                "installed_runtimes_pending": pending,
                "selected_runtime": selected, "busy": self.busy(),
                "capability_flags": {"product_checkpoint": True, "cost_limit_supported": h is not None and h.cost_limit_supported,
                    # A session override runs no Pi runtime.
                    "catalog_priced": config["backend"] == "pi" and error is None and not self.session_factory_override
                        and self._catalog_priced(config, wait),
                    "native_images": False, "custom_tools": True},
                "pi_session": self._pi_facts, "product_login": self.logins.public()}
        self._last_public = value
        value["capabilities"] = describe_capabilities(config, selected, computer_use_ready='act' in self._desktop_task_modes(config),
            kernel_web=native_web(RuntimeSettings.route(config, "chat")), search_ready=self.web_search.backend() is not None)
        from character_agent.services.providers import catalog
        value['provider_profiles'] = catalog()
        return value

    def runtime_snapshot(self, wait=False):
        """GET /character/runtime without refresh: no probe waited for; a cold discovery cache stays empty.
        wait True (a settings change) waits for the discovery cache but forces no rescan, which takes seconds."""
        value = self.public(wait=wait)
        value["installed_runtimes"] = self.installed_runtimes(wait=wait)
        return value

    def _runtime_changed(self):
        """Something runtime_snapshot reads may have changed; the server's notice publishes only a real change."""
        if self.server.runtime_notice is not None:
            self.server.runtime_notice.poke()

    def route_error(self, config):
        """The readiness error of a routed kernel config (RuntimeSettings.route) for a run that keeps the harness's own
        tools off and needs no character; None when it can run."""
        # Pi's row without runtime discovery.
        available = ([self._backend_row("pi", {"pi"} if self._pi_available() else set())] if config["backend"] == "pi"
                     else self.available_backends())
        error = self._readiness(config, available, False, True)[0]
        return None if error == NO_CHARACTER_CONTEXT else error

    def _readiness(self, config, available, pending, wait, error=None):
        """(error, selected runtime) of a kernel config as /character/runtime reports them; error None is ready. A missing
        character is reported only once the kernel itself can run."""
        selected = None
        h = HARNESSES.get(config["backend"])
        if h:
            entry = next(row for row in available if row["id"] == config["backend"])
            if not entry["available"]:
                error = 'runtime_discovery_pending' if pending and entry['reason'] != 'plugin_off' else entry["reason"]
            elif not self.session_factory_override:
                if h.discovery_name:
                    selected = self._selected_runtime(config, wait=wait)
                    if selected is None:
                        error = ('runtime_probe_pending' if not wait and self.discovery is not None
                                 and config['executable'] and os.access(config['executable'], os.X_OK) else
                                 "local_runtime_missing")
                    elif not selected["entry_supported"]:
                        error = "runtime_protocol_unavailable"
                    elif config["auth_source"] == "existing_login" and not selected["authenticated"]:
                        error = "native_login_required"
                    elif config["auth_source"] == "product_login":
                        signed_in = self.logins.signed_in(config["backend"], selected["path"], wait)
                        error = "product_login_checking" if signed_in is None else None if signed_in else "product_login_required"
                elif config["backend"] == "acp":
                    error = self._acp_error(config, wait)
                elif h.provider is None:
                    if config["runtime_source"] == "local" and (not config["executable"] or
                            not os.access(config["executable"], os.X_OK)):
                        error = "local_node_missing"
                    elif config["provider"] and not config["model"]:
                        error = "pi_provider_model_required"
                if h.provider is None and error is None:
                    try:
                        self._pi_connection(config)
                    except ValueError as failure:
                        error = str(failure)
                # pi's existing_login is the credential Agentic Complex holds, not a native login. DeepSeek Harness's key: _acp_error.
                if (config["auth_source"] == "api_key" and config["backend"] != "acp" or
                        h.provider is None and config["auth_source"] == "existing_login") and error is None:
                    try:
                        self._credential(config)
                    except ValueError as failure:
                        error = str(failure)
            if error is None and (self.server.no_character or plugins.on("light_ai") and self.server.mouth is None):
                error = NO_CHARACTER_CONTEXT
        return error, selected

    def _acp_error(self, config, wait):
        agent = acp_agent(config)
        if agent is None:
            return "acp_agent_missing"
        if agent["id"] == deepseek.AGENT_ID:
            return deepseek.acp_error(
                config, agent, wait,
                key=self.deepseek_key() if config["auth_source"] == "api_key" else None,
                signed_in_fn=self.logins.signed_in)
        probe = self._acp_probes.get(agent["id"])
        if probe is not None and not probe["ok"]:
            return "acp_auth_required"
        if self._acp_logins.get(agent["id"]) is False and (probe is None or probe["auth_methods"]):
            return "acp_auth_required"
        return None

    def deepseek_key(self):
        """The DeepSeek API key saved under 「AI 账号」, or None."""
        return ((self.server.models.snapshot() if self.server.models else {}).get("backends", {}).get("deepseek") or {}).get("api_key") or None

    def _acp_signed_in(self, agent_id, signed_in):
        self._acp_logins[agent_id] = signed_in
        self._acp_probes.pop(agent_id, None)

    def login(self, action, body):
        """POST /character/login/<action>: start, cancel or log out the sign-in of the saved kernel: Codex or Claude Code
        in the app's own profile (product_login), or the ACP agent in its own login. `method_id` picks an ACP method."""
        if set(body) - ({"method_id"} if action == "start" else set()) or not isinstance(body.get("method_id", ""), str):
            raise ValueError("invalid_payload")
        if action == "cancel":
            return self.logins.cancel()
        config = self.settings.snapshot()
        if config["backend"] == "acp":
            agent = acp_agent(config)
            if agent is None:
                raise ValueError("acp_agent_missing")
            if agent["id"] == deepseek.AGENT_ID:
                return deepseek.login_action(action, config, agent, self.logins)
            if action == "logout":
                return self.logins.logout("acp", agent=agent)
            from character_agent.harness.acp_agents import probe
            methods = probe(agent["command"], agent.get("env"))["auth_methods"]
            # Without a pick, the first method that takes no API key or gateway (input the page does not collect): the page
            # lists the methods only after a probe.
            method = next((m for m in methods if m.get("id") == body["method_id"]) if "method_id" in body else
                          (m for m in methods if not {"api-key", "gateway"} & set(m.get("_meta") or {})), None)
            if method is None:
                raise ValueError("unknown_auth_method")
            return self.logins.start("acp", agent=agent, method=method)
        if config["auth_source"] != "product_login":
            raise ValueError("product_login_not_selected")
        selected = self._selected_runtime(config)
        if selected is None:
            raise ValueError("local_runtime_missing")
        if action == "logout":
            return self.logins.logout(config["backend"], selected["path"])
        return self.logins.start(config["backend"], selected["path"])

    def local_kernels(self):
        """{kernels}: one row each for Codex, Claude Code and DeepSeek Harness, `state` the best of its installs: ready
        (signed in), signed_out, unsupported (its version has no protocol agentd speaks) or missing. With harness_bridge
        off it probes once here, for the first-run guide to offer them."""
        from character_agent.harness import acp_agents
        discovery = self.discovery or DiscoveryService(path=self.state_dir / "runtime-discovery.json")
        rows = {backend: {"backend": backend, "acp_agent": None, "name": HARNESSES[backend].title, "version": None,
                          "state": "missing"} for backend in ("codex", "claude")}
        order = ("missing", "unsupported", "signed_out", "ready")
        for row in discovery.scan(refresh=True)["runtimes"]:
            kept = rows.get(DISCOVERED.get(row["backend"], row["backend"]))
            state = "unsupported" if not row["entry_supported"] else "ready" if row["authenticated"] else "signed_out"
            if kept is not None and order.index(state) > order.index(kept["state"]):
                kept.update(version=row["version"], state=state)
        dsh = deepseek.local_kernel_row(acp_agents.find_local(), signed_in_fn=acp_agents.deepseek_signed_in)
        return {"kernels": [*rows.values(), dsh]}

    def acp_agents(self, refresh=False):
        """Local ACP agents (initialize-probed on refresh) and the registry's npx/uvx ones, which are never run here."""
        from concurrent.futures import ThreadPoolExecutor
        from character_agent.harness import acp_agents
        local, launchable = acp_agents.find_local(), acp_agents.launchable()
        if refresh and local:
            def probe(agent):
                profile = acp_agents.profile_env() if agent["id"] == "claude-acp" else {}
                env = {"PATH": acp_agents.search_path(), **profile}
                return acp_agents.probe(agent["command"], env, timeout=10)
            with ThreadPoolExecutor(max_workers=len(local)) as pool:
                probes = dict(zip((a["id"] for a in local), pool.map(probe, local)))
            with self._lock:
                self._acp_probes = probes
        versions = {agent["id"]: agent["version"] for agent in acp_agents.registry()["agents"]}
        rows = []
        for agent in local + launchable:
            probe = self._acp_probes.get(agent["id"]) if agent["source"] == "local" else None
            info = probe["agent_info"] if probe and isinstance(probe["agent_info"], dict) else {}
            rows.append({"id": agent["id"], "name": agent["name"],
                         # A local install's version is known only from its own initialize reply.
                         "version": info.get("version") if agent["source"] == "local" else versions[agent["id"]],
                         "source": agent["source"], "command": agent["command"],
                         "probe": {key: probe[key] for key in ("ok", "agent_info", "auth_methods", "error")}
                         if probe else None,
                         "native_backend": acp_agents.NATIVE_BACKENDS.get(agent["id"])})
        path = acp_agents.search_path()
        return {"agents": rows, "npx": bool(shutil.which("npx", path=path)), "uvx": bool(shutil.which("uvx", path=path))}

    def kernel_models(self, kernel, acp_agent=None, refresh=False):
        """{kernel, models, listed_at}: the models and efforts `kernel` lists with the saved settings a session on it runs
        with; ValueError runtime_unavailable, auth_required or models_unavailable."""
        from character_agent.harness import model_list
        config = model_list.kernel_config(self.settings.snapshot(), kernel, acp_agent)
        key = (kernel, acp_agent, config["auth_source"], config["executable"])
        if kernel == "pi" and self.server.models is not None:
            # Pi lists the models of the connection saved in 「pi 账号与凭据」.
            saved = self.server.models.snapshot()
            backend = saved["backends"][saved["provider"]]
            key += (saved["provider"], backend.get("base_url"), backend.get("pi_provider"))
        with self._lock:
            cached = self._kernel_models.get(key)
        if cached and not refresh and time.monotonic() - cached[0] < model_list.CACHE_SECONDS:
            return cached[1]
        value = {"kernel": kernel, "models": model_list.listing(self, config), "listed_at": time.time()}
        with self._lock:
            self._kernel_models[key] = (time.monotonic(), value)
        return value

    def acp_install(self, agent_id):
        """The user's 安装 click: a global npm/uv install of one registry agent, so it lists as local afterwards."""
        from character_agent.harness import acp_agents
        return acp_agents.install(agent_id)

    def _web_turn(self, web_access, native, run_id, character_id, scope_id, current, egress, job_id=None, read_url=None):
        """The run's web tools under web_access and the saved search backend, less the kernel's own (native: empty on a
        restricted turn); a fetch card goes to the request inbox. read_url: the /say page whose site the run reads unasked."""
        language = self.semantic.reply()
        return WebTurn(web_access, self.web_search.backend(), observed=egress.observed, language=language, native=native,
                       consented=read_url and page_host(read_url),
                       approve=lambda title, raw_input: approved(self.interactions, run_id, title, raw_input, valid=current,
                           character_id=character_id, scope_id=scope_id, language=language, job_id=job_id))

    def _harness_permission(self, request, source, agent_name):
        """One harness permission request as an approval card; the allow_once option id once the user allows it.
        source: claude, codex, pi or acp_agent. A Claude Read in a run with a live drop scope takes no card: its
        dropped files and folders are allowed, another file in a dropped file's directory is (None, the deny reason)."""
        run_id = request["run_id"]
        run = self.store.get(run_id)
        allow = next((o["option_id"] for o in request.get("options") or []
                      if isinstance(o, dict) and o.get("kind") == "allow_once"), None)
        if run is None or allow is None:
            return None
        locations = request.get("locations")
        if source == "claude" and request.get("title") == "Read" and run["scope_id"] and self.workspace is not None and \
                isinstance(locations, list) and len(locations) == 1 and isinstance(locations[0], str) and \
                os.path.isabs(locations[0]):
            try:
                scope = self.workspace.validate_scope(run["scope_id"])
            except WorkspaceError:
                scope = None
            if (scope or {}).get("kind") != "drop":
                scope = None
            real = os.path.realpath(locations[0])
            dropped = [os.path.realpath(f["path"]) for f in (scope or {}).get("files", [])]
            answer = None
            readable = not _is_env_file(Path(real)) and Path(real).suffix.lower() in READ_SUFFIXES
            if real in dropped or readable and any(Path(real).is_relative_to(os.path.realpath(r["path"]))
                                                   for r in (scope or {}).get("roots", [])):
                answer = {"decision": "allow", "by": "drop_scope"}
            elif os.path.dirname(real) in {os.path.dirname(p) for p in dropped}:
                # The model retypes a path it was given; naming the right one keeps it from listing the folder.
                answer = {"decision": "deny", "by": "drop_scope"}
            if answer:
                trace = run_trace(self.server, run_id)
                if trace:
                    self.server._step(trace, "approval.decided", new_span_id(), attrs={
                        "request_id": request.get("request_id"), "kernel": source, "tool": "Read", **answer})
                return allow if answer["decision"] == "allow" else \
                    (None, self.server.egress.observed("Not a dropped file. The dropped files are: " + ", ".join(dropped)))
        # The card is stored and shown: its command may carry a credential.
        preview = {"source": source, "agent": agent_name, "title": request.get("title"), "kind": request.get("kind"),
                   "locations": request.get("locations"),
                   "raw_input": json.loads(self.server.egress.user_text(json.dumps(request.get("raw_input"), ensure_ascii=False)))}
        if isinstance(preview["title"], str): preview["title"] = self.server.egress.user_text(preview["title"])
        dangerous, rule = harness_danger(request)
        # The kernel's own calls (its MCP servers among them) pass no tool gateway; the turn trace records this card.
        trace = run_trace(self.server, run_id)
        span, opened = new_span_id(), time.monotonic()
        attrs = {"request_id": request.get("request_id"), "kernel": source,
                 "tool": str(preview["title"] or "").split(":", 1)[0][:128] or None}
        if trace:
            self.server._step(trace, "approval.opened", span, attrs=attrs,
                              texts={"input": json.dumps(preview["raw_input"], ensure_ascii=False)})
        try:
            self.interactions.approve(run_id, preview,
                valid=lambda: (self.store.get(run_id) or {}).get("state") in ("running", "awaiting_approval"),
                character_id=run["character_id"], scope_id=run["scope_id"], language=self.semantic.reply(),
                dangerous=dangerous, danger_rule=rule)
            answer = {"decision": "allow", "by": "card"}
        except ValueError as error:
            answer = {"decision": "deny", "by": "card"} if str(error) == "approval_denied" else {"reason": str(error)}
        if trace:
            self.server._step(trace, "approval.decided" if "by" in answer else "approval.retired", span,
                              duration_ms=round((time.monotonic() - opened) * 1000), attrs={**attrs, **answer})
        return allow if answer.get("decision") == "allow" else None

    def capability(self):
        """No process or network probe from polling diagnostics."""
        status = self._last_public
        if status is None:
            return {"state": "unknown", "reason": "runtime_not_scanned"}
        return {"state": "configured" if status["ready"] else "unavailable", "reason": status["error"]}

    def retention(self):
        """Seconds history is kept under the history_retention setting; None keeps it all."""
        return RETENTION[self.settings.snapshot()["history_retention"]]

    def _egress(self):
        return self.server.egress or self.server.mouth.egress

    def busy(self):
        return bool(self.runtime and self.runtime.busy())

    def cancel_sides(self, events, reason):
        """Interrupt the side runs of these line cancel events; the events themselves are the server's."""
        with self._lock:
            runtimes = [runtime for cancel, runtime in self._side_runtimes.values() if cancel in events]
        for runtime in runtimes:
            runtime.cancel(reason)

    def _side_runtime(self, run_id):
        with self._lock:
            return self._side_runtimes.get(run_id, (None, None))[1]

    def _foreground_brief(self):
        foreground = self.runtime
        with foreground._lock if foreground else self._lock:
            active = dict(foreground._active) if foreground and foreground._active else None
        if active is None:
            return ''
        task = self.server.tasks.get(active['task_id']) if active.get('task_id') and self.server.tasks else None
        items = self.store.items(active['run_id'])
        plan = next((item['summary'] for item in items if item['item_id'] == active['run_id'] + ':plan'), None)
        results = {item['parent_item_id']: item['summary'] for item in items if item['kind'] == 'tool_result'}
        steps = [{'tool': item['name'], 'summary': item['summary'],
                  'state': 'failed' if 'Tool failed' in (results.get(item['item_id']), item['summary'])
                  or (item['summary'] or '').endswith('; failed')
                  else 'done' if item['item_id'] in results or item['status'] == 'completed' else 'running'}
                 for item in items if item['kind'] == 'tool_call']
        if not steps:
            # Harnesses that record no tool items (Pi, Claude) leave the tool names in the run's events.
            started = {}
            for event in self.store.tool_events(active['run_id']):
                if event['kind'] == 'tool_started':
                    started[event['tool_call_id']] = {'tool': event['tool'], 'summary': None, 'state': 'running'}
                elif event['tool_call_id'] in started:
                    started[event['tool_call_id']]['state'] = 'failed' if event['failed'] else 'done'
            steps = list(started.values())
        return '\nWork under way for the user (state at query time): ' + json.dumps({
            'run_id': active['run_id'], 'request': self._foreground_request,
            'task': {'title': task['title'], 'state': task['state']} if task else None, 'plan': plan,
            'latest_step': steps[-1] if steps else None, 'steps_done': sum(step['state'] == 'done' for step in steps),
            'waiting_for_approval': [{'title': card['title'], 'waited_s': card['waited_s']}
                                     for card in self.interactions.pending_approvals() if card['run_id'] == active['run_id']]},
            ensure_ascii=False)

    def delivered(self, history, line_id):
        # A run compares the history as the harness gets it.
        projected = _egressed(copy.deepcopy(history), self._egress())
        # Each read once: configure and shutdown replace them without the mouth lock.
        for runtime in (self.runtime, self._embodied):
            if runtime:
                runtime.delivered(projected)
        if line_id == self._main_line:
            # What the line saw and its own turn; a side line's turn added meanwhile stays unheard.
            seen, replies = self._main_seen
            own = [reply.turn for reply in replies if reply.turn is not None]
            self._main_heard = [turn for turn in history if any(turn is t for t in [*seen, *own])]
        if line_id == self._embodied_line:
            seen, replies = self._embodied_seen
            own = [reply.turn for reply in replies if reply.turn is not None]
            self._embodied_heard = [turn for turn in history if any(turn is t for t in [*seen, *own])]

    def configure(self, data):
        # One save at a time: each checks and merges onto what the one before it saved.
        with self._configure_lock:
            self._configure(data)
        return self.runtime_snapshot(wait=True)

    def _configure(self, data):
        if not isinstance(data, dict):
            raise ValueError("invalid_runtime_settings")
        def merged(base):
            # The executable and model belong to the kernel they were picked for, as in RuntimeSettings.route; the model
            # waits in models_by_backend until the user comes back to its kernel.
            backend = data.get("backend", base["backend"])
            carried = {"executable": None, "model": base["models_by_backend"].get(backend, ""),
                       "models_by_backend": {**base["models_by_backend"], base["backend"]: base["model"]}} \
                if backend != base["backend"] else {}
            return RuntimeSettings.validate({**base, **carried, **data})
        with self._lock:
            old = self.settings.snapshot()
            config = merged(old)
            if config["scope_id"] and self.workspace is not None:
                try:
                    self.workspace.validate_scope(config["scope_id"])
                except WorkspaceError as error:
                    # A saved default that can never validate again does not block saving other settings.
                    if "scope_id" in data or error.code not in ("scope_expired", "scope_revoked", "unknown_scope"):
                        raise
                    config = {**config, "scope_id": None}
            # Unchanged, or retention (read at each cleanup) and reply language (read at each turn) only: the running
            # runtime keeps going. Compared and saved under the lock, so a PUT read before another change cannot write
            # back stale settings.
            kept = ("history_retention", "reply_language")
            keep = {**old, **{key: config[key] for key in kept}} == config
            if keep:
                self.settings.save(config)
                if self._runtime_config is not None:
                    self._runtime_config.update({key: config[key] for key in kept})
                if self._embodied_config is not None:
                    self._embodied_config.update({key: config[key] for key in kept})
        if keep:
            return
        if self.jobs and old["interactive_tools"] and not config["interactive_tools"]:
            self.jobs.cancel_all('tools_disabled')
        self.cancel("runtime_changed")
        with self._lock:
            # Another PUT may have saved while this one waited for the turn: apply this request onto what it saved.
            fresh = self.settings.snapshot()
            if fresh != old:
                config = merged(fresh)
            if self.runtime:
                self.runtime.close()
                self.runtime = None
            self.settings.save(config)
            self._runtime_config = None
        if self.jobs and old["interactive_tools"] and not config["interactive_tools"]:
            # A job started while this waited for the turn read the settings from before this save.
            self.jobs.cancel_all('tools_disabled')
        self._drop_embodied()
        self._drop_side_spare()
        if self.on_configured:
            self.on_configured()

    def continue_interaction(self, ident, revision):
        card = self.interactions.get(ident)
        if card is None: raise ValueError('interaction_version_changed')
        runtime = self._background_runtimes.get(card['run_id'], (None, None))[1]
        runtime = runtime or self.runtime
        if runtime and runtime._active and runtime._active['run_id'] == card['run_id']:
            with runtime._serial: pass
        # Match server.say's lock order. Never wait for a worker while holding
        # the turn fence: cancellation must remain able to release that worker.
        routes = self.public()['routes'] if card['data'] and not card['data']['job_id'] else None
        with self.server._switch_lock, self.server._turn_lock:
            row = self.interactions.claim(ident, revision)
            try:
                data = row['data']
                run = self.store.get(row['run_id'])
                if run is None or run['state'] == 'cancelled': raise ValueError('interaction_cancelled')
                if run and run['state'] not in ('completed', 'failed', 'interrupted', 'cancelled', 'waiting_user'): raise ValueError('interaction_still_running')
                if not data['job_id'] and row['conversation_id'] != self.server.history.conversations.active:
                    raise ValueError('conversation_not_active')
                if data['character_id'] != self.server.character: raise ValueError('interaction_character_changed')
                if (data['scope_id'] or data['job_id']) and self.workspace is None:
                    raise ValueError('plugin_off')
                if data['scope_id']: self.workspace.validate_scope(data['scope_id'])
                if self.tools.ledger.unsettled(row['run_id']): raise ValueError('effect_unknown')
                checkpoint = self.store.load_checkpoint(run_id=row['run_id'])
                if checkpoint is None: raise ValueError('checkpoint_missing')
                if not checkpoint.get('pending_tool'): raise ValueError('checkpoint_question_missing')
                # The checkpoint hands the answer to the resumed harness prompt.
                checkpoint['pending_tool']['result'] = {'answers': {key: [self.server.egress.user_text(value) for value in values]
                                                                    for key, values in row['answer']['answers'].items()}}
                if not self.store.checkpoint(row['run_id'], checkpoint['task_id'], checkpoint):
                    raise ValueError('interaction_cancelled')
                # Includes synchronous privacy invalidation during checkpoint validation.
                claimed = self.interactions.get(ident)
                current_run = self.store.get(row['run_id'])
                if claimed is None or claimed['state'] != 'resuming' or claimed['revision'] != revision + 1 or \
                        current_run is None or current_run['state'] == 'cancelled':
                    raise ValueError('interaction_cancelled')
                if data['job_id']:
                    value = self.resume_job(data['job_id'], use_current_backend=True)
                    code = 202
                elif checkpoint['task_id'] and data['scope_id'] and (checkpoint.get('expected_outputs') or checkpoint.get('planned_outputs')):
                    task = self.server.tasks.get(checkpoint['task_id']) if self.server.tasks else None
                    if not task or task['state'] != 'waiting_user':
                        raise ValueError('interaction_cancelled')
                    # Answering authorizes this saved task to continue. Give the worker the original
                    # checked checkpoint instead of asking a new foreground model to re-plan it.
                    route = routes['background']
                    if not route['ready']: raise KernelNotReady(route['error'], route['backend'])
                    value = self.submit_job(task['title'][:200], checkpoint['goal'], checkpoint['goal'], config=self.settings.snapshot(),
                        scope_id=data['scope_id'], character_id=data['character_id'], source_run_id=row['run_id'],
                        resume_run_id=row['run_id'], expected_outputs=checkpoint.get('expected_outputs'),
                        conversation_id=row['conversation_id'])
                    code = 202
                else:
                    if self.busy(): raise ValueError('character_busy')
                    code, value = self.server.say(checkpoint['goal'],
                        scope_id=data['scope_id'], resume_run_id=row['run_id'], ready_chat=routes['chat'])
                if code == 202:
                    # Product-owned lineage lets a stop racing after dispatch find
                    # this exact continuation, including before its worker starts.
                    continuation = {'run_id': value['run_id'],
                        'generation': value.get('generation', self.server.turn_generation),
                        'conversation_id': row['conversation_id'], 'character_id': data['character_id'],
                        'job_id': value.get('job_id') or data['job_id'], 'dispatch_epoch': self._continuation_epoch}
                    with self.store.lock:
                        current_run = self.store.get(row['run_id'])
                        if current_run:
                            result = dict(current_run['result'] or {})
                            result['continuation'] = continuation
                            self.store.db.execute('UPDATE character_runs SET result=? WHERE run_id=?',
                                (json.dumps(result), row['run_id']))
                            self.store.db.commit()
                self.interactions.settle(ident, code == 202)
                return code, value
            except Exception:
                self.interactions.settle(ident, False)
                raise

    def _permitted(self, source, row=None):
        server = self.server
        if source in ('observations','task_context') and self.observations:
            return self.observations.allowed()
        if source == 'briefs':
            return not server.resetting and not server.observation_paused()
        if source == "task_context": source = "behavior"
        if server.resetting:
            return False
        if source in ("history", "commitments"):
            return True
        if source in ('sessions', 'tasks', 'days'):  # without a row: whether the source is open at all
            return work_row_allowed(server, row or {'requires': []})
        if source == "memory":
            if row and row.get("source") not in ("asserted_by_user", "confirmed_by_user"):
                return server.page_text_allowed() and not server.observation_paused()
            return True
        if source == 'episodes' and row:
            requirements = {r for t in row.get('threads',[]) for r in t.get('requires',[])}
            if requirements and server.observation_paused(): return False
            permissions = server.consent.snapshot()[0]
            if any(not permissions.get(r,False) for r in requirements): return False
            try:
                scopes = {v for t in row.get('threads', []) for v in t.get('scope_ids', [])}
                if scopes and self.workspace is None: return False
                for scope in scopes: self.workspace.validate_scope(scope)
            except ValueError: return False
            return True
        if server.observation_paused() or not server.page_text_allowed():
            return False
        return source in ("episodes", "behavior")

    def _behavior(self):
        server = self.server
        if not self._permitted("behavior") or server.attention is None:
            return {"available": False}
        scene = server.activity()
        snapshot = server.attention.focus_snapshot()
        at = (snapshot or {}).get("observed_at")
        if not scene or not isinstance(at, (int, float)):
            return {"available": False}
        return {**scene, "available": True, "observed_at": at, "expires_at": at + 120}

    def knowledge(self, temporary=False, character_id=None):
        s = self.server
        permitted = (lambda source, row=None: source == "memory" and
                     (row is None or row.get("source") in ("asserted_by_user", "confirmed_by_user")) and not s.resetting) if temporary else self._permitted
        return KnowledgeService(s.memory, s.history, s.episodes, s.commitments,
            egress=s.egress, permitted=permitted, character_id=character_id or s.character, behavior_context=self._behavior,
            task_understanding=(lambda: self.observations.task_understanding_context(character_id))
                if not temporary and self.observations else None,
            observation_briefs=self.observation_briefs if not temporary else None,
            observations=self.observations if not temporary else None,
            worklog=s.worklog if not temporary else None)

    def _desktop_task_modes(self, config):
        """The modes desktop_task can run in now on config's computer route; () without a bridge."""
        bridge = self.server.computer_control
        return self._can_run_desktop_task(RuntimeSettings.route(config, 'computer'), bridge) if bridge else ()

    def _can_run_desktop_task(self, config, bridge):
        from tool_gateway.computer_toolset import available
        # The computer route's own readiness; never waits on a login.
        if config['backend'] == 'acp' and self._acp_error(config, False):
            return ()
        probe = self._acp_probes.get(config['acp_agent']) if config['backend'] == 'acp' else None
        return available(config, bridge, probe and probe['capabilities'])

    def _avatar_motions(self):
        """(avatar_motions_list's rows, ids of the playable rows the user switched off): the performer's rows minus the
        current chooser's missing and switched-off ones; ([], set()) without a performer."""
        motion, chooser = self.server.motion, self.server.spatial.chooser
        if motion is None:
            return [], set()
        rows = [m for m in motion.motions() if chooser is None or m['id'] not in chooser.pack.missing]
        off = {m['id'] for m in rows if chooser is not None and not chooser.switches.get(m['id'], True)}
        return [m for m in rows if m['id'] not in off], off

    def _native(self, name, args, *, run_id, is_current):
        if not is_current():
            return {"error": {"code": "run_cancelled"}}
        if name == 'avatar_facing_status':
            if not isinstance(args,dict) or set(args)-{'behavior_id'} or 'behavior_id' in args and \
                    (not isinstance(args['behavior_id'],str) or not 1<=len(args['behavior_id'])<=64):
                return {'error':{'code':'invalid_arguments'}}
            return self.server.spatial.facing_status(args.get('behavior_id'))
        if name == 'avatar_face':
            from observation.facing_decisions import validate
            try:
                if not isinstance(args,dict) or set(args)-{'yaw_degrees','reason','hold_seconds'}:raise ValueError()
                value={'yaw_degrees':args.get('yaw_degrees'),'reason':args.get('reason'),'hold_seconds':args.get('hold_seconds',10)}
                validate(value)
                if self.server.facing_decisions:self.server.facing_decisions.defer(value['hold_seconds'])
                trace = run_trace(self.server, run_id)
                linkage = {'trace_id': trace['trace_id'], 'trace_turn_id': run_id,
                           'trace_epoch': (trace['reset'], trace['history'], trace['trace_generation'])} if trace else {}
                result = self.server.spatial.request_facing(value['yaw_degrees'], value['reason'], value['hold_seconds'],
                                                           valid=is_current, **linkage)
                if trace and result.get('accepted'):
                    self.server._step(trace, 'behavior.dispatched', new_span_id(),
                        attrs={'behavior_id': result['behavior_id'], 'behavior_type': 'face'})
                return result
            except (ValueError,TypeError):return {'error':{'code':'invalid_facing_decision'}}
        if name == 'avatar_motions_list':
            if args != {}:
                return {'error':{'code':'invalid_arguments'}}
            return {'motions': self._avatar_motions()[0]}
        if name == 'avatar_motion':
            if not isinstance(args,dict) or set(args)!={'action_id','reason'} \
                    or not all(isinstance(v,str) for v in args.values()) \
                    or not 1<=len(args['action_id'])<=64 or not 1<=len(args['reason'])<=200:
                return {'error':{'code':'invalid_arguments'}}
            listed, off = self._avatar_motions()
            if args['action_id'] in off:
                return {'accepted':False,'reason':'switched_off'}
            if args['action_id'] not in {m['id'] for m in listed}:
                return {'accepted':False,'reason':'unknown_action'}
            trace = run_trace(self.server, run_id)
            linkage = {'trace_turn_id': run_id,
                       'trace_epoch': (trace['reset'], trace['history'], trace['trace_generation'])} if trace else {}
            result = self.server.motion.play_action(args['action_id'],
                generation=trace['generation'] if trace else self.server.turn_generation,
                trace_id=trace['trace_id'] if trace else new_trace_id(),
                asked=trace is not None and trace['source'] in ('text', 'voice'), **linkage)
            if trace and result['accepted']:
                self.server._step(trace, 'behavior.dispatched', new_span_id(),
                    attrs={'behavior_id': result['behavior_id'], 'behavior_type': 'perform'})
            return result
        if name == 'avatar_move':
            from motion.performer import MOVES, move_spec
            if not isinstance(args,dict) or set(args)!={'where','reason'} or args['where'] not in MOVES \
                    or not isinstance(args['reason'],str) or not 1<=len(args['reason'])<=200:
                return {'error':{'code':'invalid_arguments'}}
            stage = self.server.spatial.motion_stage()
            if stage is None:
                return {'accepted':False,'reason':'no_stage'}
            trace = run_trace(self.server, run_id)
            linkage = {'trace_turn_id': run_id,
                       'trace_epoch': (trace['reset'], trace['history'], trace['trace_generation'])} if trace else {}
            spec = move_spec(args['where'], stage, trace['generation'] if trace else self.server.turn_generation,
                             trace['trace_id'] if trace else new_trace_id(), linkage,
                             trace is not None and trace['source'] in ('text', 'voice'))
            if spec is None:
                return {'accepted':False,'reason':'already_there'}
            admitted, reason = self.server.spatial.offer(spec)
            if not admitted:
                return {'accepted':False,'reason':reason}
            if trace:
                self.server._step(trace, 'behavior.dispatched', new_span_id(),
                    attrs={'behavior_id': spec['behavior_id'], 'behavior_type': 'short_walk'})
            return {'accepted':True,'behavior_id':spec['behavior_id']}
        if name == 'avatar_outfits_list':
            return {'error':{'code':'invalid_arguments'}} if args != {} else self.looks.outfits()
        if name == 'avatar_outfit':
            return self.looks.change(args)
        self.tools.verdict(run_id, name, self.tools.policy.desktop(name))
        if name == 'desktop_task':
            from tool_gateway.computer_toolset import run_desktop_task
            config = RuntimeSettings.route(self.settings.snapshot(), 'computer')
            mode = args.get('mode', 'act') if isinstance(args, dict) else None
            if mode not in self._can_run_desktop_task(config, self.server.computer_control):
                return {'error': {'code': 'desktop_task_unavailable'}}
            actor = 'desktop-task-' + uuid.uuid4().hex
            guide = self.server.guide

            class Metered:
                """The sub-run's session, keeping its last result event for the usage record once the task ends."""
                def __init__(self, session):
                    self.session, self.result = session, None

                def stream(self, *a, **kw):
                    for event in self.session.stream(*a, **kw):
                        if event.get('type') == 'result':
                            self.result = event
                        yield event

                def close(self):
                    self.session.close()
            opened = []

            def session_factory(definitions, sub):
                # The sub-run reads untrusted screenshots: no harness tools and no workspace beyond the leased window.
                opened.append(Metered(self._session_factory(definitions, sub, actor,
                    native_tools=False, private_workspace=True, max_turns=sub.get('max_turns'))))
                return opened[-1]
            started = time.monotonic()
            try:
                with self.tools.desktop.task(run_id):
                    return run_desktop_task(lambda method, params, **options: self.tools.desktop.computer_call(
                        SessionKey('character', run_id, None), method, params, guide=guide, is_current=is_current, **options), args,
                        config=config, session_factory=session_factory,
                        is_current=is_current, report=lambda event: self.tools.report('desktop.task_member', event, run_id),
                        clear=lambda: guide.clear('guide_end'))
            finally:
                from character_agent.services.semantic import usage_attrs
                from types import SimpleNamespace
                for member in opened:
                    result = member.result or {}
                    usage, model = result.get('usage') or {}, result.get('model') or self._model(config)
                    status = 'completed' if result.get('success') else 'cancelled' if not is_current() else 'failed'
                    h = HARNESSES.get(config['backend'])
                    provider = h.provider if h and h.provider else config.get('provider') or 'unknown'
                    if self.server.usage:
                        self.server.usage.record(model, 'desktop_task', SimpleNamespace(**usage), status=status,
                            provider=provider, channel=config['backend'] + '_' + config['auth_source'],
                            cost_usd=result.get('cost_usd'), cost_source='sdk_estimate' if result.get('cost_usd') is not None else None)
                    attrs = usage_attrs('desktop_task', config['backend'], model, status, usage, result.get('cost_usd'),
                                        round((time.monotonic() - started) * 1000))
                    trace = run_trace(self.server, run_id)
                    if trace:
                        self.server._step(trace, 'model.usage', new_span_id(), attrs=attrs)
                    else:
                        self.server._decision('model.usage', attrs, actor)
        return self.tools.desktop.call(SessionKey("character", run_id, None), name, args, guide=self.server.guide,
                                       is_current=is_current)

    def _model(self, config):
        h = HARNESSES.get(config["backend"])
        model = config["model"] or (h.default_model if h else "")
        if not model and h and h.provider is None and not config["provider"]:
            try:
                model = self._pi_route(config)[2]
            except ValueError:
                pass
        return model

    def _pi_route(self, config):
        """(pi connection, key, model) of the provider saved in 「pi 账号与凭据」, for pi without a runtime provider."""
        from infra.secrets import ModelError
        models = self.server.models
        if models is None:
            raise NoPiConnection("pi_connection_missing")
        try:
            provider, backend, key = models.connection()
        except ModelError as error:
            if str(error) == "secret_store_unavailable":
                raise ValueError(str(error)) from error
            # Why the saved connection is no use (settings_unreadable, auth_expired, ...); a missing key is no connection.
            raise NoPiConnection("pi_connection_missing" if str(error) == "missing_api_key" else str(error)) from None
        return self._pi_mapped(config, provider, backend, key), key, backend.get("model", "")

    def _pi_mapped(self, config, provider, backend, key):
        if config["auth_source"] == "local_no_auth" and provider != "compatible":
            raise ValueError("local_no_auth_requires_compatible")
        if provider == "compatible":
            # pi's existing_login is the credential Agentic Complex holds.
            auth = "api_key" if config["auth_source"] == "existing_login" else config["auth_source"]
            value = self._pi_connection({**config, "provider": "compatible", "auth_source": auth})
        elif provider in ("anthropic", "openai", "deepseek", "xai"):
            base_url = backend["base_url"].rstrip("/")
            if base_url and api_url_problem(base_url):
                raise ValueError("invalid_api_url")
            # Pi's catalog model; the runner reroutes it only when base_url is not the catalog's.
            value = {"provider": provider, "auth_source": "api_key", "base_url": base_url}
        elif provider == "chatgpt":
            value = {"provider": "chatgpt", "auth_source": "api_key", "base_url": backend["base_url"].rstrip("/"),
                     "api": "openai-responses", "max_output_tokens": backend["max_output_tokens"]}
        elif provider == "pi_catalog" and backend["pi_provider"]:
            value = {"provider": backend["pi_provider"], "auth_source": "api_key", "base_url": ""}
        else:
            raise NoPiConnection("pi_connection_missing")
        if value["auth_source"] != "none" and not key:
            raise NoPiConnection("pi_connection_missing")
        return value

    def _pi_connection(self, config):
        provider = config["provider"]
        if not provider:
            value, _, model = self._pi_route(config)
            if not (config["model"] or model):
                raise ValueError("select_model")
            return value
        from character_agent.services.providers import PROFILES, connection
        if provider in PROFILES:
            return connection(provider, self.server.models.snapshot(), config['auth_source'])
        if provider != "compatible":
            if config["auth_source"] == "local_no_auth":
                raise ValueError("local_no_auth_requires_compatible")
            value = {"provider": provider, "auth_source": config["auth_source"]}
            if config["auth_source"] == "api_key":
                # The saved key belongs to the saved endpoint; the runner reroutes the catalog provider to it.
                value["base_url"] = self.server.models.snapshot()["backends"].get(provider, {}).get("base_url", "").rstrip("/")
            return value
        from infra.urls import is_loopback
        compatible = self.server.models.snapshot()["backends"]["compatible"]
        endpoint = self.server.models.llm_url
        if endpoint is None:
            raise ValueError("llm_service_off")
        auth = "none" if config["auth_source"] == "local_no_auth" else config["auth_source"]
        if auth == "none" and not is_loopback(endpoint):
            raise ValueError("unauthenticated_provider_requires_loopback")
        if auth == "existing_login":
            raise ValueError("native_login_requires_native_provider")
        return {"provider": "compatible", "auth_source": auth, "base_url": endpoint, "api": "openai-completions",
                "supports_images": compatible["supports_images"], "max_output_tokens": compatible["max_output_tokens"]}

    def _pi_ready(self, event):
        self._pi_facts = {key: event[key] for key in ("sdk_version", "builtin_tools", "builtin_tools_unavailable", "shell",
                                                       "tool_approval", "workspace_dir")}

    def _catalog_priced(self, config, wait=True):
        """Whether Pi's offline catalog prices the main connection's model; only then does Pi count USD and stop a run at
        max_budget_usd. wait False never runs the catalog's subprocess: False until a background read, which pokes
        the runtime notice when done, has the answer."""
        provider = self._pi_connection(config)["provider"]
        with self._lock:
            known = self._pi_prices.get(provider)
            unread = known is None or known[1] is None and time.monotonic() - known[0] >= PRICES_RETRY_SECONDS
            if unread and not wait and provider not in self._pi_pricing:
                self._pi_pricing.add(provider)
                threading.Thread(target=self._read_prices, args=(provider, True), name="pi-catalog-prices",
                                 daemon=True).start()
        if unread and wait:
            known = self._read_prices(provider)
        return bool(known and known[1] and known[1].get(self._model(config), False))

    def _read_prices(self, provider, background=False):
        """(monotonic time, {model id: priced}) of Pi's catalog for provider, None in place of the prices when it fails."""
        try:
            try:
                prices = {m["id"]: m["priced"] for m in pi_catalog(self, provider)["models"]}
            except (ValueError, OSError):
                # A runtime that cannot list its catalog runs no session either; /character/runtime still answers.
                prices = None
            value = (time.monotonic(), prices)
            with self._lock:
                self._pi_prices[provider] = value
        finally:
            if background:
                with self._lock:
                    self._pi_pricing.discard(provider)
        if background:
            self._runtime_changed()
        return value

    def _session_factory(self, definitions, config, actor_id=None, native_tools=True, max_turns=None, private_workspace=False,
                         spoken=False, retry=True):
        """native_tools False: the harness's own tools stay off (semantic work, read-only role turns).
        max_turns: a semantic purpose's turn ceiling; None keeps the harness default.
        retry False: Pi does not retry a failed model call; the other kernels keep their own."""
        if not plugins.on("light_ai" if config["backend"] == "pi" else "harness_bridge"):
            raise ValueError("plugin_off")
        if self.session_factory_override:
            return self.session_factory_override(definitions)
        # An ACP agent's key reaches it through its own launch (registry.acp_launch).
        key = self._credential(config) if config["auth_source"] == "api_key" and config["backend"] != "acp" else ""
        runner_root = paths.runner(self.state_dir) / config["backend"]
        if actor_id: runner_root = runner_root / 'jobs' / actor_id
        # private: an empty directory of the actor's own, never the user's workspace
        workspace = runner_root / "workspace" if private_workspace else self.settings.workspace()
        if private_workspace:
            workspace.mkdir(mode=0o700, parents=True, exist_ok=True)
        common = dict(state_dir=runner_root,
            api_key=key, model=self._model(config), workspace_dir=str(workspace), native_tools=native_tools)
        # Only Pi's config has a turn ceiling; the semantic service counts tool calls for every harness.
        if max_turns is not None and config["backend"] == "pi":
            common["max_turns"] = max_turns
        if not retry and config["backend"] == "pi":
            common["retry"] = False
        # Pi has no web tool of its own.
        if config["backend"] != "pi":
            common["web_access"] = config["web_access"]
        return HARNESSES[config["backend"]].session(self, config, common, definitions)

    def prewarm(self):
        """Start the chat runtime's harness session ahead of the next typed turn, which takes it over."""
        with self._lock:
            if self._closing or self.server.closing:
                raise ValueError("shutting_down")
            runtime = self._ensure_runtime("chat")
            backend = self._runtime_config["backend"]
        # The tools a remembered typed turn on the main session runs with (_prepare's native).
        native = True
        self._turn.native_tools = native and own_tools_in_chat(backend)
        try:
            session = runtime.warm_session(harness_tools=native)
        finally:
            del self._turn.native_tools
        if session is not None:
            try:
                session.prewarm()
            finally:
                with self._lock:
                    # A settings, credential or history change meanwhile closed this session or the runtime it belongs to.
                    retired = self._closing or self.server.closing or self.runtime is not runtime or runtime._session is not session
            if retired:
                raise ValueError("runtime_changed")
        self._fill_side_spare()

    def _fill_side_spare(self):
        """Start a side line's runtime and its session ahead of that line, unless one is held already; one that cannot
        start leaves the next side line to start its own."""
        config, character = RuntimeSettings.route(self.settings.snapshot(), 'chat'), self.server.character
        with self._lock:
            if self._closing or self._side_spare is not None:
                return
        runtime = self._line_runtime(config, 'side-' + uuid.uuid4().hex, {})
        # A side line runs without the harness's own tools (_prepare's native).
        self._turn.native_tools = False
        try:
            runtime.warm_session(harness_tools=False).prewarm()
        except (HarnessError, ValueError) as error:
            runtime.close()
            logging.getLogger(__name__).info('side spare not started: %s', error)
            return
        finally:
            del self._turn.native_tools
        with self._lock:
            # A switch drops only the spare already held; one started for the character before it lands here.
            keep = not self._closing and self._side_spare is None and self.server.character == character \
                and RuntimeSettings.route(self.settings.snapshot(), 'chat') == config
            if keep:
                self._side_spare = (config, character, runtime)
        if not keep:
            runtime.close()

    def _take_side_spare(self, config):
        """Under self._lock: the spare side runtime if it was started for this config and character, else None; a spare
        that was not is closed."""
        spare, self._side_spare = self._side_spare, None
        if spare is None:
            return None
        if spare[:2] == (config, self.server.character):
            return spare[2]
        spare[2].close()
        return None

    def _drop_side_spare(self):
        with self._lock:
            spare, self._side_spare = self._side_spare, None
        if spare is not None:
            spare[2].close()

    def character_switched(self):
        """After a character switch retired the chat runtime: close her own lines' runtime and the spare started for the
        character before, and prewarm the new character's as after a settings change."""
        self._drop_embodied()
        self._drop_side_spare()
        if self.on_configured:
            self.on_configured()

    def _ensure_runtime(self, purpose="chat", current=None):
        if purpose == "chat":
            self._auto_select()
        with self._lock:
            if current and not current():
                return None
            snapshot = self.settings.snapshot()
            config = RuntimeSettings.route(snapshot, purpose)
            runtime, previous = self.runtime, self._runtime_config
            native = self.tools.registry.native_definitions(desktop=bool(self.server.computer_control),
                act=plugins.on('computer_use'), desktop_task=self._desktop_task_modes(snapshot))
            if runtime is None or config != previous or native != runtime.native_tools:
                if runtime:
                    runtime.close()
                runtime = self._line_runtime(config, None, {'native_tools': native, 'native_handler': self._native})
                if self.server.history is not None:
                    runtime.conversation_id = self.server.history.conversations.active
                self.runtime, self._runtime_config = runtime, config
            return runtime

    def _session_factory_bound(self, config, actor_id=None, spoken=False, private_workspace=False):
        return lambda definitions: self._session_factory(definitions, config, actor_id,
            native_tools=getattr(self._turn, 'native_tools', True), spoken=spoken, private_workspace=private_workspace)

    def _event(self, event, *, work_kind='foreground', job_id=None):
        event = {**event, 'work_kind': 'semantic' if str(event.get('phase', '')).startswith('semantic_') else work_kind}
        if job_id is not None:
            event['job_id'] = job_id
        with self.store.lock:
            owner = None
            if run_id := event.get('run_id'):
                owner = self.store.db.execute(
                    'SELECT conversation_id,generation,character_id FROM character_runs '
                    'WHERE run_id=? AND NOT run_is_retiring(run_id)', (run_id,)).fetchone()
                if owner is None:
                    return
            if owner and 'item_id' not in event:
                event.update(conversation_id=owner['conversation_id'], generation=owner['generation'])
            if event.get('type') == 'plan':
                self.server.feed.publish('plan', {key: value for key, value in event.items() if key != 'type'})
            else:
                self.server.feed.publish("agent_item" if 'item_id' in event else "agent_run", event)
        if owner and 'item_id' not in event and event['work_kind'] != 'semantic' and owner['character_id'] == self.server.character:
            self._role_outcome(event)
            if event.get('phase') in ('completed', 'failed'):
                self._role_worklog(event)
        if 'item_id' not in event and event.get('type') != 'plan':
            self.refresh_presentation()
            self._runtime_changed()

    def _role_outcome(self, event):
        """Her own bounded affect follows verified work, never an inferred user's emotion."""
        phase, outcome = event.get('phase'), event.get('outcome')
        kind = 'task_failed' if phase == 'failed' or phase == 'completed' and outcome == 'failed' else \
            'task_verified' if phase == 'completed' and outcome == 'succeeded' else None
        if kind is None or self.server.state is None or self.server.resetting or self.server.closing or self.server.switch:
            return
        with self._presentation_lock:
            if event['run_id'] in self._role_outcomes:
                return
            self._role_outcomes.append(event['run_id'])
            try:
                self.server.state.on_event(kind)
            except Exception as exc:
                logging.getLogger(__name__).warning('role_affect_unavailable: %s', type(exc).__name__)

    def _role_worklog(self, event):
        """One work-memory card per task of hers, updated whenever a run of it ends."""
        s = self.server
        task = s.tasks.get(event['task_id']) if s.worklog is not None and s.tasks and event.get('task_id') else None
        run = self.store.get(event['run_id'])
        # delivery_eligible is the run's remember and allow_actions; a temporary conversation leaves it 0.
        if task is None or run is None or not run['delivery_eligible'] or run['delivery_revoked'] or s.memory is not None and s.memory.paused():
            return
        if event['phase'] == 'failed' or event.get('outcome') == 'failed':
            status, authority, blockers = 'active', 'agent_claimed', [(event.get('error') or 'verification_failed')[:80]]
        elif event.get('outcome') == 'succeeded':
            status, blockers = 'done', []
            authority = 'agent_claimed' if (run['result'] or {}).get('validation_scope') == 'no_deliverable' else 'tool_verified'
        else:
            status, authority, blockers = 'active', 'agent_claimed', []
        answer = next((item['text'] for item in reversed(self.store.items(run['run_id']))
                       if item['kind'] == 'assistant_text' and item['phase'] != 'commentary'), '')
        marks = MarkerStream()
        answer = unsounded(marks.feed(answer)[0] + marks.close()[0])
        try:
            s.worklog.upsert_task({'id': 'task-role-' + task['task_id'], 'project': '',
                'title': task['title'][:40], 'goal': '', 'goal_authority': '', 'status': status, 'status_authority': authority,
                'progress': answer.strip()[:120], 'next_step': '', 'blockers': blockers,
                'first_at': run['started_at'], 'last_at': time.time(), 'requires': []}, run_id=run['run_id'])
        except Exception as exc:
            logging.getLogger(__name__).warning('role_worklog_unavailable: %s', type(exc).__name__)

    def _interaction_event(self, event):
        self.server.feed.publish('agent_interaction', event)
        self.refresh_presentation()
        if event['kind'] == 'approval' and event['state'] == 'pending' and self.server.signals is not None:
            card = self.interactions.get(event['request_id'])
            if card and card['state'] == 'pending' and card['data'].get('character_id') == self.server.character:
                self.server.signals.own_approval(event['request_id'], card['data']['preview']['title'])

    def refresh_presentation(self):
        from character_agent.services.embodiment import project
        with self._presentation_lock:
            try:
                def identity():
                    return (self.server.character, self.server.turn_generation, bool(self.server.resetting),
                            bool(self.server.closing), bool(self.server.switch))
                before = identity()
                focus = None if any(before[2:]) else project(self.store, before[0])
                if before != identity():
                    return  # A changed character/turn will publish its own authoritative view.
                self.server.registry.set_role_focus(focus, generation=before[1])
                self._presentation_fault = False
            except Exception:
                # Presentation is a read model: its failure cannot fail a tool, a turn, or the server ticker.
                # Do not log the exception text, which could contain private stored content.
                if not self._presentation_fault:
                    logging.getLogger(__name__).warning('role_presentation_unavailable')
                self._presentation_fault = True
                self.server.registry.set_role_focus(None, generation=self.server.turn_generation)

    def cancel_conversation(self, conversation_id, run_id, generation):
        with self.server._turn_lock:
            root = self.store.get(run_id)
            if root and root['conversation_id'] == conversation_id and root['generation'] == generation and \
                    isinstance(root.get('result'), dict) and root['result'].get('continuation'):
                return self._cancel_run(run_id, generation)
            side = self._side_runtime(run_id)
            if side is not None:
                self._user_stop(side, run_id=run_id, generation=generation, conversation_id=conversation_id)
            return self._cancel_conversation(conversation_id, run_id, generation)

    def _user_stop(self, runtime, **identity):
        """Before the user's stop of runtime's active run: the line it answers keeps what was shown of it (see _run_line)."""
        with runtime._lock:
            active = runtime._active
            if active and all(active[key] == value for key, value in identity.items()) and \
                    active['cancel'] in self.server._live_lines:
                self.server._user_cut.add(active['cancel'])

    def _cancel_conversation(self, conversation_id, run_id, generation):
        """Stop the foreground or side run; the conversation's background jobs stop only through their own cancel."""
        side = self._side_runtime(run_id)
        if side is not None:
            # A side run stops alone: the foreground run and the conversation's jobs keep going.
            if side.cancel('client_cancel', run_id=run_id, generation=generation, conversation_id=conversation_id) is None:
                return 409, {'error': 'run_finished'}
            self.server.cancel_run_speech(run_id)
            return 202, {'run_id': run_id, 'cancellation_requested': True}
        runtime = self.runtime
        cancelled = None
        with runtime._lock if runtime else self._lock:
            active = runtime._active if runtime else None
            if active and active['conversation_id'] == conversation_id:
                current = active
            else:
                with self.store.lock:
                    current = self.store.db.execute('SELECT run_id,generation FROM character_runs WHERE conversation_id=? ORDER BY started_at DESC LIMIT 1', (conversation_id,)).fetchone()
                if current is None and self.jobs:
                    current = next((job for job in self.jobs.store.list(limit=None) if job['conversation_id'] == conversation_id), None)
            identity = {'run_id': current['run_id'] if current else None, 'generation': current['generation'] if current else None}
            if identity != {'run_id': run_id, 'generation': generation}:
                return 409, {'error': 'run_changed', **identity}
            if runtime:
                if current is active and active['cancel'] in self.server._live_lines:
                    # The user's stop, before its line can end: the line keeps what was shown of it (see _run_line).
                    self.server._user_cut.add(active['cancel'])
                cancelled = runtime.cancel('client_cancel', run_id=run_id, generation=generation, conversation_id=conversation_id)
            run = self.store.get(run_id)
            if run and run['state'] == 'waiting_user' and \
                    not any(job['run_id'] == run_id for job in (self.jobs.store.list(limit=None) if self.jobs else ())):
                self._cancel_waiting_run(run)
        if cancelled: self.tools.desktop.release(cancelled, 'turn_cancelled')
        voiced = self.server._voiced
        if voiced and voiced[0] == run_id:  # a side reply of the same conversation still speaking goes on
            self.server.cancel_run_speech(run_id)
        return 202, {'run_id': run_id, 'cancellation_requested': True}

    def _cancel_waiting_run(self, run, error='client_cancel'):
        with self.store.lock:
            if self.store.get(run['run_id'])['state'] != 'waiting_user': return False
            self.store.finish(run['run_id'], 'cancelled', task_id=run['task_id'], dependencies=run['dependencies'],
                result={'error': error})
        if run['task_id'] and self.server.tasks and self.server.tasks.get(run['task_id'])['state'] == 'waiting_user':
            self.server.tasks.transition(run['task_id'], 'cancelled')
        if self.workspace: self.workspace.cancel_run(run['run_id'])
        self.interactions.invalidate(run_ids={run['run_id']})
        return True

    def cancel_run(self, run_id, generation):
        with self.server._turn_lock:
            return self._cancel_run(run_id, generation)

    def _cancel_run(self, run_id, generation):
        visited = set()
        for _ in range(64):
            if run_id in visited: return 409, {'error': 'continuation_changed'}
            visited.add(run_id)
            root = self.store.get(run_id)
            if root is None: break
            if root['generation'] != generation:
                return 409, {'error': 'run_changed', 'run_id': run_id, 'generation': root['generation']}
            continuation = (root.get('result') or {}).get('continuation')
            if not continuation: break
            if continuation.get('conversation_id') != root['conversation_id'] or \
                    continuation.get('character_id') != root['character_id'] or \
                    not isinstance(continuation.get('run_id'), str) or type(continuation.get('generation')) is not int:
                return 409, {'error': 'continuation_changed'}
            next_id, next_generation = continuation['run_id'], continuation['generation']
            job = None
            if continuation.get('job_id'):
                job = self.jobs.store.get(continuation['job_id'], private=True) if self.jobs else None
                # A job of no conversation runs under the run ledger's own conversation, as the runtime records it.
                owner = None if job is None else self.store.conversation_id if job['conversation_id'] is None else job['conversation_id']
                if job is None or owner != root['conversation_id'] or \
                        (job['payload'] or {}).get('character_id') != root['character_id']:
                    return 409, {'error': 'continuation_changed'}
            target = self.store.get(next_id)
            if target is not None and (target['conversation_id'] != root['conversation_id'] or
                    target['character_id'] != root['character_id'] or target['generation'] != next_generation):
                return 409, {'error': 'continuation_changed'}
            if job and (job['run_id'], job['generation']) != (next_id, next_generation) and \
                    not (target and (target.get('result') or {}).get('continuation')):
                return 409, {'error': 'run_changed', 'run_id': job['run_id'], 'generation': job['generation']}
            if target is None and not continuation.get('job_id'):
                # say has registered the cancel event before launching its thread.
                # Its generation is sufficient to avoid touching a later unrelated turn.
                if continuation.get('dispatch_epoch') != self._continuation_epoch:
                    return 409, {'error': 'run_finished'}
                cut = self.server.cancel_turn('client_cancel', generation=next_generation)
                if cut[0] == 'stale': return 409, {'error': 'run_finished'}
                return 202, {'run_id': next_id, 'cancellation_requested': True}
            run_id, generation = next_id, next_generation
        else:
            return 409, {'error': 'continuation_changed'}
        job = next((job for job in self.jobs.store.list(limit=None) if job['run_id'] == run_id), None) if self.jobs else None
        runtime = self._background_runtimes.get(run_id, (None, None))[1] if job else self._side_runtime(run_id) or self.runtime
        cancelled = None
        with runtime._lock if runtime else self._lock:
            run = self.store.get(run_id)
            current = job or run
            if current is None and runtime and runtime._active and runtime._active['run_id'] == run_id:
                current = runtime._active
            if current is None: return 404, {'error': 'unknown_run'}
            if current['generation'] != generation:
                return 409, {'error': 'run_changed', 'run_id': current['run_id'], 'generation': current['generation']}
            if run and run['state'] not in ('running', 'waiting_user') or job and job['state'] not in ('queued', 'running', 'waiting_user'):
                return 409, {'error': 'run_finished'}
            if not job or run is not None:
                if runtime: self._user_stop(runtime, run_id=run_id, generation=generation)
                cancelled = runtime.cancel('client_cancel', run_id=run_id, generation=generation) if runtime else None
                if run and run['state'] == 'waiting_user' and self._cancel_waiting_run(run): cancelled = run_id
                if cancelled is None: return 409, {'error': 'run_finished'}
        if job and not self.jobs.cancel(job['job_id'], run_id=run_id, generation=generation) and cancelled is None:
            return 409, {'error': 'run_finished'}
        if cancelled and not job: self.tools.desktop.release(cancelled, 'turn_cancelled')
        self.server.cancel_run_speech(run_id)
        return 202, {'run_id': run_id, 'cancellation_requested': True}

    def cancel(self, reason="cancelled", *, fact_ids=None, context_kind=None, scope_id=None, since=None):
        with self.server._turn_lock:
            return self._cancel(reason, fact_ids=fact_ids, context_kind=context_kind, scope_id=scope_id, since=since)

    def _continued_runs(self, run_ids):
        """Follow only product continuation receipts, at most 64 from each root, scoped to their owner."""
        pending, found = [(ident, 0) for ident in run_ids], {}
        visited = set()
        while pending:
            ident, depth = pending.pop()
            if ident in visited or depth >= 64: continue
            visited.add(ident)
            run = self.store.get(ident)
            link = (run.get('result') or {}).get('continuation') if run else None
            if not isinstance(link, dict) or link.get('conversation_id') != run['conversation_id'] or \
                    link.get('character_id') != run['character_id'] or not isinstance(link.get('run_id'), str) or \
                    type(link.get('generation')) is not int:
                continue
            target = self.store.get(link['run_id'])
            if target is not None:
                if target['conversation_id'] != run['conversation_id'] or target['character_id'] != run['character_id'] or \
                        target['generation'] != link['generation']: continue
            elif link.get('dispatch_epoch') != self._continuation_epoch or link.get('job_id'):
                continue
            found[link['run_id']] = link['generation']
            pending.append((link['run_id'], depth + 1))
        return found

    def _checkpoint_continuations(self, run_ids):
        """The runs that went on by their checkpoints from one of run_ids, or from such a run."""
        sources = {}
        with self.store.lock:
            for run_id, data in self.store.db.execute('SELECT run_id,data FROM character_checkpoints'):
                if source := json.loads(data).get('source_run_id'):
                    sources.setdefault(source, set()).add(run_id)
        found, pending = set(), list(run_ids)
        while pending:
            for run_id in sources.get(pending.pop(), ()):
                if run_id not in found and run_id not in run_ids:
                    found.add(run_id)
                    pending.append(run_id)
        return found

    def _blank_titles(self, run_ids, reason, *, interrupted=False):
        """Blanks the titles of the tasks and jobs the words of run_ids named: a job's when one of its runs or the run
        that dispatched it is among them, a task's when one of its runs is or it belongs to such a job. A blanked job's
        reply goes too, and so do the instructions of one a run among them dispatched; returns that job's runs, whose
        words came from those instructions. With the personal agent off, such a job not yet finished is settled as
        jobs.cancel(reason, interrupted=interrupted) would."""
        run_ids, jobs, dispatched = set(run_ids) - {None}, [], set()
        memory, tasks = self.server.memory, self.server.tasks
        # With the personal agent off, its jobs and tasks wait in the shared store for it to come back on.
        store = self.jobs.store if self.jobs else JobStore(memory) if memory is not None else None
        if store is not None:
            with store.lock:
                attempts = {}
                for job_id, run_id in store.db.execute('SELECT job_id,run_id FROM personal_job_runs'):
                    attempts.setdefault(job_id, set()).add(run_id)
            for job in store.list(limit=None, private=True):
                runs = attempts.get(job['job_id'], set()) | {job['run_id'], job['previous_run_id']}
                sent = bool({job['source_turn_id'], (job['payload'] or {}).get('source_run_id')} & run_ids)
                if runs & run_ids or sent:
                    jobs.append((job, runs - {None}, sent))
            if self.jobs is None:
                # Back on, the worker would take a queued one up with no instructions.
                for job, _, _ in jobs:
                    store.settle(job['job_id'], 'interrupted' if interrupted else 'cancelled', {'reason': reason},
                                 from_states=('queued', 'running', 'waiting_user') + (() if interrupted else ('interrupted',)))
            with store.lock:
                for job, runs, sent in jobs:
                    store.db.execute("UPDATE personal_jobs SET title='',result=json_set(result,'$.reply','') WHERE job_id=?", (job['job_id'],))
                    if sent:
                        store.db.execute("UPDATE personal_jobs SET payload=json_set(payload,'$.instruction','','$.user_request','') "
                                         "WHERE job_id=?", (job['job_id'],))
                        dispatched |= runs
                store.db.commit()
        if tasks is None and memory is None: return dispatched
        owned = run_ids.union(*(runs for _, runs, _ in jobs))
        with self.store.lock:
            task_ids = {task_id for run_id, task_id in self.store.db.execute(
                'SELECT run_id,task_id FROM character_runs WHERE task_id IS NOT NULL') if run_id in owned}
        task_ids.update((job['result'] or {}).get('task_id') for job, _, _ in jobs)
        task_ids.discard(None)
        db, lock = (tasks.db, tasks.lock) if tasks else (memory.db, memory.lock)
        with lock:
            # The title each card was given, which _role_worklog takes from the task; '' or no row: not known.
            generated = {}
            for task_id in task_ids:
                row = db.execute('SELECT title FROM tasks WHERE task_id=?', (task_id,)).fetchone()
                generated[task_id] = (row and row[0] or '')[:40] or None
            db.executemany("UPDATE tasks SET title='' WHERE task_id=?", [(task_id,) for task_id in task_ids])
            db.commit()
        if memory is not None:
            # Copies of those titles: the delivery receipts' and her work-memory cards', which hold a run's answer too.
            with memory.lock:
                memory.db.executemany("UPDATE personal_deliveries SET title='' WHERE canonical_task_id=?",
                    [('job:' + job['job_id'],) for job, _, _ in jobs] + [('task:' + task_id,) for task_id in task_ids])
                memory.db.commit()
            work = self.server.stored_worklog()
            with work.lock:
                # A title the user wrote is not the taken-back words': it stays unless it is still the generated one.
                work.db.executemany("UPDATE task_cards SET title=CASE WHEN edited=0 OR ? IS NULL OR title=? THEN '' ELSE title END,"
                                    "progress='',revision=revision+1 WHERE id=?",
                                    [(generated[task_id], generated[task_id], 'task-role-' + task_id) for task_id in task_ids])
                work.db.commit()
        # Pages already open read the blanked rows again.
        for job, _, _ in jobs:
            current = store.get(job['job_id']) or job
            self.server.feed.publish('background_job', {'job_id': job['job_id'], 'state': current['state'],
                'source': 'task_notice', 'not_user_authorization': True, 'run_id': current['run_id'],
                'conversation_id': current['conversation_id']})
        for task_id in task_ids:
            task = tasks.get(task_id) if tasks else None
            self.server.feed.publish('task', {'task_id': task_id, 'state': task['state'] if task else None})
        return dispatched

    def _cancel(self, reason="cancelled", *, fact_ids=None, context_kind=None, scope_id=None, since=None):
        """since: the stored observations from then on went (0: all of them); the runs that ran since and read one or
        used context_kind go with them."""
        # Only a revoked sharing takes every stored observation; a correction or a cleared item takes none.
        if reason == 'context_changed' and context_kind is None and self.observations:
            self.observations.clear()
        if self.observation_briefs:
            if reason == 'context_changed' and context_kind is None: self.observation_briefs.clear()
            elif reason == 'observations_deleted': self.observation_briefs.forget_changed()
        if fact_ids is not None or context_kind is not None or scope_id is not None or since is not None:
            affected, ran = set(), None
            if since is not None:
                with self.store.lock:
                    rows = self.store.db.execute('SELECT run_id,dependencies FROM character_runs WHERE ended_at IS NULL OR ended_at>=?',
                                                 (since,)).fetchall()
                ran = {run_id for run_id, _ in rows}
                affected.update(run_id for run_id, raw in rows if any(d.get('source') in DERIVED for d in json.loads(raw)))
            if scope_id is not None:
                with self.store.lock:
                    affected.update(row[0] for row in self.store.db.execute(
                        "SELECT run_id FROM character_runs WHERE scope_id=? AND state IN ('running','waiting_user')", (scope_id,)))
            if fact_ids is not None:
                fact_ids = set(fact_ids)
                current = {}
                for fact_id in fact_ids:
                    try: current[fact_id] = self.server.memory.versions(fact_id)[-1]['version']
                    except KeyError: current[fact_id] = None
                # A run that read the version the change made, as the correcting run itself does, still holds.
                stale = lambda d: d.get('source') == 'memory' and d.get('id') in fact_ids and d.get('version') != current[d['id']]
                with self.store.lock:
                    rows = self.store.db.execute('SELECT run_id,dependencies FROM character_runs').fetchall()
                affected.update(run_id for run_id, raw in rows if any(stale(d) for d in json.loads(raw)))
            if context_kind is not None:
                # A line that ended before since was made from what was seen before it.
                affected.update(run_id for run_id, kinds in tuple(self.server._line_context.values()) if context_kind in kinds
                                and (ran is None or run_id in ran or self.store.get(run_id) is None))
            affected.discard(None)
            if scope_id is None:
                affected |= self._checkpoint_continuations(affected)
            continued = self._continued_runs(affected)
            affected.update(continued)
            for ident, generation in continued.items():
                if self.store.get(ident) is None:
                    self.server.cancel_turn('context_cleared', generation=generation)
            with self._lock:
                foreground = self.runtime
                runtimes = [foreground] if foreground else []
                runtimes.extend(runtime for _, runtime in self._background_runtimes.values())
                sides = [runtime for _, runtime in self._side_runtimes.values()]
                # Her resident session holds the words of the runs it ended too.
                if self._embodied is not None and self._embodied not in sides:
                    sides.append(self._embodied)
                runtimes.extend(sides)
            for runtime in runtimes:
                with runtime._lock:
                    active = runtime._active
                    if active and any(fact_ids is not None and stale(d) or since is not None and d.get('source') in DERIVED
                                      for d in active['knowledge'].dependencies()):
                        affected.add(active['run_id'])
                    if runtime is foreground or runtime in sides:
                        # An ended run's words stay in the session it ran on; invalidate ends that session too.
                        for run_id in affected:
                            runtime.invalidate(reason, run_id=run_id, interrupted=scope_id is None)
            if self.jobs:
                states =('queued', 'running', 'waiting_user') + (('interrupted',) if scope_id is not None else ())
                for job in self.jobs.store.list(states=states, limit=None, private=True):
                    # A job a taken-back run dispatched would carry out its words.
                    sent = scope_id is None and {job['source_turn_id'], (job['payload'] or {}).get('source_run_id')} & affected
                    if job['run_id'] in affected or job['previous_run_id'] in affected or sent or \
                            scope_id is not None and (job['payload'] or {}).get('scope_id') == scope_id:
                        affected.add(job['run_id'])
                        # jobs.cancel settles an interrupted job only when no run is named.
                        self.jobs.cancel(job['job_id'], reason, interrupted=scope_id is None,
                            run_id=None if job['state'] == 'interrupted' else job['run_id'], generation=job['generation'])
            # A revoked folder stops its work; what those runs already said stays in the conversation.
            if scope_id is None:
                affected |= self._blank_titles(affected, reason, interrupted=True)
                self.store.redact_items(affected)
            if self.deliveries: self.deliveries.revoke(affected)
            # A run waiting on a card that goes would wait for good; a job's run is settled with its job.
            owned = {job['run_id'] for job in self.jobs.store.list(limit=None)} if self.jobs else set()
            for run_id in affected - owned:
                run = self.store.get(run_id)
                if run and run['state'] == 'waiting_user': self._cancel_waiting_run(run, reason)
            self.interactions.invalidate(run_ids=affected)
            for run_id in affected: self.tools.desktop.release(run_id, reason)
            if self.memory_journal:
                self.memory_journal.redact(reason)
            return
        if reason == 'context_changed':
            with self.store.lock:
                observed = [row[0] for row in self.store.db.execute('SELECT run_id,dependencies FROM character_runs')
                    if any(d.get('source') in DERIVED for d in json.loads(row[1]))]
            observed = set(observed) | self._checkpoint_continuations(observed)
            observed |= self._blank_titles(observed, reason)
            self.store.redact_items(observed)
            if self.deliveries: self.deliveries.revoke(observed)
        if reason == "shutdown":
            with self._lock:
                self._closing = True
        if reason != "turn_cancelled": self.semantic.cancel()
        if reason in ('context_changed', 'memory_changed', 'history_cleared', 'shutdown'):
            with self.store.lock:
                roots = [] if self.store._closed else [row[0] for row in self.store.db.execute(
                    "SELECT run_id FROM character_runs WHERE state='waiting_user'")]
            for ident, generation in self._continued_runs(roots).items():
                if self.store.get(ident) is None:
                    self.server.cancel_turn('context_cleared', generation=generation)
        if self.memory_journal and reason in ('context_changed', 'memory_changed'):
            self.memory_journal.redact(reason)
        with self._lock:
            # Her resident session outlives its lines as the foreground's does.
            foreground = [runtime for runtime in (self.runtime, self._embodied) if runtime]
            sides = [side for _, side in self._side_runtimes.values() if side is not self._embodied]
        # Before invalidate, so the ending run's own run_end release cannot take the lease first.
        self.tools.desktop.release_all(reason)
        for runtime in foreground:
            if reason != "turn_cancelled" or runtime.busy():
                runtime.invalidate(reason)
        for side in sides:
            side.cancel(reason)
        if self.jobs and reason not in ('turn_cancelled', 'runtime_changed'):
            self.jobs.cancel_all(reason)
        if reason in ("history_cleared", "context_changed", "memory_changed"):
            self.interactions.invalidate()

    def cancel_task(self, task_id):
        with self.server._turn_lock:
            if self.jobs:
                children = []
                for job in self.jobs.store.list(limit=None):
                    run = self.store.get(job['run_id'])
                    if run and run.get('task_id') == task_id and job['state'] in ('queued', 'running', 'waiting_user'):
                        return self.jobs.cancel(job['job_id'])
                    private = self.jobs.store.get(job['job_id'], private=True)
                    parent_id = (private['payload'] or {}).get('source_run_id') if private else None
                    parent = self.store.get(parent_id) if parent_id else None
                    if parent and parent.get('task_id') == task_id and job['state'] in ('queued', 'running', 'waiting_user'):
                        children.append(job['job_id'])
                if children:
                    if self.runtime: self.runtime.cancel('user_cancelled_task', task_id=task_id)
                    for ident in children: self.jobs.cancel(ident)
                    return True
            with self.store.lock:
                waiting = self.store.db.execute("SELECT run_id FROM character_runs WHERE task_id=? AND state='waiting_user'", (task_id,)).fetchall()
            if waiting:
                cancelled = False
                for row in waiting:
                    run = self.store.get(row['run_id'])
                    if run and self._cancel_run(run['run_id'], run['generation'])[0] == 202:
                        cancelled = True
                return cancelled
            with self._lock:
                runtime = self.runtime
                run_id = runtime.cancel("user_cancelled_task", task_id=task_id) if runtime else None
            if run_id: self.tools.desktop.release(run_id, "user_cancelled_task")
            return run_id is not None

    def forget(self):
        self.interactions.invalidate()
        self.cancel("history_cleared")
        self._foreground_request = ''
        if self.memory_journal is not None:
            self.memory_journal.clear()
        if self.deliveries: self.deliveries.forget()
        if self.observation_briefs: self.observation_briefs.clear()
        if self.observations: self.observations.clear()
        if self.jobs: self.jobs.store.clear()
        if self.runtime:
            self.runtime.forget()
        else:
            self.store.forget()
        self._drop_embodied()
        if self.workspace: self.workspace.forget()
        with self._lock:
            config = self.settings.snapshot()
            if config["scope_id"]:
                self.settings.save({**config, "scope_id": None})

    def drop_default_scope(self, scope_id):
        """The default scope can never validate again (expired, revoked, gone): later turns go without it and warn no more."""
        with self._lock:
            config = self.settings.snapshot()
            if config["scope_id"] == scope_id:
                self.settings.save({**config, "scope_id": None})

    def data_counts(self):
        """Row counts of the character agent's own databases, for reset verification."""
        counts = {}
        with self.store.lock:
            for table in ("character_runs", "character_run_events", "character_effects", "character_checkpoints", "character_interactions"):
                counts[table] = self.store.db.execute("SELECT COUNT(*) FROM " + table).fetchone()[0]
        if self.workspace is None:
            return counts
        with self.workspace.lock:
            for table in ("scopes", "expectations", "cancelled_runs", "artifacts", "effects"):
                counts["character_workspace_" + table] = self.workspace.db.execute("SELECT COUNT(*) FROM " + table).fetchone()[0]
        return counts

    def memory_paused(self):
        """"usage_cap" while a daily usage cap holds back the background memory consolidation, else None."""
        meter = self.server.usage
        return meter.capped('memory_extract') if meter else None

    def memory_run_details(self, run_id):
        return self.memory_journal.get(run_id) if self.memory_journal else None

    def close(self):
        with self._lock:
            if self._closing:
                return
            self._closing = True
        self._runner_cleanup_stop.set()
        if self._runner_cleanup: self._runner_cleanup.join(timeout=1)
        self.interactions.close()
        if self.memory_pipeline: self.memory_pipeline.close()
        if self.worklog: self.worklog.close()
        if self.observations: self.observations.close()
        if self.observation_briefs: self.observation_briefs.close()
        self.cancel("shutdown")
        if self.jobs: self.jobs.close()
        if self.runtime:
            self.runtime.close()
            self.runtime = None
        self._drop_embodied()
        self._drop_side_spare()
        from character_agent.harness.transport import join_reapers
        join_reapers()

    def prepare(self, line_id, text, cancel, generation, source, trace, *, side=False, **options):
        """Run the harness outside server's mouth lock; return a presentation-only provider.
        side: answer this input in a new read-only session while the foreground run keeps working.
        A line she starts herself (any source but text and voice) runs on the runtime her own lines share, so it does not
        close the typing session; one starting while another runs there gets a runtime of its own. Its tools stay the
        foreground's."""
        one_off = source not in ('text', 'voice') and not side
        if not side and not one_off:
            self._foreground_request = text[:300] if trace.get('remember', True) else ''
            return self._prepare(line_id, text, cancel, generation, source, trace, **options)
        foreground = self.runtime
        if side and source in ('text', 'voice') and trace.get('remember', True) and foreground is not None:
            # The user's words as an ordinary turn sends them: keys stay hidden from the harness.
            steered = STEER_NOTE + self._egress().user_text(text)
            settled = lambda accepted, code: self.server._step(trace, "steer.settled", new_span_id(),  # noqa: E731
                                                               attrs={"accepted": accepted, "code": code})
            threading.Thread(target=foreground.steer, args=(steered, settled), name='foreground-steer', daemon=True).start()
        self._auto_select()
        snapshot = self.settings.snapshot()
        config = RuntimeSettings.route(snapshot, 'chat')
        if one_off and snapshot['effort'] is None and (snapshot['routes'].get('chat') or {}).get('effort') is None:
            config['_turn_effort'] = 'low'
        native = dict(native_tools=self.tools.registry.native_definitions(desktop=bool(self.server.computer_control),
            act=plugins.on('computer_use'), desktop_task=self._desktop_task_modes(snapshot)),
            native_handler=self._native) if one_off else {}
        conversation = self.server.history.conversations.active if self.server.history else None
        with self._lock:
            runtime = self._embodied_runtime(config, native, conversation) if one_off else None
            spare = self._take_side_spare(config) if side else None
            if runtime is None:
                runtime = spare or self._line_runtime(config, ('line-' if one_off else 'side-') + line_id, native)
            self._side_runtimes[line_id] = (cancel, runtime)
        if spare is not None:
            threading.Thread(target=self._fill_side_spare, name='side-spare', daemon=True).start()
        try:
            return self._prepare(line_id, text, cancel, generation, source, trace, runtime=runtime, side=side, **options)
        finally:
            with self._lock:
                self._side_runtimes.pop(line_id, None)
                retired = runtime is not self._embodied
                warm = not retired and runtime.fresh_turns and not self._closing
            if retired:
                runtime.close()
            if warm:
                def warm_next():
                    # Her lines run without the harness's own tools (_prepare's native).
                    self._turn.native_tools = False
                    try:
                        session = runtime.warm_session(harness_tools=False)
                        if session is not None:
                            session.prewarm()
                    except ValueError as error:
                        # Closed meanwhile by a route, conversation or shutdown change; the next line starts its own.
                        if str(error) != 'runtime_changed':
                            raise
                    finally:
                        del self._turn.native_tools
                threading.Thread(target=warm_next, name='embodied-warm', daemon=True).start()

    def _line_runtime(self, config, actor_id, native):
        return PersonalAgentRuntime(paths.character_agent(self.state_dir),
            self._session_factory_bound(config, actor_id, spoken=True),
            self.knowledge, self.workspace, tasks=self.server.tasks, backend=config['backend'], model=self._model(config),
            event_sink=self._event, run_store=self.store, tools=self.tools, effort=config['_turn_effort'], egress=self._egress(),
            # The main session (no actor of its own) keeps its words; Pi drops an earlier turn's material itself.
            fresh_turns=actor_id is not None and config['backend'] != 'pi',
            served_window=lambda: self._served_window(config), **native)

    def _served_window(self, config):
        """The context window the compatible API's server holds config's model with; None on another connection or
        when it cannot be read."""
        from models.model_backends import served_window
        if config['backend'] != 'pi' or self.server.models is None:
            return None
        try:
            connection = self._pi_connection(config)
        except ValueError:
            return None
        return served_window(connection['base_url'], self._model(config)) if connection['provider'] == 'compatible' else None

    def _embodied_runtime(self, config, native, conversation):
        """Under self._lock: the runtime her own lines share, rebuilt when the route, the native tools or the active
        conversation changed; None while a line runs on it, and after shutdown, when nothing would close it."""
        runtime = self._embodied
        if self._closing or runtime is not None and any(held is runtime for _, held in self._side_runtimes.values()):
            return None
        if runtime is None or config != self._embodied_config or native['native_tools'] != runtime.native_tools \
                or conversation != self._embodied_conversation:
            if runtime:
                runtime.close()
            # An actor of its own: a replaced runtime whose line still runs keeps its actor's lock until it ends.
            runtime = self._line_runtime(config, 'embodied-' + uuid.uuid4().hex, native)
            self._embodied, self._embodied_config, self._embodied_conversation = runtime, config, conversation
            self._embodied_line, self._embodied_heard, self._embodied_seen = None, [], ([], [])
        return runtime

    def _drop_embodied(self):
        """Close the runtime her own lines share; a line still running on it closes it as it ends."""
        with self._lock:
            runtime, self._embodied, self._embodied_config = self._embodied, None, None
            self._embodied_line, self._embodied_heard, self._embodied_seen = None, [], ([], [])
            held = any(held is runtime for _, held in self._side_runtimes.values())
        if runtime is not None and not held:
            runtime.close()

    def _prepare(self, line_id, text, cancel, generation, source, trace, *, scope_id=None, expected_outputs=None,
                 wait=None, refused=None, resume_run_id=None, runtime=None, side=False, look_wait_ms=0, read_url=None):
        turn_started = datetime.now().astimezone()
        snapshot = self.settings.snapshot()
        setting = snapshot['reply_language']
        server = self.server
        _, consent_epoch = server.sync_privacy()
        consent_epoch = server._line_consent.get(cancel, consent_epoch)
        current = lambda: not cancel.is_set() and server.turn_generation == generation and not server.resetting \
            and server.consent.snapshot()[1] == consent_epoch
        main = runtime is None
        resident = runtime is not None and runtime is self._embodied
        runtime = runtime or self._ensure_runtime("chat", current=current)
        if runtime is None:
            return PreparedReply(server.mouth, "", "", error="cancelled")
        waited = time.monotonic()
        with server._mouth_lock:
            lock_wait_ms = round((time.monotonic() - waited) * 1000)
            server._apply_window_ops()
            mouth = server.mouth
            if not current():
                return PreparedReply(mouth, "", runtime.model, error="cancelled")
            if source in ("text", "voice"):
                self.reply_language.observe(setting, text)
            history = copy.deepcopy(mouth.history)
            unheard = set()  # indexes in history of the turns since the last delivery of a line on self.runtime
            if main:
                self._main_line = line_id
                unheard = {i for i, turn in enumerate(mouth.history) if not any(turn is t for t in self._main_heard)}
                self._main_seen = (list(mouth.history), [reply for reply in (getattr(cancel, 'answer', None),) if reply])
            elif resident:
                self._embodied_line = line_id
                unheard = {i for i, turn in enumerate(mouth.history) if not any(turn is t for t in self._embodied_heard)}
                self._embodied_seen = (list(mouth.history), [reply for reply in (getattr(cancel, 'answer', None),) if reply])
            card, motion = bound(server.characters.load_card(server.character), effective(server),
                                 service_available=motion_service_available(server))
            package = server.characters.package(server.character)
            lore = mouth.pick_lore(text)
        building = time.monotonic()
        if not current():
            return PreparedReply(mouth, "", runtime.model, error="cancelled")
        egress = self._egress()
        card = called(localized(card, self.reply_language.current(setting)),
                      None if server.memory is None else server.memory.title())
        main_session = not side
        # A plug-in action's line comes with remember False: no native tools, orchestration, questions, memory or web.
        native = main_session and source in ("text", "voice") and trace.get("remember", True)
        # A live proposal is a user-initiated, fresh request. Never transfer private context or a checkpoint.
        live_offer = None
        if native and not resume_run_id and not scope_id and plugins.on("screen_live") and server.live.active():
            live_offer = server.live.review_offer(egress.user_text(text))
        orchestration = OrchestrationTurn(self, egress.user_text(text), snapshot, server.character, scope_id, line_id,
            utterance=text, live_offer=live_offer) if main_session and trace.get('remember', True) else None
        # Only personal_agent shows a question card and resumes the run with its answer.
        question = QuestionTurn(self.interactions, snapshot['interactive_tools'], line_id, server.character,
            egress.user_text(text), scope_id) if main_session and trace.get("remember", True) and plugins.on("personal_agent") else None
        # Product guide tools are offered whenever light_ai or harness_bridge runs, even with personal_agent OFF.
        product_guide = ProductGuideTurn(self, line_id, server.character, scope_id) if not trace.get("plugin") else None
        mode = turn_mode(trace, source, main_session, native)
        offered = {d['name'] for d in self.tools.registry.offer(mode, [*KnowledgeService.tool_definitions(), *runtime.native_tools,
            *runtime.task_tool_definitions(),
            *(orchestration.tool_definitions() if orchestration else []),
            *(question.tool_definitions() if question else []),
            *(product_guide.tool_definitions() if product_guide else [])]).definitions}
        system, before_input, history, unheard, context, knowledge, directives = turn_context.build_turn_prompts(
            self, server, trace, text, wait, refused, turn_started, cancel, line_id,
            source, side, resume_run_id, scope_id, setting, card, motion, package.render_enabled, own_model(package.document), mouth,
            history, lore, unheard, egress, offered, mode)
        route_config = RuntimeSettings.route(snapshot, "chat")
        memory_session = self.memory_journal.turn(line_id, egress.user_text(text), runtime.backend, runtime.model,
            server.character, {"system_prompt": system, "history": history, "context": context},
            allowed=source in ("text", "voice") and trace.get("remember", True)) if self.memory_journal and main_session else None
        span, started = new_span_id(), time.monotonic()
        server._step(trace, "model.started", span, attrs={"model": runtime.model or DEFAULT_MODEL, "call": "character_agent", "kernel": runtime.backend})

        def first_token():
            server._step(trace, "model.first_token", span)
            over = trace.pop("glance_over", None)  # a proactive line's glance at the screen (TurnsMixin._glance)
            if over is not None:
                over("first_token")
        # Only the user's own remembered turn gets the harness's own file and shell tools; no other turn reuses its session.
        self._turn.native_tools = native and own_tools_in_chat(runtime.backend)
        try:
            # The native grant outlives the run by minutes and blocks the next run's session with desktop_busy.
            with self.tools.session(SessionKey("character", line_id,
                    server.history.conversations.active if server.history else None)):
                answer = runtime.run(run_id=line_id, text=egress.user_text(text), system_prompt=system, history=history,
                    character_id=server.character, generation=generation, scope_id=scope_id, context=context, directives=directives, unheard=unheard, before_input=before_input, language=self.semantic.reply(),
                    cancelled=cancel, is_current=current, expected_outputs=expected_outputs, resume_run_id=resume_run_id,
                    allow_actions=native, mode=mode,
                    remember=trace.get("remember", True),
                    knowledge_service=knowledge, memory_session=memory_session, harness_tools=native,
                    orchestration_session=orchestration, question_session=question,
                    product_guide_session=product_guide,
                    web_session=self._web_turn(snapshot['web_access'],
                                               native_web(route_config) if native else frozenset(), line_id,
                                               server.character, scope_id, current, egress, read_url=read_url)
                        # A page handed over while the foreground is busy is read here, not by the foreground.
                        if trace.get("remember", True) and (main_session or read_url) else None,
                    conversation_id=trace.get("conversation_id") or (server.history.conversations.active if server.history else None),
                    on_first_token=first_token,
                    on_tool=lambda *event: server._trace_tool(trace, *event),
                    setup_ms={"context_build_ms": round((time.monotonic() - building) * 1000),
                              "lock_wait_ms": lock_wait_ms, "look_wait_ms": look_wait_ms})
        finally:
            del self._turn.native_tools
            # The run's last event came before it let go of the runtime: `busy` changes only now.
            self._runtime_changed()
        result = answer.result or {}
        trace["waiting_user"] = result.get("state") == "waiting_user"
        trace["outcome"] = "background_pending" if result.get("background_jobs") else "failed" if result.get("ok") is False else None
        if self.jobs: self._settle_background_parent(line_id)
        if self.deliveries:
            self.deliveries.produce(line_id, remember=trace.get('remember', True), summary=answer.text)
        for fact_id, deleted in memory_session.changed if memory_session else []:
            checkpoint(server.memory)
            server.feed.publish("memory", {"action": "deleted" if deleted else "corrected", "fact_id": fact_id})
            server._memories_changed([fact_id], deleted=deleted)
        for fact_id in memory_session.stored if memory_session else []:
            server.feed.publish('memory', {'action': 'added', 'fact_id': fact_id})
        h = HARNESSES.get(runtime.backend)
        provider = h.provider if h and h.provider else route_config.get('provider') or 'unknown'
        channel = runtime.backend + "_" + route_config["auth_source"]
        trace["model_route"] = {"provider": provider, "account_label": channel, "model": answer.model}
        duration_ms = int((time.monotonic() - started) * 1000)
        server._step(trace, "model.finished", span, status="failed" if answer.error else "ok",
            duration_ms=duration_ms, attrs=finished_attrs(answer, provider, channel))
        cut = answer.prompt_truncated
        if cut and cut["new"]:
            server.errors.record("context_window_too_small",
                f"{answer.model or DEFAULT_MODEL} served window {cut['served_window']}: prompt {cut['context_tokens']} tokens",
                turn_id=trace.get("turn_id"), trace_id=trace.get("trace_id"), component="provider")
        from character_agent.services.semantic import usage_attrs
        status = "completed" if not answer.error else "cancelled" if not current() else "failed"
        server._step(trace, "model.usage", span, attrs=usage_attrs("character_agent", runtime.backend, answer.model, status,
                                                                   answer.usage, answer.cost_usd, duration_ms))
        if server.usage:
            from types import SimpleNamespace
            # Without usage it still counts as a call, its tokens 0 and usage_missing set.
            server.usage.record(answer.model, "character_agent", SimpleNamespace(**answer.usage), status=status,
                                provider=provider, channel=channel,
                                cost_usd=answer.cost_usd, cost_source="sdk_estimate" if answer.cost_usd is not None else None)
        reply = PreparedReply(mouth, answer.text, answer.model, answer.usage, answer.facts, answer.error,
                              failure=answer.failure, final_item_id=answer.final_item_id, remember=trace.get("remember", True),
                              guide_actions=answer.guide_actions)
        if main and self._main_line == line_id:
            self._main_seen[1].append(reply)
        if resident and self._embodied_line == line_id:
            self._embodied_seen[1].append(reply)
        return reply
