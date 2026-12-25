from character_agent.services.focus_tool import FocusTurn
from character_agent.services.timed_tool import TimedTurn
from character_agent.services.work import WorkTurn
from tool_gateway.registry import ToolSource, tool


def _starts(name, args):
    """Whether the call starts or adds something, which the harness may send again."""
    return name == 'work_start' or name == 'timed' and args.get('action') in ('add', 'run_now')


class OrchestrationTurn(ToolSource):
    def __init__(self, controller, text, config, character_id, scope_id, source_run_id, *, live_offer=None, shown=None):
        self.live_offer = live_offer
        self.controller = controller
        self.current = lambda: False
        self._made = {}  # what this run started, by the call that did
        work = WorkTurn(controller, text, config, character_id, scope_id, source_run_id, shown)
        self.spawned = work.spawned
        self.parts = (TimedTurn(controller, scope_id, controller.jobs is not None), FocusTurn(controller), work)
        # With her tasks off she hands no work over, and passes on only the answer to a question of the chat.
        self.work_tools = [] if controller.jobs is None and not any(
            row['data']['character_id'] == character_id for row in controller.open_questions()) else [
            definition for definition in work.tool_definitions() if controller.jobs is not None or definition['name'] == 'work_manage']

    def open(self, current):
        self.current = current
        for part in self.parts: part.open(current)

    def tool_definitions(self):
        tools = [definition for part in self.parts[:-1] for definition in part.tool_definitions()] + self.work_tools
        if self.live_offer:
            tools.append(tool("desktop_live", "Propose the current user message for a live walkthrough, annotation "
                              "or changing shared view. Only the user's own message goes to the protected panel "
                              "for review. No new request until the user accepts. Do not repeat the task elsewhere."))
        return tools

    def call(self, name, args, tool_call_id=None):
        key = repr((name, args)) if _starts(name, args) else None
        value = self._made.get(key)
        if value is None:
            part = next((part for part in self.parts if name in [t['name'] for t in part.tool_definitions()]), None)
            value = part.call(name, args) if part else self.live_offer() if self.current() else {'error': {'code': 'run_cancelled'}}
            if key and 'error' not in value:
                self._made[key] = value
        return self.controller.knowledge().sanitize(value, part='orchestration')
