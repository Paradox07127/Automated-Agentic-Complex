"""Harnesses never receive the UI token."""
from functools import wraps
from urllib.parse import unquote

from character_agent.services.workspace import WorkspaceError
from character_agent.services import work_list
from character_agent.services.work_list import WorkError
from character_agent.services.taken_back import revoke_deliveries
from character_agent.harness import acp_agents, model_list
from character_agent.harness.registry import HARNESSES
from character_agent.engine import KernelNotReady
from infra import plugins
from infra.secrets import ModelError
from personal.history import is_conversation_id

WORK_CONFLICTS = frozenset(('plugin_off', 'scope_revoked', 'checkpoint_missing', 'already_answered', 'job_not_resumable', 'archived',
                            'not_started', 'character_busy'))


def _memory_run(run):
    return {**{key: run[key] for key in ("run_id", "purpose", "backend", "model", "character_id", "started_at")},
            "finished_at": run["ended_at"], "state": (run["result"] or {}).get("outcome", run["state"])}


def _her_tasks(controller):
    """Whether her own tasks are on; off, the list has the sessions the user began alone."""
    on = plugins.on('personal_agent')
    if on and controller.jobs is None:
        raise WorkError('job_store_unavailable', 503)
    return on


SNAPSHOT = {'interactions': lambda controller: {'requests': controller.open_questions()},
            'work': lambda controller: work_list.page(controller.server)}


def _answered(server, action):
    """(status, body) of action(controller), or of its refusal."""
    if server.closing:
        return 503, {"error": "shutting_down"}
    try:
        return action(server.character_agent)
    except WorkError as error:
        return error.status, {'error': error.code}
    except (ValueError, WorkspaceError) as error:
        code = getattr(error, "code", str(error))
        code = code if code and all(c.isalnum() or c == "_" for c in code) else "invalid_payload"
        return 409 if code in ("interaction_version_changed", "interaction_cancelled", "interaction_character_changed",
                               "conversation_not_active", "version_conflict") else 400, {"error": code}
    except OSError:
        return 503, {"error": "runtime_storage_unavailable"}


def snapshot_part(server, part):
    return _answered(server, lambda controller: (200, SNAPSHOT[part](controller)))


def _action(action):
    """An action that gets the controller after the Handler and returns its status and body."""
    @wraps(action)
    def answer(h, *args, **body):
        reply = _answered(h.server, lambda controller: action(h, controller, *args, **body))
        if reply is not None:  # _idempotent answers by itself
            h.json(*reply)
    return answer


def _limit(h):
    try: return int(h.arg('limit', 50))
    except ValueError: raise ValueError('invalid_limit') from None


@_action
def work(h, controller):
    _her_tasks(controller)
    if set(h.query) - {'cursor', 'limit', 'conversation_id'}: raise ValueError('invalid_query')
    return 200, work_list.page(h.server, cursor=h.arg('cursor'), limit=_limit(h), conversation_id=h.arg('conversation_id'))


@_action
def create_work(h, controller, body):
    if not _her_tasks(controller): raise WorkError('plugin_off')
    def create(stored=lambda job_id: None):
        try:
            job = controller.submit_job(body['title'], body['text'], body['text'], controller.settings.snapshot().get('scope_id'),
                                        conversation_id=None, own_words=True, stored=stored)
        except KernelNotReady as error:
            return 503, {'error': error.code, 'runtime': error.runtime}
        return 202, {'id': job['job_id']}
    h._idempotent(create, body)


def _piece(controller, ident):
    _her_tasks(controller)
    piece = next(iter(work_list.works(controller, unquote(ident), everyone=True)), None)
    if piece is None: raise WorkError('unknown_work', 404)
    return piece


@_action
def work_steps(h, controller, ident):
    return 200, work_list.steps(controller, _piece(controller, ident))


@_action
def send_to_work(h, controller, ident, body):
    def send():
        if not body['text'].strip(): raise ValueError('invalid_text')
        piece = _piece(controller, ident)  # here, as a request sent again asks for work that may have gone on under another id
        conversation = piece['conversation_id']
        try:
            sent, now = work_list.send(controller, piece, body['text'], character_id=piece['character_id'],
                                       **({'conversation_id': conversation} if is_conversation_id(conversation) else {}))
        except KernelNotReady as error:
            return 503, {'error': error.code, 'runtime': error.runtime}
        except ValueError as error:
            code = getattr(error, 'code', str(error))
            if code in WORK_CONFLICTS or code.startswith('session_'): return 409, {'error': code}
            raise
        return 202, {'id': now, 'sent': sent}
    h._idempotent(send, body)


@_action
def stop_work(h, controller, ident, body):
    piece = _piece(controller, ident)
    return 202, {'id': unquote(ident), 'stopped': piece['state'] in work_list.OPEN and work_list.stop(controller, piece)}


@_action
def work_opened(h, controller, ident, body):
    work_list.opened(controller, _piece(controller, ident), body['path'])
    return 200, {'ok': True}


@_action
def interactions(h, controller):
    return 200, SNAPSHOT['interactions'](controller)


@_action
def answer(h, controller, ident, body):
    if 'answers' not in body: raise ValueError('invalid_interaction')
    return controller.answer(ident, body['expected_version'], body['answers'])


