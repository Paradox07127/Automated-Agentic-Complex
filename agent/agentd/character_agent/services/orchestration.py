from concurrent.futures import Future
import threading

from character_agent.services.dailies_tool import DailiesTurn
from character_agent.services.table_tool import CardTableTurn
from character_agent.services.focus_tool import FocusTurn
from character_agent.services.timed_tool import TimedTurn
from character_agent.services.work import WorkTurn
from infra.canonical_json import dump
from tool_gateway.registry import ToolSource, tool, tool_error


def _starts(name, args):
    """Whether the call starts or adds something, which the harness may send again."""
    return name in ('work_start', 'focus_extend') or name == 'timed' and args.get('action') in ('add', 'run_now') \
        or name == 'game_dailies' and args.get('action') == 'start' or name == 'card_table' and args.get('action') == 'deal'


class OrchestrationTurn(ToolSource):
    def __init__(self, controller, text, config, character_id, scope_id, source_run_id, *, live_offer=None, shown=None):
        self.live_offer = live_offer
        self.controller = controller
        self.current = lambda: False
        self._lock = threading.Lock()
        self._made = {}  # what this run started, by the call that did
        work = WorkTurn(controller, text, config, character_id, scope_id, source_run_id, shown)
        self.spawned = work.spawned
        self.parts = (TimedTurn(controller, scope_id, controller.jobs is not None), FocusTurn(controller), DailiesTurn(controller), CardTableTurn(controller),
                      work)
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
        value = self._start_once(name, args) if _starts(name, args) else self._dispatch(name, args)
        return self.controller.knowledge().sanitize(value, keep_work_id=True)

    def _dispatch(self, name, args):
        part = next((part for part in self.parts if name in [t['name'] for t in part.tool_definitions()]), None)
        if part:
            return part.call(name, args)
        if name != 'desktop_live':
            return tool_error('plugin_off')
        return self.live_offer() if self.current() else {'error': {'code': 'run_cancelled'}}

    def _start_once(self, name, args):
        key = (name, dump(args))
        pending = Future()
        with self._lock:
            first = self._made.setdefault(key, pending)
        if first is not pending:
            return first.result()
        try:
            value = self._dispatch(name, args)
        except BaseException as error:
            with self._lock:
                del self._made[key]
            pending.set_exception(error)
            raise
        if 'error' in value:
            with self._lock:
                del self._made[key]
        pending.set_result(value)
        return value
