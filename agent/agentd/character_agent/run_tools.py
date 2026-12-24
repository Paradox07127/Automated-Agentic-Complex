"""The tools a run itself serves: its task and files, and the desktop and her body."""
import uuid

from infra.canonical_json import digest
from tool_gateway.registry import EFFECT_TOOLS, ToolSource, tool

NOTHING_ATTACHED = {"error": {"code": "scope_required", "message":
    "The user has given this chat no file or folder to read. Ask them to attach it with ＋ beside the chat input."}}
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
        if name == "document_read" and (not run.scope_id or self.workspace.get_scope(run.scope_id)["kind"] == "output"):
            return NOTHING_ATTACHED
        if name == "artifact_write":
            self.workspace.text_file(**args)  # refused before it makes a folder and a task
            if not run.scope_id:
                run.scope_id = self.workspace.create_output_scope()["scope_id"]
            run.begin_task()
        return self.workspace.call(name, args, scope_id=run.scope_id, run_id=run.run_id, is_current=run,
                                   previous_run_id=run.resume_run_id)


class NativeTools(ToolSource):
    """The desktop and her body. Each effect on the desktop is in the ledger, so a repeated call acts once."""

    def __init__(self, definitions, handler, ledger):
        self.definitions, self.handler, self.ledger = definitions, handler, ledger

    def tool_definitions(self):
        return self.definitions

    def call(self, name, args, call_id=None):
        run = self.current
        if name not in EFFECT_TOOLS:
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
        if name == "desktop_task":
            receipt["code"] = value.get("code")
            if error:
                receipt["effect"] = "not_executed"
        elif value.get("dispatched") is False or isinstance(error, dict) and error.get("dispatched") is False:
            receipt["effect"] = "not_executed"
        settled = receipt["effect"] in ("confirmed", "not_executed") if name == "desktop_act" else \
            receipt["effect"] == "not_executed" or receipt["code"] == "completed"
        effect.settle("committed" if settled else "unknown", receipt)
        return value
