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
from types import SimpleNamespace
import uuid

from brain.markers import MarkerStream, unsounded
from brain.persona import called, localized, render_brief_persona
from brain.product_guide import ProductGuideTurn
from character.binding import bound, effective, motion_service_available
from character_library import own_model
from character_agent.services.knowledge import DERIVED, KnowledgeService
from character_agent.services.interactions import InteractionService, QuestionTurn, approved
from character_agent.services.memory_service import MemoryJournal
from character_agent.services.deliveries import DeliveryService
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
from character_agent.harness import acp_agents, deepseek
from character_agent.harness.discovery import DiscoveryService
from character_agent.harness.registry import HARNESSES, acp_agent, native_web, pi_catalog
from character_agent.harness.transport import HarnessError
from character_agent.services.providers import PROFILES, catalog, connection
from character_agent.services.semantic import usage_attrs
from character_agent.services.workspace import (READ_SUFFIXES, WorkspaceError, WorkspaceService, _is_env_file,
                                                _validate_arguments)
from character.looks import OUTFITS_LIST_TOOL, Looks
from infra import paths, plugins
from infra.localtime import local_time
from infra.platform import shell_quote
from infra.secrets import MemorySecrets, ModelError
from infra.store import checkpoint
from infra.urls import api_url_problem, is_loopback
from motion.performer import MOTION_TOOL, MOTIONS_LIST_TOOL, MOVE_TOOL, move_spec
from observation.facing_decisions import FACING_STATUS_TOOL, FACING_TOOL
from personal.worklog import work_row_allowed
from sessions.danger import COMMAND_TOOLS, FILE_TOOLS
from tool_gateway.desktop import recent_input
from tool_gateway.gateway import SessionKey, ToolGateway
from tool_gateway.policy import POLICY
from tool_gateway.web import WebSearchSettings, WebTurn, page_host
from traces.trace_store import TURN_TRACE, new_span_id, new_trace_id

# Failure codes a failed job reports as its readable reason.
JOB_FAILURE_REASONS = frozenset({'auth_expired', 'credentials_rejected', 'rate_limited', 'quota_exhausted', 'native_login_required'})
# The trace format refuses an empty model.
DEFAULT_MODEL = "default"
NO_CHARACTER_CONTEXT = "character_context_unavailable"
PRICES_RETRY_SECONDS = 60  # before a failed read of Pi's catalog prices is tried again
AVATAR_SCHEMAS = {t["name"]: t["input_schema"] for t in (FACING_TOOL, FACING_STATUS_TOOL, MOTIONS_LIST_TOOL, MOTION_TOOL,
                                                         MOVE_TOOL, OUTFITS_LIST_TOOL)}
_INFER_CONVERSATION = object()


def finished_attrs(answer, provider, channel):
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


def account(config):
    return (HARNESSES[config["backend"]].provider or config["provider"] or "unknown",
            config["backend"] + "_" + config["auth_source"])


def run_trace(server, run_id):
    """The server's current turn trace when it is run_id's and still traced, else None."""
    trace = server._turn_trace
    return trace if trace and trace['turn_id'] == run_id and server._traced(trace) else None


def turn_mode(trace, source, main_session, native):
    """The tool mode of one line; 'plugin', a user plug-in action's, is in no tool's modes, so it gets none."""
    if trace.get('plugin'):
        return 'plugin'
    return 'embodied_only' if main_session and trace.get('remember', True) and source in ('gift', 'ritual', 'tap', 'proactive') \
        else 'actions' if native else 'read_only'


def harness_danger(request):
    """(dangerous, rule) of a harness permission request. Claude Code sends no kind; its title names the tool."""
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


class HeardTurns:
    """The turns of the mouth's history the last delivered line of one session left it with."""
    def __init__(self):
        self.line_id, self.turns, self.seen, self.replies = None, [], [], []

    def start(self, line_id, history, cancel):
        answer = getattr(cancel, 'answer', None)
        self.line_id, self.seen, self.replies = line_id, list(history), [answer] if answer else []
        return {i for i, turn in enumerate(history) if not any(turn is t for t in self.turns)}

    def delivered(self, line_id, history):
        if line_id == self.line_id:
            # What the line saw and its own turn; a side line's turn added meanwhile stays unheard.
            known = [*self.seen, *(reply.turn for reply in self.replies)]
            self.turns = [turn for turn in history if any(turn is t for t in known)]


