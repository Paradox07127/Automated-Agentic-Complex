"""Starts what she does unasked: rituals, proactive lines, thoughts, signals and her body's routine."""
import datetime
import threading

from character.behavior import Behavior
from character.judge import Judge
from character.proactive import Proactive
from character.signals import Signals
from character.thoughts import Thoughts
from character_agent.services.worklog_digest import project
from daemon.named_sessions import named_sessions
from infra import paths, plugins
from personal.rituals import Rituals
from personal.worklog import work_row_allowed


def thought_work(server, allowed, cwds):
    """allowed(row): the row's consents hold."""
    projects = {project(cwd) for cwd in cwds} - {None}
    cards = [c for c in server.worklog.tasks(("active",)) if c["project"] in projects and allowed(c)][:2]
    lines = [f"- Active task: {c['title']}" + (f"; next step: {c['next_step']}" if c["next_step"] else "") for c in cards]
    today = server.worklog.day(datetime.date.fromtimestamp(server.clock()).isoformat())
    if today is not None and today["headline"] and allowed(today):
        lines.append(f"Today so far: {today['headline']}")
    return "\n".join(lines)[:400]


def start(server, store_db):
    light, awareness = plugins.on("light_ai"), plugins.on("screen_awareness")
    server.rituals = Rituals(store_db, memory=server.memory, character=lambda: server.character,
                             lock=store_db._idle_lock,
                             summary=server.day_session_summary if plugins.on("daily_brief") else None,
                             arc=server.day_arc if plugins.on("daily_brief") else None, on_change=server.ritual_check,
                             greeted=server.returning.welcomed_on)

    def work(cwds):
        return thought_work(server, lambda row: work_row_allowed(server, row), cwds) if server.worklog else ""

    if awareness and light:
        from character_agent.services.semantic import SemanticJudge
        server.proactive = Proactive(server.attention, server.gate, server.feed.publish,
                                     lambda: server.live.active() or server.busy(),
                                     judge=Judge(SemanticJudge(server.character_agent.semantic, "proactive_decide"),
                                                 paths.proactive_judge_log(server.state_dir)),
                                     activity=server.activity, claim=server.claim_line,
                                     sessions=lambda: named_sessions(server),
                                     log=server.proactive_log, user=server.user_title,
                                     language=server.character_agent.semantic.reply,
                                     absence=lambda: server.user_now.snapshot()["absence"],
                                     presence=lambda: server.user_now.snapshot()["presence"], work=work)

    if light:
        server.thoughts = Thoughts(server.gate, server._proactive_publish, server.character_agent.semantic,
                                   scene=server.activity, context=server._attention_context,
                                   sessions=lambda: named_sessions(server),
                                   consent=server.page_text_allowed,
                                   egress=server.egress, work=work, log=server.proactive_log, user=server.user_title,
                                   presence=lambda: server.user_now.snapshot()["presence"])
        server.thoughts.on_decision = server._decision

    if server.proactive is not None:
        def interpreted(character, body):
            if character == server.character:
                server.thoughts.interpreted(body)
                server.proactive.interpreted(body)
        server.character_agent.observations.listeners.append(interpreted)
        server.proactive.judge.on_decision = server._decision

    if light:
        server.signals = Signals(server.gate, server.thoughts, server.registry, sessions=server.sessions,
                                 presence=lambda: server.user_now.snapshot()["presence"],
                                 allowed=lambda row: server.attention is not None and server._signals_allowed(row),
                                 pending=server.broker.pending, clock=server.clock, worklog=server.worklog,
                                 semantic=server.character_agent.semantic,
                                 report_time=server.rituals.report_time, egress=server.egress,
                                 work_allowed=lambda row: work_row_allowed(server, row),
                                 absent=lambda: server.user_now.snapshot()["absence"] is not None,
                                 look=lambda app: server.spatial.computer_use(
                                     app, server.attention.front_window(app) if server.attention else None))
    server.behavior = Behavior(server.registry.set_activity, server._decision, routine=server.spatial.director.routine,
                               state=server.state_view)
    # the Director decides her body activity and publishes it through her Behavior
    server.spatial.director.behavior, server.spatial.director.facts = server.behavior, server.situation
    if server.capture is not None:
        server.capture.judge.on_decision = server._decision
    if server.character_agent is not None:
        server.character_agent.semantic.on_usage = server._decision
    server.spatial_thread = threading.Thread(target=server.spatial.run, args=(server._stopped, server.polls_paused),
                                             daemon=True)
    server.spatial_thread.start()
    threading.Thread(target=server.presence_feed.run, args=(server._stopped,), daemon=True).start()
    threading.Thread(target=server.user_now.run, args=(server._stopped,), daemon=True).start()
