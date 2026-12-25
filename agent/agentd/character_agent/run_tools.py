"""The tools a run itself serves: its task and files, and the desktop and her body."""
import os
from pathlib import Path
import uuid

from character_agent.services.approvals import ERRORS
from character_agent.services.documents import FORMATS
from character_agent.services.workspace import WorkspaceError
from infra.canonical_json import digest
from sessions.danger import private, secret_path
from tool_gateway.registry import ToolSource, tool, tool_error

PREVIOUS_ARTIFACT_TOOL = tool("artifact_read_previous",
    "Read an artifact from the earlier run the user explicitly asked to continue; "
    "path is one of the previous_artifacts listed in the task checkpoint. "
    "Use it to revise or extend that earlier deliverable, not to read the user's current files. "
    "It only reads: it never reruns old actions, and an unknown artifact returns an error. "
    "Write revisions in this run; the old artifact is not this run's result.",
    {"path": {"type": "string"}}, ("path",))


class TaskTools(ToolSource):
    def __init__(self, workspace):
        self.workspace = workspace

    def tool_definitions(self):
        return [*self.workspace.tool_definitions(), PREVIOUS_ARTIFACT_TOOL] if self.workspace is not None else []

    def call(self, name, args, call_id=None):
        run = self.current
        if name == "artifact_read_previous":
            if not run.previous:
                return {"error": {"code": "checkpoint_artifact_unavailable"}}
            return self.workspace.read_artifact(run.resume_run_id, args["path"])
        if name == "document_read":
            return self._read(run, args)
        if name == "artifact_write":
            self.workspace.text_file(**args)  # refused before it makes a folder and a task
            run.take_output_scope()
            run.begin_task()
        return self.workspace.call(name, args, scope_id=run.scope_id, run_id=run.run_id, is_current=run,
                                   previous_run_id=run.resume_run_id)

    def _read(self, run, args):
        """From what came with this message, else from what the user gave this chat before, the last first, else any file by its
        absolute path, as far as the engine's own read may go there."""
        args = {**args, "path": os.path.expanduser(args["path"])}
        for scope_id in dict.fromkeys((run.scope_id, *(run.store.chat_scopes(run.conversation_id) if run.offer.mode == "actions" else ()))):
            if scope_id is None or self.workspace.get_scope(scope_id)["kind"] == "output":
                continue
            run.runtime.reads(scope_id)
            try:
                return self.workspace.call("document_read", args, scope_id=scope_id, run_id=run.run_id, is_current=run)
            except WorkspaceError as error:
                if error.code != "path_not_allowed" and (scope_id == run.scope_id or error.code not in ("scope_revoked", "scope_changed")):
                    raise
        if not os.path.isabs(args["path"]):
            return tool_error("path_not_allowed", message="The user gave this chat no folder that holds it. Name the file by its absolute path.")
        if Path(args["path"]).suffix.lower() not in FORMATS:  # the user is not asked about a file it cannot read
            return tool_error("document_unsupported")
        path = str(Path(args["path"]).resolve())
        if secret_path(args["path"]) or secret_path(path):
            return tool_error("path_not_allowed", message="Keys and passwords are kept there.")
        home = run.runtime.own_folder() if run.runtime.own_folder else self.workspace.output_folder(run.scope_id, run.run_id)
        if private(path) or not Path(path).is_relative_to(Path(home).resolve()):
            answer = run.runtime.ask_engine_approval({
                "run_id": run.run_id, "request_id": str(uuid.uuid4()), "title": "read: " + path, "kind": "read", "locations": [path],
                "raw_input": {"path": path}, "options": [{"option_id": "allow_once", "kind": "allow_once"}], "outside": True, "app_reader": True})
            if not isinstance(answer, str):
                return tool_error(ERRORS["denied"], message=answer[1] if answer else "The user did not allow this.")
        return self.workspace.call("document_read", {**args, "path": path}, scope_id=None, run_id=run.run_id, is_current=run)


class NativeTools(ToolSource):
    """The desktop and her body. Each effect on the desktop is in the ledger, so a repeated call acts once."""

    def __init__(self, definitions, handler, ledger):
        self.definitions, self.handler, self.ledger = definitions, handler, ledger

    def tool_definitions(self):
        return self.definitions

    def call(self, name, args, call_id=None):
        run = self.current
        if name != "desktop_act":
            return self.handler(name, args, run_id=run.run_id, is_current=run)
        run.begin_task()
        with run.lock:
            if not run():
                raise ValueError("cancelled")
            effect = self.ledger.effect(run.run_id + ":" + (call_id or str(uuid.uuid4())), run.run_id, name, digest(args))
        if effect.replay is not None:
            return effect.replay
        with effect:
            value = self.handler(name, args, run_id=run.run_id, is_current=run)
        receipt = {"effect": value.get("effect", "unknown"), "tool": name}
        error = value.get("error")
        if value.get("dispatched") is False or isinstance(error, dict) and error.get("dispatched") is False:
            receipt["effect"] = "not_executed"
        settled = receipt["effect"] in ("confirmed", "not_executed")
        effect.settle("committed" if settled else "unknown", receipt)
        return value