@_action
def dismiss(h, controller, ident, body):
    if 'answers' in body: raise ValueError('invalid_interaction')
    card = controller.interactions.get(ident)
    controller.interactions.dismiss(ident, body['expected_version'])
    if job_id := card['data']['job_id']:
        jobs = controller.jobs
        job = jobs and jobs.store.get(job_id)
        if job and job['state'] == 'waiting_user':
            jobs.cancel(job_id, run_id=card['run_id'], generation=job['generation'])
    else:
        run = controller.store.get(card['run_id'])
        if run and run['state'] == 'waiting_user':
            controller.cancel_run(run['run_id'], run['generation'])
    return 200, {'dismissed': True}


@_action
def local_kernels(h, controller):
    return 200, controller.engine.local_kernels()


@_action
def installed_agents(h, controller):
    return 200, controller.engine.acp_agents(refresh=h.arg("refresh") == "1")


@_action
def models(h, controller):
    query = h.query
    if set(query) - {"kernel", "acp_agent", "refresh"} or any(len(v) != 1 for v in query.values()) or \
            h.arg("refresh", "1") != "1":
        raise ValueError("invalid_query")
    kernel, agent = h.arg("kernel"), h.arg("acp_agent")
    if kernel not in HARNESSES:
        raise ValueError("invalid_kernel")
    if (agent is not None or kernel == "acp") and (kernel != "acp" or agent not in acp_agents.LOCAL_COMMANDS):
        raise ValueError("invalid_acp_agent")
    try:
        return 200, controller.engine.kernel_models(kernel, agent, refresh=bool(h.arg("refresh")))
    except ValueError as error:
        if str(error) not in model_list.ERRORS:
            raise
        return 503, {"error": str(error)}


@_action
def memory_runs(h, controller):
    limit = _limit(h)
    if not 1 <= limit <= 100: raise ValueError('invalid_limit')
    kinds = h.arg("kinds", "").split(",") if h.arg("kinds") else ()
    return 200, {"runs": [_memory_run(run) for run in controller.store.list(limit, kinds)],
                 "paused": h.server.usage.refusal('memory_extract')}


@_action
def runtime(h, controller):
    if h.arg("refresh") == "1":
        return 200, controller.engine.public(discover=True)
    controller.engine.check_login(stale_only=True)
    return 200, controller.engine.runtime_snapshot()


@_action
def change_runtime(h, controller):
    return 200, controller.configure(h.body())


@_action
def login_start(h, controller, body):
    return 200, controller.engine.login("start", body)


@_action
def login_cancel(h, controller, body):
    return 200, controller.engine.login("cancel", body)


@_action
def login_logout(h, controller, body):
    return 200, controller.engine.login("logout", body)


@_action
def web_search(h, controller):
    return 200, controller.web_search.public()


@_action
def change_web_search(h, controller):
    try:
        return 200, controller.web_search.update(h.body())
    except ModelError:
        return 503, {"error": "secret_store_unavailable"}


@_action
def scopes(h, controller):
    # Nobody reads a dropped file whose message was never sent, or whose runs are gone.
    given = controller.store.given_scopes() | h.server.history.awaited_scopes()
    return 200, {"scopes": [scope for scope in controller.workspace.list_scopes() if scope["kind"] != "drop" or scope["scope_id"] in given]}


@_action
def create_scope(h, controller, body):
    def create():
        with h.server._write_lock:
            if h.server.closing:
                return 503, {"error": "shutting_down"}
            return 201, controller.workspace.create_scope(**body)
    h._idempotent(create, body)


@_action
def revoke_scope(h, controller, ident, body):
    if body.get("unused"):
        unused = ident not in controller.store.given_scopes() | h.server.history.awaited_scopes()
        if unused:
            controller.workspace.forget_runs((), scope_ids=[ident])
        return 200, {"revoked": unused}
    controller.workspace.revoke_scope(ident)
    # A step that fails still lets the later ones take the folder's runs and what they made back.
    try:
        controller.drop_default_scope(ident)
    finally:
        try:
            controller.cancel("scope_revoked", scope_id=ident)
        finally:
            revoke_deliveries(h.server.memory, scope_id=ident)
            with controller.store.lock:
                runs = {row[0] for row in controller.store.db.execute('SELECT run_id FROM character_runs WHERE scope_id=?', (ident,))}
            h.server.stack_view.forget_runs(runs)
            work_list.many_changed(h.server)
    return 200, {"revoked": True}


@_action
def revert_artifact(h, controller, body):
    return 200, controller.workspace.revert_artifact(**body)


@_action
def runs(h, controller):
    if set(h.query) - {'run_id'}: raise ValueError('invalid_query')
    asked = list(filter(None, h.query.get('run_id', ())))
    if not asked: return 200, {"runs": controller.store.list()}
    found = [controller.store.get(run_id) for run_id in dict.fromkeys(asked)]
    return 200, {"runs": [run for run in found if run is not None]}


@_action
def run_items(h, controller, ident):
    if controller.store.get(ident) is None:
        return 404, {"error": "unknown_run"}
    return 200, {"items": controller.store.items(ident)}
