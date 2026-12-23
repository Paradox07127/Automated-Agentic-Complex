"""The tools a run itself serves: its task and files, and the desktop and her body."""
from pathlib import Path
import uuid

from character_agent.services.workspace import _relative
from infra.canonical_json import digest
from tool_gateway.registry import EFFECT_TOOLS, ToolSource, tool

TASK_TOOL = tool("task_plan",
    "Record the deliverable files of the user's request before producing them, so the user can follow the task. "
    "Use it once, at the start of work whose result is one or more files (a report, a sheet, a converted document), not to answer a question. "
    "title is a short name for the task; outputs lists every file path you will write, and files require an authorized folder for this run. "
    "It records a plan only: it grants no permission, and each output still has to be written; the task fails without a file the user named.",
    {"title": {"type": "string", "maxLength": 200},
     "outputs": {"type": "array", "maxItems": 12, "items": {"type": "string", "maxLength": 256}}}, ("title", "outputs"))

NO_FOLDER = {"error": {"code": "scope_required", "message":
    "This chat has no folder to work in. Tell the user both ways to give one: attach a file with ＋ beside the chat input, "
    "or open Features, Tasks & Schedules (功能, 派发任务与定时任务), add a folder and choose Make Default (设为默认)."}}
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
        return [*self.workspace.tool_definitions(), TASK_TOOL, PREVIOUS_ARTIFACT_TOOL] if self.workspace is not None else []

    def call(self, name, args, call_id=None):
        run = self.current
        if name == "artifact_read_previous":
            if not run.previous:
                return {"error": {"code": "checkpoint_artifact_unavailable"}}
            return self.workspace.read_artifact(run.resume_run_id, args["path"])
        if name == "task_plan":
            return self._plan(run, args["title"], args["outputs"])
        if not run.scope_id:
            return NO_FOLDER
        if name == "artifact_write":
            run.begin_task()
        value = self.workspace.call(name, args, scope_id=run.scope_id, run_id=run.run_id, is_current=run,
                                    previous_run_id=run.resume_run_id)
        if name == "artifact_write" and run():
            run.advance_plan({args["path"]: "completed"})
        return value

    @staticmethod
    def _plan(run, title, outputs):
        if not run.scope_id and outputs:
            return NO_FOLDER
        run.planned_outputs = [_relative(path) for path in outputs]
        named = [{"path": path} for path in run.planned_outputs if Path(path).name.casefold() in run.text.casefold()]
        if named:
            run.expected_outputs = {"artifacts": list({_relative(a["path"]): a for a in (*named, *run.asked)}.values())}
        run.begin_task(title)
        if run():
            run.plan_title, run.plan_outputs = title, dict.fromkeys(outputs, "pending")
            run.publish_plan(title, [{"text": path, "status": "pending"} for path in outputs], "task_plan")
        return {"task_id": run.task_id, "outputs": run.planned_outputs, "status": "running"}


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
