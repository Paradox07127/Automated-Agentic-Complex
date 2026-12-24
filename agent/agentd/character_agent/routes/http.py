"""Harnesses never receive the UI token."""
from functools import wraps
import re
from urllib.parse import unquote

from character_agent.services.workspace import WorkspaceError, _relative
from character_agent.services.deliveries import DeliveryError
from character_agent.harness import acp_agents, model_list
from character_agent.harness.registry import HARNESSES
from character_agent.engine import KernelNotReady
from brain.language import localized
from daemon.line import Message
from infra.secrets import ModelError

CONTINUE_TEXT = {"zh-Hans": "请继续这项任务，并检查结果。",
                 "en": "Please continue this task and check the result.",
                 "ja": "このタスクを続けて、結果を確認してください。"}


def _memory_run(run):
    return {**{key: run[key] for key in ("run_id", "purpose", "backend", "model", "character_id", "started_at")},
            "finished_at": run["ended_at"], "state": (run["result"] or {}).get("outcome", run["state"])}


def _guard(server):
    """The (status, body) refusing every request while closing or without a controller; else None."""
    if server.closing:
        return 503, {"error": "shutting_down"}
    if server.character_agent is None:
        return 503, {"error": "character_runtime_unavailable"}
    return None


def _jobs(controller):
    if controller.jobs is None:
        raise DeliveryError('job_store_unavailable', 503)
    return controller.jobs


def _deliveries(controller):
    if controller.deliveries is None:
        raise DeliveryError('delivery_store_unavailable', 503)
    return controller.deliveries


SNAPSHOT = {'interactions': lambda controller: {'requests': controller.interactions.list()},
            'personal_tasks': lambda controller: _deliveries(controller).tasks_page(limit=50),
            'deliveries': lambda controller: _deliveries(controller).list(cursor=None, limit=50)}


def _answered(server, action):
    """(status, body) of action(controller), or of its refusal."""
    refused = _guard(server)
    if refused:
        return refused
    try:
        return action(server.character_agent)
    except DeliveryError as error:
        return error.status, {'error': error.code}
    except (ValueError, WorkspaceError) as error:
        code = getattr(error, "code", str(error))
        code = code if code and all(c.isalnum() or c == "_" for c in code) else "invalid_payload"
        return 409 if code in ("interaction_version_changed", "interaction_cancelled", "interaction_character_changed",
                               "conversation_not_active") else 400, {"error": code}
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


def _page(h, *more):
    """The page of a list the query asks for."""
    if set(h.query) - {'cursor', 'limit', 'conversation_id', 'character_id', *more}: raise ValueError('invalid_query')
    return {'cursor': h.arg('cursor'), 'limit': _limit(h),
            **{key: h.arg(key) for key in ('conversation_id', 'character_id') if h.arg(key)}}


def _limit(h):
    try: return int(h.arg('limit', 50))
    except ValueError: raise ValueError('invalid_limit') from None


@_action
def tasks(h, controller):
    page = _page(h, 'run_id')
    return 200, _deliveries(controller).tasks_page(**page, run_ids=list(filter(None, h.query.get('run_id', ()))) or None)


@_action
def task_detail(h, controller, ident):
    ident = unquote(ident)
    if not re.fullmatch(r'(job|task):[A-Za-z0-9_-]{1,160}', ident): raise ValueError('invalid_canonical_task')
    return 200, _deliveries(controller).detail(ident)


@_action
def deliveries(h, controller):
    return 200, _deliveries(controller).list(**_page(h))


@_action
def delivery_opened(h, controller, ident, body):
    return 200, {'delivery': _deliveries(controller).opened(ident, body['artifact_id'])}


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
    return 200, {"scopes": controller.workspace.list_scopes()}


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
    controller.workspace.revoke_scope(ident)
    # A step that fails still lets the later ones take the folder's runs and deliveries back.
    try:
        controller.drop_default_scope(ident)
    finally:
        try:
            controller.cancel("scope_revoked", scope_id=ident)
        finally:
            if controller.deliveries is not None:
                controller.deliveries.revoke(scope_id=ident)
    return 200, {"revoked": True}


@_action
def revert_artifact(h, controller, body):
    value = controller.workspace.revert_artifact(body["run_id"], body["path"])
    if controller.deliveries is not None:
        controller.deliveries.artifact_rewritten(body["run_id"], value)
    return 200, value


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


@_action
def cancel_run(h, controller, ident, body):
    return controller.cancel_run(ident, body['generation'])


@_action
def submit_job(h, controller, body):
    _jobs(controller)
    def submit():
        validate_say(body)
        try:
            return 202, controller.submit_job(body['title'], body['text'], body['text'],
                body['scope_id'] if 'scope_id' in body else controller.settings.snapshot().get('scope_id'),
                expected_outputs=body.get('expected_outputs'), conversation_id=None, own_words=True)
        except KernelNotReady as error:
            return 503, {'error': error.code, 'runtime': error.runtime}
    h._idempotent(submit, body)


@_action
def cancel_job(h, controller, ident, body):
    if body: raise ValueError('invalid_payload')
    return 202, {'job_id': ident, 'cancelled': _jobs(controller).cancel(ident)}


@_action
def resume_job(h, controller, ident, body):
    _jobs(controller)
    return 202, controller.job_runner.resume_job(
        ident, text=body.get('text', ''), use_current_backend=body.get('use_current_backend', False))


@_action
def cancel_task(h, controller, ident, body):
    item = h.server.tasks.get(ident)
    if item is None:
        return 404, {"error": "unknown_character_task"}
    if body or item["state"] != "running":
        return 409, {"error": "invalid_state"}
    # A coding task runs on with Agent Sessions off, when its session's own routes answer nothing.
    if not (controller.cancel_task(ident) if item["target"] == "character"
            else h.server.sessions.interrupt(item["session_id"]) == "interrupted"):
        return 409, {"error": "task_not_active"}
    return 202, {"task_id": ident, "cancellation_requested": True}


@_action
def continue_task(h, controller, ident, body):
    server = h.server
    item = server.tasks.get(ident)
    if item is None or item["target"] != "character":
        return 404, {"error": "unknown_character_task"}
    with controller.store.lock:
        runs = [row[0] for row in controller.store.db.execute(
            'SELECT run_id FROM character_runs WHERE task_id=? ORDER BY started_at DESC,rowid DESC', (ident,))]
    for background in filter(None, map(controller.jobs.store.by_run, runs)):
        return 202, controller.job_runner.resume_job(background['job_id'], text=body.get('text', ''))
    if controller.busy():
        return 409, {"error": "character_busy"}
    checkpoint = controller.store.load_checkpoint(task_id=ident)
    if checkpoint is None:
        return 409, {"error": "checkpoint_missing"}
    text = body.get("text", "").strip() or localized(CONTINUE_TEXT, server.reply_language_now())
    return server.say(Message(text, scope_id=checkpoint["scope_id"], resume_run_id=checkpoint["run_id"]))


def validate_say(body):
    expected = body.get("expected_outputs")
    if expected is not None:
        if not 1 <= len(expected["artifacts"]) <= 12:
            raise ValueError("invalid_expected_outputs")
        for artifact in expected["artifacts"]:
            _relative(artifact["path"])
    return {key: body.get(key) for key in ("scope_id", "expected_outputs", "resume_run_id")}