class CharacterAgentController:
    def __init__(self, server, state_dir, *, session_factory=None, harness_sites=None, secrets=None):
        """secrets: the store that keeps the web search key; None keeps it in memory."""
        self.server, self.state_dir = server, Path(state_dir)
        self.harness_sites = harness_sites or {}
        from character_agent.harness.profile_cleanup import purge_runner_indexes, purge_idle_runner_actors
        runner_root = paths.runner(self.state_dir)
        if plugins.on("harness_bridge"):
            # Before any runtime can use them.
            purge_runner_indexes(runner_root)
            from character_agent.harness.codex_runner import discard_log_db
            discard_log_db(runner_root / 'codex')
        self.settings = RuntimeSettings(state_dir)
        self.web_search = WebSearchSettings(state_dir, MemorySecrets() if secrets is None else secrets)
        self.python = sys.executable
        self.session_factory_override = session_factory
        self._auto_chosen = False
        self.workspace = (WorkspaceService(paths.character_files(self.state_dir), egress=server.egress)
                          if plugins.on("personal_agent") else None)
        self.runtime = None
        self._closing = False
        history, memory = server.history, server.memory
        self.store = RunStore(paths.runs_db(self.state_dir), retention=self.retention,
                              accepts_run=history.conversations.accepts_run if history else lambda _: True)
        conversation_deletion.recover(memory.db, memory.lock, None, runs=self.store)
        self.tools = ToolGateway(self.store, computer_control=lambda: server.computer_control,
                                 egress=lambda: server.egress, report=server.broker.report,
                                 user_input=lambda: recent_input(server.user_now.snapshot()))
        self.looks = Looks(server)
        self._presentation_lock = threading.RLock()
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
        self._pi_facts = None  # what the last Pi session with Pi's own tools reported (_pi_ready)
        # Pi provider -> (monotonic time read, {model id: whether Pi's offline catalog prices it}, None when the read failed).
        self._pi_prices = {}
        self._pi_pricing = set()  # Pi providers whose catalog a background thread is reading
        self._acp_probes = {}  # ACP registry id -> initialize probe of its local command
        self._kernel_models = {}  # kernel_models' key -> (monotonic time, its value)
        self._acp_logins = {}  # ACP registry id -> whether its last session start got past the agent's authentication
        from character_agent.services.kernel_login import KernelLogin
        self.logins = KernelLogin(self.state_dir, on_acp_login=self._acp_signed_in, on_change=self._runtime_changed)
        self.memory_journal = MemoryJournal(memory, interactions=self.interactions, language=lambda: server.ui_language)
        from character_agent.services.semantic import SemanticService
        from character_agent.services.memory_pipeline import MemoryPipeline
        from brain.language import ReplyLanguage
        self.reply_language = ReplyLanguage(server.ui_language, voice=lambda: (
            server.speech.language if server.speech is not None and server.character_voice_enabled and not server.muted
            else None))
        self.semantic = SemanticService(self)
        self.memory_pipeline = MemoryPipeline(self) if plugins.on("light_ai") else None
        from character_agent.services.observation_briefs import ObservationBriefs
        self.observation_briefs = ObservationBriefs(self) if plugins.on("daily_brief") else None
        from character_agent.services.observation import ObservationService
        self.observations = ObservationService(self) if plugins.on("screen_awareness") else None
        if self.observations: self.observations.restore_report_consents()
        from character_agent.services.worklog import WorkLogService
        self.worklog = WorkLogService(self) if plugins.on("daily_brief") else None
        self._background_runtimes = {}
        self._side_runtimes = {}  # line_id of a side line or one she starts herself -> (cancel event, the runtime it runs on)
        self._side_spare = None  # (route config, character, runtime) started ahead of the next side line; else None
        self.on_configured = None  # called once a settings change or a character switch closed the chat runtime
        # The runtime her own lines share, and the route config and conversation it was built for.
        self._embodied, self._embodied_config, self._embodied_conversation = None, None, None
        self._embodied_heard, self._main_heard = HeardTurns(), HeardTurns()
        self._foreground_request = ''  # the start of the latest foreground input, for a side line's brief
        self.jobs = self.deliveries = None
        if plugins.on("personal_agent"):
            self.jobs = JobCoordinator(JobStore(memory), self._execute_job, self._cancel_job, emit=self._job_event,
                                       recover=self._recover_job)
            self.deliveries = DeliveryService(memory, self.store, server.tasks, self.jobs.store,
                emit=lambda event: server.feed.publish("delivery", event), validate_scope=self.workspace.validate_scope,
                scope_lock=self.workspace.lock)
            # The jobs a later shutdown stops are the ones stopped since this start.
            memory.set_setting('personal_agent_started_at', repr(self.jobs.store.clock()))
            self._recover_jobs()
            # The process may have ended between a task's settlement and its delivery's commit.
            with self.store.lock:
                runs = [row[0] for row in self.store.db.execute(
                    "SELECT run_id FROM character_runs WHERE task_id IS NOT NULL AND delivery_eligible=1 "
                    "AND delivery_revoked=0 AND state IN ('completed','failed') ORDER BY started_at")]
            for ident in runs:
                self.deliveries.produce(ident)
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
        self._runner_cleanup_stop = threading.Event()
        # Apart, so that removing whole trees does not hold up readiness.
        self._runner_cleanup = threading.Thread(target=purge_idle_runner_actors, args=(runner_root,),
            kwargs={'stopped': self._runner_cleanup_stop.is_set}, name='idle-runner-cleanup', daemon=True)
        if plugins.on("light_ai") or plugins.on("harness_bridge"):
            self._runner_cleanup.start()

    def _waiting_interaction(self, run_id, job_id):
        checkpoint = self.store.load_checkpoint(run_id=run_id)
        if checkpoint:
            task_id = checkpoint['task_id']
            self.store.finish(run_id, 'waiting_user', task_id=task_id, dependencies=checkpoint['dependencies'])
            if task_id and self.server.tasks.get(task_id)['state'] == 'running':
                self.server.tasks.transition(task_id, 'waiting_user')
        if job_id:
            self.jobs.store.settle(job_id, 'waiting_user', expected_run_id=run_id)
            self.jobs.publish()

    def _job_event(self, event):
        job = self.jobs.store.get(event['job_id'], private=True)
        payload = (job or {}).get('payload') or {}
        self.server.feed.publish('background_job', {**event, 'source':'task_notice', 'not_user_authorization':True,
            'run_id':job['run_id'] if job else None, 'conversation_id':job['conversation_id'] if job else None,
            'character_id':payload.get('character_id'), 'parent_run_id':payload.get('source_run_id')})
        kind = {'succeeded': 'job_done', 'needs_review': 'job_done', 'failed': 'job_failed'}.get(event['state'])
        if kind and self.server.behavior is not None:
            self.server.behavior.event(kind)
        if job:
            self.deliveries.produce(job['run_id'])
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
        jobs = [self.jobs.store.get(i) for i in ids]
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
        self.deliveries.produce(run_id)

    def _recover_job(self, job, store=None, reason='process_restarted'):
        """store: the job store while the personal agent is off."""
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
        _, epoch = self.server.sync_privacy()
        if not valid() or self.server.resetting or self.server.closing: raise ValueError('run_cancelled')
        require_conversation = conversation_id is not _INFER_CONVERSATION and conversation_id is not None
        if conversation_id is _INFER_CONVERSATION:
            source = self.store.get(source_run_id) if source_run_id else None
            conversation_id = source['conversation_id'] if source else self.server.history.conversations.active if self.server.history else None
            require_conversation = conversation_deletion.is_conversation_id(conversation_id)
            if not valid():
                raise ValueError('run_cancelled')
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
        with self.store.lock:
            tasks = dict(map(tuple, self.store.db.execute(
                'SELECT run_id,task_id FROM character_runs WHERE task_id IS NOT NULL AND NOT run_is_retiring(run_id)')))
        owned = {}
        for job in self.jobs.store.list(limit=None, private=True):
            for run_id in (job['run_id'], job['previous_run_id'], (job['payload'] or {}).get('resume_run_id')):
                if run_id in tasks: owned.setdefault(tasks[run_id], job)
        return owned

    def adopt_task(self, task_id, user_request, instruction, *, source_run_id=None, **submit):
        task = self.server.tasks.get(task_id)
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
        card = called(localized(card, self.reply_language.current(setting)), s.memory.title())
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
            lambda definitions, own_tools: self._session_factory(definitions, config, job['run_id'],
                                                                 private_workspace=private),
            self.workspace, tasks=s.tasks, backend=config['backend'], model=self._model(config),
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
                knowledge=knowledge, mode='background',
                question_session=QuestionTurn(self.interactions, config['interactive_tools'], job["run_id"], cid,
                                              p["user_request"], p["scope_id"], job["job_id"]),
                web_session=self._web_turn(config['web_access'], native_web(config),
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
            with self._lock: self._background_runtimes.pop(job['run_id'], None)
            self.tools.desktop.release(job['run_id'], 'run_end')

    def _cancel_job(self, ident):
        with self._lock:
            runtimes = [runtime for job_id, runtime in self._background_runtimes.values() if job_id == ident]
        job = self.jobs.store.get(ident, private=True)
        interrupted = job['state'] == 'interrupted'
        reason = job['result']['reason'] if interrupted else 'user_cancelled_task'
        # Under the store's lock: its runtime can be ending the same suspended run at once (PersonalAgentRuntime.run).
        with self.store.lock:
            run = self.store.get(job['run_id'])
            if run and run['state'] == 'waiting_user':
                self.store.finish(run['run_id'], job['state'], task_id=run['task_id'], dependencies=run['dependencies'],
                    result={'error': reason})
                if run['task_id']: self.server.tasks.transition(run['task_id'], job['state'])
        if run:
            self.interactions.invalidate(run_ids={run['run_id']})  # a card can be up before its run is suspended
        elif (job['payload'] or {}).get('resume_run_id'):
            original = self.store.get(job['payload']['resume_run_id'])
            if original and original['state'] == 'waiting_user' and original['task_id']:
                task = self.server.tasks.get(original['task_id'])
                if task and task['state'] == 'waiting_user':
                    self.server.tasks.transition(original['task_id'], job['state'])
        for runtime in runtimes: runtime.cancel(reason, interrupted=interrupted)

    def resume_job(self, ident, *, text='', use_current_backend=False):
        job = self.jobs.store.get(ident, private=True)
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
        _, epoch = self.server.sync_privacy()
        value = self.jobs.store.resume(ident, text=text, config=config, consent_epoch=epoch, start_fresh=start_fresh)
        # The job goes on without the answers its earlier runs still wait for; a worker may have started its new run already.
        self.interactions.retire_questions(ident, keep_run=value['run_id'])
        self.jobs.start(); return value

    def update_goal(self, ident, revision, state):
        if state == 'completed':
            for job in self.jobs.store.list(goal_id=ident, states=('succeeded', 'accepted'), limit=None, private=True):
                if job['payload'].get('expected_outputs') is None and not self.workspace.run_artifacts(job['run_id']): continue
                check = self.workspace.verify_run(job['run_id'], job['payload']['scope_id'])
                if not check.get('ok'): raise ValueError('goal_results_not_current')
        value = self.jobs.store.update_goal(ident, revision, state)
        if state in ('paused', 'cancelled'):
            for job in self.jobs.store.list(goal_id=ident, states=('running', 'queued', 'waiting_user'), limit=None):
                self.jobs.cancel(job['job_id'], 'goal_' + state, interrupted=state == 'paused')
        return value

    def _credential(self, config):
        provider = HARNESSES[config["backend"]].provider or config["provider"]
        if not provider:
            return self._pi_route(config)[1]
        if provider == "anthropic":
            return self.settings.credential(self.server.models)
        backend = self.server.models.snapshot()["backends"].get(provider, {})
        if backend.get("base_url") and api_url_problem(backend["base_url"]):
            raise ValueError("invalid_api_url")
        if not backend.get("api_key"):
            raise ValueError("missing_provider_api_key")
        return backend["api_key"]

    def installed_runtimes(self, *, wait=True):
        if self.discovery is None:
            return []
        return [{**row, "login_command": shell_quote(row["path"]) + HARNESSES[row["backend"]].login_suffix}
                for row in self.discovery.scan(wait=wait)["runtimes"]]

    def _selected_runtime(self, config, *, wait=True):
        """The Codex or Claude Code install config runs: its picked executable, else the best found; None without one."""
        if self.discovery is None:
            return None
        if config["executable"]:
            return self.discovery.inspect_runtime(config["executable"], config["backend"], wait=wait)
        return min((row for row in self.installed_runtimes(wait=wait) if row["backend"] == config["backend"]),
                   key=lambda row: (not row["entry_supported"], not row["authenticated"]), default=None)

    def program(self, backend):
        config = self.settings.snapshot()
        found = self._selected_runtime({"backend": backend,
                                        "executable": config["executable"] if config["backend"] == backend else None})
        return found["path"] if found else None

    def _auto_select(self, refresh=False, *, wait=True):
        """refresh False on a turn: discovery probes take seconds."""
        if self.settings.saved or self.settings.error or self.session_factory_override is not None:
            return False
        if self._auto_chosen and not refresh:
            return True
        choice = {}
        pi = plugins.on("light_ai") and self._pi_available()
        if pi:
            try:
                self._pi_route(RuntimeSettings.validate({}))
            except ValueError as failure:
                pi = not isinstance(failure, NoPiConnection)
        if not pi:
            rows = self.installed_runtimes(wait=wait)
            if not rows and not wait: return False
            if any(r["backend"] == "codex" and r["entry_supported"] and r["authenticated"] for r in rows):
                choice = {"backend": "codex", "runtime_source": "local", "auth_source": "existing_login"}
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
        acp = self.discovery is not None and (bool(acp_agents.find_local()) or any(
            shutil.which(runner, path=acp_agents.search_path()) for runner in ("npx", "uvx")))
        found = {row["backend"] for row in rows if row["entry_supported"]}
        # An executable the user picked outside PATH and the known install folders is one discovery never scans.
        config = self.settings.snapshot()
        backend = config["backend"]
        if config["executable"] and HARNESSES[backend].discovery_name and backend not in found and \
                self._selected_runtime(config, wait=wait):
            found.add(backend)
        if pi: found.add("pi")
        if acp: found.add("acp")
        return [self._backend_row(key, found) for key in HARNESSES]

    def _backend_row(self, key, found):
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
        routes = {}
        for purpose in ROUTES:
            entry = config["routes"].get(purpose)
            if entry is None:
                routes[purpose] = {"backend": config["backend"],
                                   "acp_agent": config["acp_agent"] if config["backend"] == "acp" else None,
                                   "model": None, "effort": None, "follows_main": True, "ready": error is None, "error": error}
            else:
                failure = self._readiness(RuntimeSettings.route(config, purpose), available, pending, wait)[0]
                routes[purpose] = {**entry, "follows_main": False, "ready": failure is None, "error": failure}
        value = {**config, "routes": routes, "ready": error is None, "error": error, "auto_selected": auto_selected,
                "available_backends": available,
                "installed_runtimes": self.installed_runtimes() if discover else [],
                "installed_runtimes_pending": pending,
                "selected_runtime": selected, "busy": self.busy(),
                "capability_flags": {"product_checkpoint": True,
                    "cost_limit_supported": HARNESSES[config["backend"]].cost_limit_supported,
                    "catalog_priced": config["backend"] == "pi" and error is None and not self.session_factory_override
                        and self._catalog_priced(config, wait),
                    "native_images": False, "custom_tools": True},
                "pi_session": self._pi_facts, "product_login": self.logins.public()}
        self._last_public = value
        value["capabilities"] = describe_capabilities(config, selected, computer_use_ready='act' in self._desktop_task_modes(config),
            kernel_web=native_web(RuntimeSettings.route(config, "chat")), search_ready=self.web_search.backend() is not None)
        value['provider_profiles'] = catalog()
        return value

    def runtime_snapshot(self, wait=False):
        """wait True waits for the discovery cache but forces no rescan, which takes seconds."""
        value = self.public(wait=wait)
        value["installed_runtimes"] = self.installed_runtimes(wait=wait)
        return value

    def _runtime_changed(self):
        if self.server.runtime_notice is not None:
            self.server.runtime_notice.poke()

    def route_error(self, config):
        """The readiness error of a run that keeps the harness's own tools off and needs no character, else None."""
        available = ([self._backend_row("pi", {"pi"} if self._pi_available() else set())] if config["backend"] == "pi"
                     else self.available_backends())
        error = self._readiness(config, available, False, True)[0]
        return None if error == NO_CHARACTER_CONTEXT else error

    def _readiness(self, config, available, pending, wait, error=None):
        """(error, selected runtime); error None is ready."""
        selected = None
        h = HARNESSES[config["backend"]]
        entry = next(row for row in available if row["id"] == config["backend"])
        if not entry["available"]:
            error = 'runtime_discovery_pending' if pending and entry['reason'] != 'plugin_off' else entry["reason"]
        elif not self.session_factory_override:
            if h.discovery_name:
                selected = self._selected_runtime(config, wait=wait)
                if selected is None:
                    error = "runtime_probe_pending" if not wait and config["executable"] and \
                        os.access(config["executable"], os.X_OK) else "local_runtime_missing"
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
        return self.server.models.snapshot()["backends"]["deepseek"].get("api_key")

    def _acp_signed_in(self, agent_id, signed_in):
        self._acp_logins[agent_id] = signed_in
        self._acp_probes.pop(agent_id, None)

    def login(self, action, body):
        """POST /character/login/<action> for the saved kernel, in the app's own profile (product_login) or the ACP agent's."""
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
            methods = acp_agents.probe(agent["command"], agent.get("env"))["auth_methods"]
            # Without a pick, the first method that needs no API key or gateway, input the page does not collect.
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
        """Codex, Claude Code and DeepSeek Harness for the first-run guide, probed once even with harness_bridge off."""
        discovery = self.discovery or DiscoveryService(path=self.state_dir / "runtime-discovery.json")
        rows = {backend: {"backend": backend, "acp_agent": None, "name": HARNESSES[backend].title, "version": None,
                          "state": "missing"} for backend in ("codex", "claude")}
        order = ("missing", "unsupported", "signed_out", "ready")
        for row in discovery.scan(refresh=True)["runtimes"]:
            kept = rows.get(row["backend"])
            state = "unsupported" if not row["entry_supported"] else "ready" if row["authenticated"] else "signed_out"
            if kept is not None and order.index(state) > order.index(kept["state"]):
                kept.update(version=row["version"], state=state)
        dsh = deepseek.local_kernel_row(acp_agents.find_local(), signed_in_fn=acp_agents.deepseek_signed_in)
        return {"kernels": [*rows.values(), dsh]}

    def acp_agents(self, refresh=False):
        """Local ACP agents (initialize-probed on refresh) and the registry's npx/uvx ones, which are never run here."""
        from concurrent.futures import ThreadPoolExecutor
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
                         "version": info.get("version") if agent["source"] == "local" else versions[agent["id"]],
                         "source": agent["source"], "command": agent["command"],
                         "probe": {key: probe[key] for key in ("ok", "agent_info", "auth_methods", "error")}
                         if probe else None,
                         "native_backend": acp_agents.NATIVE_BACKENDS.get(agent["id"])})
        path = acp_agents.search_path()
        return {"agents": rows, "npx": bool(shutil.which("npx", path=path)), "uvx": bool(shutil.which("uvx", path=path))}

    def kernel_models(self, kernel, acp_agent=None, refresh=False):
        """The models and efforts `kernel` lists with the saved settings; ValueError as model_list.ERRORS."""
        from character_agent.harness import model_list
        config = model_list.kernel_config(self.settings.snapshot(), kernel, acp_agent)
        key = (kernel, acp_agent, config["auth_source"], config["executable"])
        if kernel == "pi":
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

    def _web_turn(self, web_access, native, run_id, character_id, scope_id, current, egress, job_id=None, read_url=None):
        """The run's web tools, less the kernel's own (native). read_url: the /say page whose site it reads unasked."""
        language = self.semantic.reply()
        return WebTurn(web_access, self.web_search.backend(), observed=egress.observed, language=language, native=native,
                       consented=read_url and page_host(read_url),
                       approve=lambda title, raw_input: approved(self.interactions, run_id, title, raw_input, valid=current,
                           character_id=character_id, scope_id=scope_id, language=language, job_id=job_id))

    def _harness_permission(self, request, source, agent_name):
        """The option id of an allowed request, None for a refused one, (None, reason) for a file beside a dropped one."""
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
                scope = {}
            if scope.get("kind") != "drop":
                scope = {}
            real = os.path.realpath(locations[0])
            dropped = [os.path.realpath(f["path"]) for f in scope.get("files", [])]
            answer = None
            readable = not _is_env_file(Path(real)) and Path(real).suffix.lower() in READ_SUFFIXES
            if real in dropped or readable and any(Path(real).is_relative_to(os.path.realpath(r["path"]))
                                                   for r in scope.get("roots", [])):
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
        # The card is stored: its command may carry a credential.
        preview = {"source": source, "agent": agent_name, "title": request.get("title"), "kind": request.get("kind"),
                   "locations": request.get("locations"),
                   "raw_input": json.loads(self.server.egress.user_text(json.dumps(request.get("raw_input"), ensure_ascii=False)))}
        if isinstance(preview["title"], str): preview["title"] = self.server.egress.user_text(preview["title"])
        dangerous, rule = harness_danger(request)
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
        status = self._last_public
        if status is None:
            return {"state": "unknown", "reason": "runtime_not_scanned"}
        return {"state": "configured" if status["ready"] else "unavailable", "reason": status["error"]}

    def retention(self):
        """Seconds history is kept under the history_retention setting; None keeps it all."""
        return RETENTION[self.settings.snapshot()["history_retention"]]

    def busy(self):
        return bool(self.runtime and self.runtime.busy())

    def cancel_sides(self, events, reason):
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
        task = self.server.tasks.get(active['task_id']) if active.get('task_id') else None
        items = self.store.items(active['run_id'])
        plan = next((item['summary'] for item in items if item['item_id'] == active['run_id'] + ':plan'), None)
        results = {item['parent_item_id']: item['summary'] for item in items if item['kind'] == 'tool_result'}
        steps = [{'tool': item['name'], 'summary': item['summary'],
                  'state': 'failed' if 'Tool failed' in (results.get(item['item_id']), item['summary'])
                  or (item['summary'] or '').endswith('; failed')
                  else 'done' if item['item_id'] in results or item['status'] == 'completed' else 'running'}
                 for item in items if item['kind'] == 'tool_call']
        if not steps:
            # Pi and Claude record no tool items.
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
        projected = _egressed(copy.deepcopy(history), self.server.egress)
        # Each read once: configure and shutdown replace them without the mouth lock.
        for runtime in (self.runtime, self._embodied):
            if runtime:
                runtime.delivered(projected)
        self._main_heard.delivered(line_id, history)
        self._embodied_heard.delivered(line_id, history)

    def configure(self, data):
        with self._configure_lock:
            self._configure(data)
        return self.runtime_snapshot(wait=True)

    def _configure(self, data):
        def merged(base):
            # The executable and model belong to the kernel they were picked for; models_by_backend keeps the model.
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
            # The running runtime reads these itself, so a change of nothing else keeps it going.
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
            fresh = self.settings.snapshot()
            if fresh != old:
                config = merged(fresh)
            if self.runtime:
                self.runtime.close()
                self.runtime = None
            self.settings.save(config)
            self._runtime_config = None
        if self.jobs and old["interactive_tools"] and not config["interactive_tools"]:
            self.jobs.cancel_all('tools_disabled')
        self.restart_lines()

    def continue_interaction(self, ident, revision):
        card = self.interactions.get(ident)
        if card is None: raise ValueError('interaction_version_changed')
        runtime = self._background_runtimes.get(card['run_id'], (None, None))[1]
        runtime = runtime or self.runtime
        if runtime and runtime._active and runtime._active['run_id'] == card['run_id']:
            with runtime._serial: pass
        # server.say's lock order. No worker is waited for under the turn lock, which its cancellation takes.
        routes = self.public()['routes'] if card['data'] and not card['data']['job_id'] else None
        with self.server._switch_lock, self.server._turn_lock:
            row = self.interactions.claim(ident, revision)
            try:
                data = row['data']
                run = self.store.get(row['run_id'])
                if run is None or run['state'] == 'cancelled': raise ValueError('interaction_cancelled')
                if run['state'] not in ('completed', 'failed', 'interrupted', 'waiting_user'):
                    raise ValueError('interaction_still_running')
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
                checkpoint['pending_tool']['result'] = {'answers': {key: [self.server.egress.user_text(value) for value in values]
                                                                    for key, values in row['answer']['answers'].items()}}
                if not self.store.checkpoint(row['run_id'], checkpoint['task_id'], checkpoint):
                    raise ValueError('interaction_cancelled')
                claimed = self.interactions.get(ident)
                current_run = self.store.get(row['run_id'])
                if claimed is None or claimed['state'] != 'resuming' or claimed['revision'] != revision + 1 or \
                        current_run is None or current_run['state'] == 'cancelled':
                    raise ValueError('interaction_cancelled')
                if data['job_id']:
                    value = self.resume_job(data['job_id'], use_current_backend=True)
                    code = 202
                elif checkpoint['task_id'] and data['scope_id'] and (checkpoint.get('expected_outputs') or checkpoint.get('planned_outputs')):
                    task = self.server.tasks.get(checkpoint['task_id'])
                    if not task or task['state'] != 'waiting_user':
                        raise ValueError('interaction_cancelled')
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
        bridge = self.server.computer_control
        return self._can_run_desktop_task(RuntimeSettings.route(config, 'computer'), bridge) if bridge else ()

    def _can_run_desktop_task(self, config, bridge):
        from tool_gateway.computer_toolset import available
        if config['backend'] == 'acp' and self._acp_error(config, False):
            return ()
        probe = self._acp_probes.get(config['acp_agent']) if config['backend'] == 'acp' else None
        return available(config, bridge, probe and probe['capabilities'])

    def _avatar_motions(self):
        motion, chooser = self.server.motion, self.server.spatial.chooser
        rows = [m for m in motion.motions() if chooser is None or m['id'] not in chooser.pack.missing]
        off = {m['id'] for m in rows if chooser is not None and not chooser.switches.get(m['id'], True)}
        return [m for m in rows if m['id'] not in off], off

    def _native(self, name, args, *, run_id, is_current):
        if not is_current():
            return {"error": {"code": "run_cancelled"}}
        if name == 'avatar_outfit':
            return self.looks.change(args)
        if name in AVATAR_SCHEMAS:
            try:
                _validate_arguments(args, AVATAR_SCHEMAS[name])
            except WorkspaceError:
                return {'error': {'code': 'invalid_arguments'}}
            return self._avatar(name, args, run_id, is_current)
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
                for member in opened:
                    result = member.result or {}
                    status = 'completed' if result.get('success') else 'cancelled' if not is_current() else 'failed'
                    attrs = self._metered('desktop_task', config, result.get('model') or self._model(config), status,
                                          result.get('usage') or {}, result.get('cost_usd'),
                                          round((time.monotonic() - started) * 1000))
                    trace = run_trace(self.server, run_id)
                    if trace:
                        self.server._step(trace, 'model.usage', new_span_id(), attrs=attrs)
                    else:
                        self.server._decision('model.usage', attrs, actor)
        return self.tools.desktop.call(SessionKey("character", run_id, None), name, args, guide=self.server.guide,
                                       is_current=is_current)

    def _avatar(self, name, args, run_id, is_current):
        server = self.server
        if name == 'avatar_facing_status':
            return server.spatial.facing_status(args.get('behavior_id'))
        if name == 'avatar_motions_list':
            return {'motions': self._avatar_motions()[0]}
        if name == 'avatar_outfits_list':
            return self.looks.outfits()
        trace = run_trace(server, run_id)
        generation = trace['generation'] if trace else server.turn_generation
        trace_id = trace['trace_id'] if trace else new_trace_id()
        asked = trace is not None and trace['source'] in ('text', 'voice')
        linkage = {'trace_turn_id': run_id,
                   'trace_epoch': (trace['reset'], trace['history'], trace['trace_generation'])} if trace else {}
        if name == 'avatar_face':
            kind, hold = 'face', args.get('hold_seconds', 10)
            if server.facing_decisions: server.facing_decisions.defer(hold)
            result = server.spatial.request_facing(args['yaw_degrees'], args['reason'], hold, valid=is_current,
                                                   trace_id=trace_id if trace else None, **linkage)
        elif name == 'avatar_motion':
            kind = 'perform'
            listed, off = self._avatar_motions()
            if args['action_id'] in off:
                return {'accepted': False, 'reason': 'switched_off'}
            if args['action_id'] not in {m['id'] for m in listed}:
                return {'accepted': False, 'reason': 'unknown_action'}
            result = server.motion.play_action(args['action_id'], generation=generation, trace_id=trace_id,
                                               asked=asked, **linkage)
        else:
            kind = 'short_walk'
            stage = server.spatial.motion_stage()
            if stage is None:
                return {'accepted': False, 'reason': 'no_stage'}
            spec = move_spec(args['where'], stage, generation, trace_id, linkage, asked)
            if spec is None:
                return {'accepted': False, 'reason': 'already_there'}
            admitted, reason = server.spatial.offer(spec)
            if not admitted:
                return {'accepted': False, 'reason': reason}
            result = {'accepted': True, 'behavior_id': spec['behavior_id']}
        if trace and result['accepted']:
            server._step(trace, 'behavior.dispatched', new_span_id(),
                         attrs={'behavior_id': result['behavior_id'], 'behavior_type': kind})
        return result

    def _metered(self, purpose, config, model, status, usage, cost_usd, duration_ms):
        provider, channel = account(config)
        self.server.usage.record(model, purpose, SimpleNamespace(**usage), status=status, provider=provider,
                                 channel=channel, cost_usd=cost_usd, cost_source="sdk_estimate" if cost_usd is not None else None)
        return usage_attrs(purpose, config["backend"], model, status, usage, cost_usd, duration_ms)

    def _model(self, config):
        h = HARNESSES[config["backend"]]
        model = config["model"] or h.default_model
        if not model and h.provider is None and not config["provider"]:
            try:
                model = self._pi_route(config)[2]
            except ValueError:
                pass
        return model

    def _pi_route(self, config):
        """(pi connection, key, model) of the provider saved in 「pi 账号与凭据」, for pi without a runtime provider."""
        try:
            provider, backend, key = self.server.models.connection()
        except ModelError as error:
            if str(error) == "secret_store_unavailable":
                raise ValueError(str(error)) from error
            # A missing key is no connection; the other codes say why the saved one is no use.
            raise NoPiConnection("pi_connection_missing" if str(error) == "missing_api_key" else str(error)) from None
        auth = config["auth_source"]
        if auth == "local_no_auth" and provider != "compatible":
            raise ValueError("local_no_auth_requires_compatible")
        if provider == "compatible":
            value = self._pi_connection({**config, "provider": "compatible",
                                         "auth_source": "api_key" if auth == "existing_login" else auth})
        elif provider in ("anthropic", "openai", "deepseek", "xai"):
            base_url = backend["base_url"].rstrip("/")
            if base_url and api_url_problem(base_url):
                raise ValueError("invalid_api_url")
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
        return value, key, backend.get("model", "")

    def _pi_connection(self, config):
        provider = config["provider"]
        if not provider:
            value, _, model = self._pi_route(config)
            if not (config["model"] or model):
                raise ValueError("select_model")
            return value
        if provider in PROFILES:
            return connection(provider, self.server.models.snapshot(), config['auth_source'])
        if provider != "compatible":
            if config["auth_source"] == "local_no_auth":
                raise ValueError("local_no_auth_requires_compatible")
            value = {"provider": provider, "auth_source": config["auth_source"]}
            if config["auth_source"] == "api_key":
                value["base_url"] = self.server.models.snapshot()["backends"].get(provider, {}).get("base_url", "").rstrip("/")
            return value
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
        """Whether Pi's offline catalog prices the model, so that Pi stops at max_budget_usd. wait False: no subprocess."""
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
            prices = {m["id"]: m["priced"] for m in pi_catalog(self, provider)["models"]}
        except (ValueError, OSError):
            # A runtime that cannot list its catalog runs no session either; /character/runtime still answers.
            prices = None
        value = (time.monotonic(), prices)
        with self._lock:
            self._pi_prices[provider] = value
            self._pi_pricing.discard(provider)
        if background:
            self._runtime_changed()
        return value

    def _session_factory(self, definitions, config, actor_id=None, native_tools=True, max_turns=None, private_workspace=False,
                         spoken=False, retry=True):
        """native_tools False: the harness's own tools stay off. max_turns and retry reach only Pi."""
        if not plugins.on("light_ai" if config["backend"] == "pi" else "harness_bridge"):
            raise ValueError("plugin_off")
        if self.session_factory_override:
            return self.session_factory_override(definitions)
        key = self._credential(config) if config["auth_source"] == "api_key" and config["backend"] != "acp" else ""
        runner_root = paths.runner(self.state_dir) / config["backend"]
        if actor_id: runner_root = runner_root / 'jobs' / actor_id
        workspace = runner_root / "workspace" if private_workspace else self.settings.workspace()
        if private_workspace:
            workspace.mkdir(mode=0o700, parents=True, exist_ok=True)
        common = dict(state_dir=runner_root,
            api_key=key, model=self._model(config), workspace_dir=str(workspace), native_tools=native_tools)
        if config["backend"] == "pi":
            if max_turns is not None:
                common["max_turns"] = max_turns
            if not retry:
                common["retry"] = False
        else:
            common["web_access"] = config["web_access"]
        return HARNESSES[config["backend"]].session(self, config, common, definitions)

    def prewarm(self):
        with self._lock:
            if self._closing or self.server.closing:
                raise ValueError("shutting_down")
            runtime = self._ensure_runtime()
        session = runtime.warm_session()
        if session is not None:
            try:
                session.prewarm()
            finally:
                with self._lock:
                    retired = self._closing or self.server.closing or self.runtime is not runtime or runtime._session is not session
            if retired:
                raise ValueError("runtime_changed")
        self._fill_side_spare()

    def _fill_side_spare(self):
        """One that cannot start leaves the next side line to start its own."""
        config, character = RuntimeSettings.route(self.settings.snapshot(), 'chat'), self.server.character
        with self._lock:
            if self._closing or self._side_spare is not None:
                return
        runtime = self._line_runtime(config, 'side-' + uuid.uuid4().hex, {})
        try:
            runtime.warm_session(harness_tools=False).prewarm()
        except (HarnessError, ValueError) as error:
            runtime.close()
            logging.getLogger(__name__).info('side spare not started: %s', error)
            return
        with self._lock:
            keep = not self._closing and self._side_spare is None and self.server.character == character \
                and RuntimeSettings.route(self.settings.snapshot(), 'chat') == config
            if keep:
                self._side_spare = (config, character, runtime)
        if not keep:
            runtime.close()

    def _drop_side_spare(self):
        with self._lock:
            spare, self._side_spare = self._side_spare, None
        if spare is not None:
            spare[2].close()

    def restart_lines(self):
        """Once the chat runtime is retired: close her own lines' runtime and the side spare, and prewarm the next ones."""
        self._drop_embodied()
        self._drop_side_spare()
        if self.on_configured:
            self.on_configured()

    def _native_tools(self, snapshot):
        return dict(native_handler=self._native, native_tools=self.tools.registry.native_definitions(
            desktop=bool(self.server.computer_control), act=plugins.on('computer_use'),
            desktop_task=self._desktop_task_modes(snapshot)))

    def _ensure_runtime(self, current=lambda: True):
        self._auto_select()
        with self._lock:
            if not current():
                return None
            snapshot = self.settings.snapshot()
            config = RuntimeSettings.route(snapshot, "chat")
            runtime, native = self.runtime, self._native_tools(snapshot)
            if runtime is None or config != self._runtime_config or native['native_tools'] != runtime.native_tools:
                if runtime:
                    runtime.close()
                runtime = self._line_runtime(config, None, native)
                if self.server.history is not None:
                    runtime.conversation_id = self.server.history.conversations.active
                self.runtime, self._runtime_config = runtime, config
            return runtime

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
        s = self.server
        task = s.tasks.get(event['task_id']) if s.worklog is not None and event.get('task_id') else None
        run = self.store.get(event['run_id'])
        if task is None or run is None or not run['delivery_eligible'] or run['delivery_revoked'] or s.memory.paused():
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
            except Exception:
                # A read model: its failure cannot fail a tool or a turn. The exception's text may hold private content.
                logging.getLogger(__name__).warning('role_presentation_unavailable')
                self.server.registry.set_role_focus(None, generation=self.server.turn_generation)

    def _user_stop(self, runtime, **identity):
        """Before the user's stop of runtime's active run: the line it answers keeps what was shown of it (see _run_line)."""
        with runtime._lock:
            active = runtime._active
            if active and all(active[key] == value for key, value in identity.items()) and \
                    active['cancel'] in self.server._live_lines:
                self.server._user_cut.add(active['cancel'])

    def cancel_conversation(self, conversation_id, run_id, generation):
        """Stop the foreground or side run; the conversation's background jobs stop only through their own cancel."""
        with self.server._turn_lock:
            root = self.store.get(run_id)
            if root and root['conversation_id'] == conversation_id and root['generation'] == generation and \
                    (root['result'] or {}).get('continuation'):
                return self._cancel_run(run_id, generation)
            asked = {'run_id': run_id, 'generation': generation, 'conversation_id': conversation_id}
            side = self._side_runtime(run_id)
            if side is not None:
                self._user_stop(side, **asked)
                if side.cancel('client_cancel', **asked) is None:
                    return 409, {'error': 'run_finished'}
                self.server.cancel_run_speech(run_id)
                return 202, {'run_id': run_id, 'cancellation_requested': True}
            runtime = self.runtime
            cancelled = None
            with runtime._lock if runtime else self._lock:
                current = runtime._active if runtime else None
                if not current or current['conversation_id'] != conversation_id:
                    with self.store.lock:
                        current = self.store.db.execute('SELECT run_id,generation FROM character_runs WHERE conversation_id=? '
                                                        'ORDER BY started_at DESC LIMIT 1', (conversation_id,)).fetchone()
                    if current is None and self.jobs:
                        current = next((job for job in self.jobs.store.list(limit=None)
                                        if job['conversation_id'] == conversation_id), None)
                identity = {key: current[key] if current else None for key in ('run_id', 'generation')}
                if identity != {'run_id': run_id, 'generation': generation}:
                    return 409, {'error': 'run_changed', **identity}
                if runtime:
                    self._user_stop(runtime, **asked)
                    cancelled = runtime.cancel('client_cancel', **asked)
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
                # say registered the cancel event before its thread; its generation keeps a later turn untouched.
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
        """Follows continuation receipts, at most 64 from each root."""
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
        """Blanks what the words of run_ids named; the runs of the jobs they dispatched."""
        run_ids, jobs, dispatched = set(run_ids) - {None}, [], set()
        memory, tasks = self.server.memory, self.server.tasks
        store = self.jobs.store if self.jobs else JobStore(memory)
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
        owned = run_ids.union(*(runs for _, runs, _ in jobs))
        with self.store.lock:
            task_ids = {task_id for run_id, task_id in self.store.db.execute(
                'SELECT run_id,task_id FROM character_runs WHERE task_id IS NOT NULL') if run_id in owned}
        task_ids.update((job['result'] or {}).get('task_id') for job, _, _ in jobs)
        task_ids.discard(None)
        with memory.lock:
            # The title each card was given, which _role_worklog takes from the task; '' or no row: not known.
            generated = {}
            for task_id in task_ids:
                row = memory.db.execute('SELECT title FROM tasks WHERE task_id=?', (task_id,)).fetchone()
                generated[task_id] = (row and row[0] or '')[:40] or None
            memory.db.executemany("UPDATE tasks SET title='' WHERE task_id=?", [(task_id,) for task_id in task_ids])
            memory.db.executemany("UPDATE personal_deliveries SET title='' WHERE canonical_task_id=?",
                [('job:' + job['job_id'],) for job, _, _ in jobs] + [('task:' + task_id,) for task_id in task_ids])
            memory.db.commit()
        DeliveryService(memory, None, None, None, validate_scope=None,
                        emit=lambda event: self.server.feed.publish('delivery', event)).revoke(run_ids | dispatched)
        work = self.server.stored_worklog()
        with work.lock:
            # A title the user wrote is not the taken-back words': it stays unless it is still the generated one.
            work.db.executemany("UPDATE task_cards SET title=CASE WHEN edited=0 OR ? IS NULL OR title=? THEN '' ELSE title END,"
                                "progress='',revision=revision+1 WHERE id=?",
                                [(generated[task_id], generated[task_id], 'task-role-' + task_id) for task_id in task_ids])
            work.db.commit()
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
        """since: stored observations from then on went, and the runs that ran since and read one go with them."""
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
                        # An ended run's words stay in its session, which invalidate ends too.
                        for run_id in affected:
                            runtime.invalidate(reason, run_id=run_id, interrupted=scope_id is None)
            if self.jobs:
                states =('queued', 'running', 'waiting_user') + (('interrupted',) if scope_id is not None else ())
                for job in self.jobs.store.list(states=states, limit=None, private=True):
                    sent = scope_id is None and {job['source_turn_id'], (job['payload'] or {}).get('source_run_id')} & affected
                    if job['run_id'] in affected or job['previous_run_id'] in affected or sent or \
                            scope_id is not None and (job['payload'] or {}).get('scope_id') == scope_id:
                        affected.add(job['run_id'])
                        # jobs.cancel settles an interrupted job only when no run is named.
                        self.jobs.cancel(job['job_id'], reason, interrupted=scope_id is None,
                            run_id=None if job['state'] == 'interrupted' else job['run_id'], generation=job['generation'])
            if scope_id is None:
                affected |= self._blank_titles(affected, reason, interrupted=True)
                self.store.redact_items(affected)
            elif self.deliveries: self.deliveries.revoke(affected)
            owned = {job['run_id'] for job in self.jobs.store.list(limit=None)} if self.jobs else set()
            for run_id in affected - owned:
                run = self.store.get(run_id)
                if run and run['state'] == 'waiting_user': self._cancel_waiting_run(run, reason)
            self.interactions.invalidate(run_ids=affected)
            for run_id in affected: self.tools.desktop.release(run_id, reason)
            self.memory_journal.redact(reason)
            return
        if reason == 'context_changed':
            with self.store.lock:
                observed = [row[0] for row in self.store.db.execute('SELECT run_id,dependencies FROM character_runs')
                    if any(d.get('source') in DERIVED for d in json.loads(row[1]))]
            observed = set(observed) | self._checkpoint_continuations(observed)
            observed |= self._blank_titles(observed, reason)
            self.store.redact_items(observed)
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
        if reason in ('context_changed', 'memory_changed'):
            self.memory_journal.redact(reason)
        with self._lock:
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
            children = []
            task_of = lambda run_id: (self.store.get(run_id) or {}).get('task_id') if run_id else None  # noqa: E731
            for job in self.jobs.store.list(states=('queued', 'running', 'waiting_user'), limit=None, private=True):
                if task_of(job['run_id']) == task_id:
                    return self.jobs.cancel(job['job_id'])
                if task_of((job['payload'] or {}).get('source_run_id')) == task_id:
                    children.append(job['job_id'])
            if children:
                if self.runtime: self.runtime.cancel('user_cancelled_task', task_id=task_id)
                for ident in children: self.jobs.cancel(ident)
                return True
            with self.store.lock:
                waiting = self.store.db.execute("SELECT run_id FROM character_runs WHERE task_id=? AND state='waiting_user'", (task_id,)).fetchall()
            if waiting:
                runs = [self.store.get(row['run_id']) for row in waiting]
                return 202 in [self._cancel_run(run['run_id'], run['generation'])[0] for run in runs if run]
            with self._lock:
                runtime = self.runtime
                run_id = runtime.cancel("user_cancelled_task", task_id=task_id) if runtime else None
            if run_id: self.tools.desktop.release(run_id, "user_cancelled_task")
            return run_id is not None

    def forget(self):
        self.interactions.invalidate()
        self.cancel("history_cleared")
        self._foreground_request = ''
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
        self.drop_default_scope(self.settings.snapshot()["scope_id"])

    def drop_default_scope(self, scope_id):
        with self._lock:
            config = self.settings.snapshot()
            if scope_id and config["scope_id"] == scope_id:
                self.settings.save({**config, "scope_id": None})

    def data_counts(self):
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

    def close(self):
        with self._lock:
            if self._closing:
                return
            self._closing = True
        self._runner_cleanup_stop.set()
        if self._runner_cleanup.is_alive(): self._runner_cleanup.join(timeout=1)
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
        """side: answer in a new read-only session while the foreground run keeps working."""
        one_off = source not in ('text', 'voice') and not side
        if not side and not one_off:
            self._foreground_request = text[:300] if trace.get('remember', True) else ''
            return self._prepare(line_id, text, cancel, generation, source, trace, **options)
        foreground = self.runtime
        if side and source in ('text', 'voice') and trace.get('remember', True) and foreground is not None:
            steered = STEER_NOTE + self.server.egress.user_text(text)
            settled = lambda accepted, code: self.server._step(trace, "steer.settled", new_span_id(),  # noqa: E731
                                                               attrs={"accepted": accepted, "code": code})
            threading.Thread(target=foreground.steer, args=(steered, settled), name='foreground-steer', daemon=True).start()
        self._auto_select()
        snapshot = self.settings.snapshot()
        config = RuntimeSettings.route(snapshot, 'chat')
        if one_off and snapshot['effort'] is None and (snapshot['routes'].get('chat') or {}).get('effort') is None:
            config['_turn_effort'] = 'low'
        native = self._native_tools(snapshot) if one_off else {}
        conversation = self.server.history.conversations.active if self.server.history else None
        with self._lock:
            runtime = self._embodied_runtime(config, native, conversation) if one_off else None
            spare = None
            if side and self._side_spare is not None:
                *route, spare = self._side_spare
                self._side_spare = None
                if route != [config, self.server.character]:
                    spare.close()
                    spare = None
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
                    try:
                        session = runtime.warm_session(harness_tools=False)
                        if session is not None:
                            session.prewarm()
                    except ValueError as error:
                        if str(error) != 'runtime_changed':
                            raise
                threading.Thread(target=warm_next, name='embodied-warm', daemon=True).start()

    def _line_runtime(self, config, actor_id, native):
        return PersonalAgentRuntime(paths.character_agent(self.state_dir),
            lambda definitions, own_tools: self._session_factory(definitions, config, actor_id, spoken=True,
                native_tools=own_tools and own_tools_in_chat(config['backend'])),
            self.workspace, tasks=self.server.tasks, backend=config['backend'], model=self._model(config),
            event_sink=self._event, run_store=self.store, tools=self.tools, effort=config['_turn_effort'],
            egress=self.server.egress,
            # The main session (no actor of its own) keeps its words; Pi drops an earlier turn's material itself.
            fresh_turns=actor_id is not None and config['backend'] != 'pi',
            served_window=lambda: self._served_window(config), **native)

    def _served_window(self, config):
        """The window the compatible API's server holds config's model with; None on another connection or when unread."""
        from models.model_backends import served_window
        if config['backend'] != 'pi':
            return None
        try:
            connection = self._pi_connection(config)
        except ValueError:
            return None
        return served_window(connection['base_url'], self._model(config)) if connection['provider'] == 'compatible' else None

    def _embodied_runtime(self, config, native, conversation):
        """Under self._lock: the runtime her own lines share; None while a line runs on it, and after shutdown."""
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
            self._embodied_heard = HeardTurns()
        return runtime

    def _drop_embodied(self):
        with self._lock:
            runtime, self._embodied, self._embodied_config = self._embodied, None, None
            self._embodied_heard = HeardTurns()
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
        resident = not main and runtime is self._embodied
        runtime = runtime or self._ensure_runtime(current)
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
            # The heard turns of a line's session that outlives it; None: a session of its own.
            heard = self._main_heard if main else self._embodied_heard if resident else None
            unheard = heard.start(line_id, mouth.history, cancel) if heard else set()
            card, motion = bound(server.characters.load_card(server.character), effective(server),
                                 service_available=motion_service_available(server))
            package = server.characters.package(server.character)
            lore = mouth.pick_lore(text)
        building = time.monotonic()
        if not current():
            return PreparedReply(mouth, "", runtime.model, error="cancelled")
        egress = server.egress
        card = called(localized(card, self.reply_language.current(setting)), server.memory.title())
        main_session = not side
        native = main_session and source in ("text", "voice") and trace.get("remember", True)
        # A live proposal is a user-initiated, fresh request. Never transfer private context or a checkpoint.
        live_offer = None
        if native and not resume_run_id and not scope_id and plugins.on("screen_live") and server.live.active():
            live_offer = server.live.review_offer(egress.user_text(text))
        orchestration = OrchestrationTurn(self, egress.user_text(text), snapshot, server.character, scope_id, line_id,
            utterance=text, live_offer=live_offer) if main_session and trace.get('remember', True) else None
        question = QuestionTurn(self.interactions, snapshot['interactive_tools'], line_id, server.character,
            egress.user_text(text), scope_id) if main_session and trace.get("remember", True) and plugins.on("personal_agent") else None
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
            allowed=source in ("text", "voice") and trace.get("remember", True)) if main_session else None
        span, started = new_span_id(), time.monotonic()
        server._step(trace, "model.started", span, attrs={"model": runtime.model or DEFAULT_MODEL, "call": "character_agent", "kernel": runtime.backend})

        def first_token():
            server._step(trace, "model.first_token", span)
            over = trace.pop("glance_over", None)  # a proactive line's glance at the screen (TurnsMixin._glance)
            if over is not None:
                over("first_token")
        try:
            # The native grant outlives the run by minutes and blocks the next run's session with desktop_busy.
            with self.tools.session(SessionKey("character", line_id,
                    server.history.conversations.active if server.history else None)):
                answer = runtime.run(run_id=line_id, text=egress.user_text(text), system_prompt=system, history=history,
                    character_id=server.character, generation=generation, scope_id=scope_id, context=context, directives=directives, unheard=unheard, before_input=before_input, language=self.semantic.reply(),
                    cancelled=cancel, is_current=current, expected_outputs=expected_outputs, resume_run_id=resume_run_id,
                    allow_actions=native, mode=mode,
                    remember=trace.get("remember", True),
                    knowledge=knowledge, memory_session=memory_session, harness_tools=native,
                    orchestration_session=orchestration, question_session=question,
                    product_guide_session=product_guide,
                    web_session=self._web_turn(snapshot['web_access'],
                                               native_web(route_config) if native else frozenset(), line_id,
                                               server.character, scope_id, current, egress, read_url=read_url)
                        if trace.get("remember", True) and (main_session or read_url) else None,
                    conversation_id=trace.get("conversation_id") or (server.history.conversations.active if server.history else None),
                    on_first_token=first_token,
                    on_tool=lambda *event: server._trace_tool(trace, *event),
                    setup_ms={"context_build_ms": round((time.monotonic() - building) * 1000),
                              "lock_wait_ms": lock_wait_ms, "look_wait_ms": look_wait_ms})
        finally:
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
        provider, channel = account(route_config)
        trace["model_route"] = {"provider": provider, "account_label": channel, "model": answer.model}
        duration_ms = int((time.monotonic() - started) * 1000)
        server._step(trace, "model.finished", span, status="failed" if answer.error else "ok",
            duration_ms=duration_ms, attrs=finished_attrs(answer, provider, channel))
        cut = answer.prompt_truncated
        if cut and cut["new"]:
            server.errors.record("context_window_too_small",
                f"{answer.model or DEFAULT_MODEL} served window {cut['served_window']}: prompt {cut['context_tokens']} tokens",
                turn_id=trace.get("turn_id"), trace_id=trace.get("trace_id"), component="provider")
        status = "completed" if not answer.error else "cancelled" if not current() else "failed"
        server._step(trace, "model.usage", span, attrs=self._metered("character_agent", route_config, answer.model, status,
                                                                     answer.usage, answer.cost_usd, duration_ms))
        reply = PreparedReply(mouth, answer.text, answer.model, answer.usage, answer.facts, answer.error,
                              failure=answer.failure, final_item_id=answer.final_item_id, remember=trace.get("remember", True),
                              guide_actions=answer.guide_actions)
        if heard and heard.line_id == line_id:
            heard.replies.append(reply)
        return reply
