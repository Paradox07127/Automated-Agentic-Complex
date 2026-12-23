"""Prompt, history egression, and live turn-context assembly for CharacterAgentController."""
import json
import re

from brain.egress import redact
from brain.language import SYSTEM_RULE
from brain.markers import unsounded
from brain.persona import catchphrases_in, prompt_user, render_guide_examples, render_persona
from character_agent.services import worklog_digest
from character_agent.services.personal import PERSONAL_INSTRUCTIONS
from character_agent.services.semantic import MARKER
from infra import plugins
from infra.platform import USER_MACHINE
from brain.request_bounds import forbids_live, outside, read_only
from observation.privacy import saved_switch
from voice.voice_provider import ENGINE_INFO

SIDE_INSTRUCTIONS = (
    "<side_session>\n"
    "Side session: the main session is still working on what the user asked earlier, and the user has just said something else. "
    "Answer only this message; the main work goes on without you stopping, redoing or taking it over.\n"
    "- Reply briefly in character, at the length of an everyday line. If they ask about something else, answer only that, without progress news.\n"
    "- Asked how the work is going, go by the \"Work under way\" snapshot in the material: in your own words, say the latest step it shows (what "
    "it does, not its command or tool name), its state and how many steps are done. Say you don't know only what it lacks; add no step, result or number it does not show. It is a snapshot: "
    "never say the work finished, failed or was cancelled. Without one, say only that you are still on it. "
    "If it shows a card waiting for the user's approval, say that the work waits for them and what the card asks to do.\n"
    "- Never name the machinery to the user (main session, side session, foreground, brief, snapshot, 前台, 主会话): it is the thing you are "
    "doing for them.\n"
    "- This session only reads existing knowledge: no files, desktop actions, reminders, background work or memory changes. Your message has been passed on "
    "if it adjusts the ongoing work; separate multi-step work or tools wait until the current work is done. "
    "A reminder asked for here is not set: say so, and that they can ask again once the current work is done.\n"
    "</side_session>")

# Goes ahead of the user's own words when they reach the foreground run through C8 steer.
STEER_NOTE = ("The user said this while you were working. A separate reply has already answered them aloud, so do not "
              "answer it again. If it changes what you are doing, adjust the work; otherwise continue.\n\n")

# Leads the turn's last instructions while the system prompt carries a motion rule.
MOTION_REMINDER = ("A [motion:...|seconds] marker may follow the intent marker when this line carries a clear feeling or "
                   "gesture: a greeting, good news, comfort, embarrassment or a goodbye.")
# Follows the motion reminder: her last replies' [motion:] prompts, so one gesture does not repeat in every reply.
MOTION_RECENT_NOTE = "Motions in your last replies: {}. Pick a different motion this time, or none."
# Follows MOTION_RECENT_NOTE: her library's prompts but those, which play at once when written again.
MOTION_LIBRARY_NOTE = "Motions you have done: {}. When a motion means the same, copy its description exactly."
# Follows the style note, right before the user's words, while the motion driver is generated.
MOTION_ASKED_NOTE = ("The user may ask you to act something out, imitate something or play a game with you. Then your marker is no "
                     "listed act: write it yourself for exactly that thing. Asked for a duck, for example: "
                     "[motion:walks like a duck while swinging her arms|5].")
# In place of all of the above while her posture holds her body (Spatial.holds_posture), which plays no [motion:].
MOTION_BUSY_NOTE = "No [motion:] marker this turn."
# In its place on a turn the user began, while she can stand up from her seat (Spatial.can_rise).
MOTION_RISE_NOTE = ("You are seated. Write a [motion:...|seconds] marker only if this message of the user's asks you to do a motion: "
                    "you will stand up first by yourself, so leave standing up out of it, and going somewhere is not an act.")

# Her last replies whose catchphrases the turn's tail names; with 8 to 11 phrases a card, about three stay barred at a time.
CATCHPHRASE_REPLIES = 3
CATCHPHRASE_NOTE = ("Catchphrases in your last {} replies: {}. Word this reply another way from its first word; never "
                    "mention this note, those phrases or that you are avoiding them.")
# The openings of her last lines on an <event>, named in the tail of a line she starts herself (proactive, ritual).
OPENING_REPLIES = 3
OPENING_NOTE = "Your last lines on an event opened with: {}. Open this one another way, without mentioning this note."
_OPENING = re.compile(r"[^，。！？、；：…,.!?;:~\s]{1,8}")  # up to the first punctuation or space

CONTROLS_NOTE = "\nThe user's window, just read as its controls (the number that starts a line is that line's number):\n"
GUIDE_NOTE = ("\nHow you explain a window and point at it, from your examples (your voice and length only: their windows and "
              "numbers are not this one):\n")
# The turn directive beside a window's control tree while desktop_task is offered; {act} is ACT_WAY or ACT_OFF_WAY.
WAYS_NOTE = ("The user's window is in the material as controls. Help the way they want it, judged by what they want to happen, "
             "not by single words:\n"
             "- Explain, when they ask where or what something is, or what happened: answer in your reply and point with "
             "[point:#n]; call no tool.\n"
             "- Guide, when they want to do it with their own hands and learn it, step by step: call desktop_task with mode "
             "guide; it frames one control at a time and waits for their click. Pointing in your reply does not guide.\n"
             "{act}"
             "For example, 「字号在哪里改？」 or \"Where is the font size?\" is explain; 「带我把字号改成 24」 or \"Walk me through "
             "changing it\" is guide; {act_example}")
ACT_WAY = ("- Act, for a requested change to one named control use desktop_observe, desktop_act and check the returned diff. "
           "For dependent steps, if offered by the tool, use desktop_task with mode act.\n",
           "「帮我把字号改成 24」 or \"Change it for me\" is act.")
ACT_OFF_WAY = ("- When they want it done for them, guide them with mode guide instead, and say in one sentence that you can only "
               "show the way while computer use is off.\n",
               "「帮我把字号改成 24」 or \"Change it for me\" is guide too, with that sentence.")


# These hints are priorities for the existing foreground decision, never permissions or commands.
# Match only the user's own words. In particular, a file or screen containing "click" is not a GUI request.
_PROGRAM = re.compile(r"脚本|命令行|批量|编译|跑测试|转换格式|重命名|スクリプト|一括|コマンド|"
                      r"\b(?:cli|script|shell|python|batch|rename|compile|run tests|csv|json|git)\b", re.I)
_VISUAL = re.compile(r"实时协作|实时桌面|一边.*一边|边.{1,10}边|跟着我|标注|便签|圈出|画个|画一|简笔画|"
                     r"リアルタイム|注釈|付箋|囲んで|"
                     r"\b(?:annotate|live guidance|real[- ]time|sticky note|draw (?:a|an|me|on|it))\b", re.I)
_CONTROL = re.compile(r"点击|点一下|勾选|按一下|切换|输入框|クリック|チェックを|\b(?:click|press|toggle|check the box)\b", re.I)


def execution_hint(text, offered):
    request = outside(text)
    if _PROGRAM.search(request) and not read_only(text):
        return ("Prefer an available file tool or workspace command for this request. Check the resulting data. "
                "If asked only for a script, provide it without executing it. Respect explicit GUI instructions.")
    if _VISUAL.search(request) and not forbids_live(text):
        if 'desktop_live' in offered:
            return ("For this changing view or on-screen annotation prefer desktop_live if the user wants it. "
                    "It transfers only this message after approval. Do not perform the same steps here.")
        return ("If this needs live annotation or continuous visual feedback, explain how to start or return to live "
                "desktop collaboration. Do not imply sharing has started.")
    if _CONTROL.search(request) and 'desktop_act' in offered and not read_only(text):
        return ("If the requested change is one control, use desktop_observe with text and desktop_act on the "
                "identified control directly. Read back the effect. A question or example authorizes no change.")
    return ""


def controls_material(card, controls):
    """The turn material of a window's control tree (daemon.turns), with card's guide examples after it."""
    guide = render_guide_examples(card)
    return CONTROLS_NOTE + controls + (GUIDE_NOTE + guide if guide else "")


def ways_directive(offered):
    """The turn directive on the ways to help with a window the turn holds as controls, naming only the ways offered
    (offered: the turn's tool names); "" without desktop_task."""
    if "desktop_task" not in offered:
        return ""
    act, example = ACT_WAY if "desktop_act" in offered else ACT_OFF_WAY
    return WAYS_NOTE.format(act=act, act_example=example)


def foreground_instructions(offered):
    """The main session's rules, naming only the tools in offered (the names in this turn's tool table)."""
    verify = ", ".join(name for name in ("artifact_verify", "desktop_verify") if name in offered)
    receipts = "; ".join(part for part in (verify, "avatar_facing_status" if "avatar_facing_status" in offered else "") if part)
    return (
        "<main_session>\n"
        "Main session: you answer the user directly; where these rules are silent, reason from them.\n"
        "- Sort each message; when unsure, take the cheaper reading (a short reply or one question).\n"
        "  - Chat: no task, job or write tool.\n"
        "  - Question: answer, after one search or read if needed.\n"
        "  - Venting: acknowledge the feeling briefly in your own way; no advice or task until asked, and never judge their personality or state from it.\n"
        "  - A task missing a key fact (which file, when, for whom): " + ("ask_user for" if "ask_user" in offered else "ask") +
        " the most important one; default the rest and say so on delivery.\n"
        "- Tasks. Answerable from context, memory or quick reads: answer here. Quick or direct work within your tools and scope: plan, do and check it "
        "yourself" + (" (call task_plan before producing deliverable files)" if "task_plan" in offered else "") + "." +
        (" Use background_start only when long-running or multi-step background work is warranted, giving it goal, material, deliverable and "
         "done criteria." if "background_start" in offered else "") +
        (" Use dispatch_session for separate coding sessions or code and commands in the user's own project (with their confirmation, or when "
         "they ask for Claude Code or Codex), passing the symptoms, project and done criteria." if "dispatch_session" in offered else "") +
        (" Earlier work to continue: task_continue" + (", not a new task_plan" if "task_plan" in offered else "") + "."
         if "task_continue" in offered else "") + "\n" +
        ("- When the user asks you to do a motion or pose, or a motion outside your [motion:] list fits, call avatar_motions_list, "
         "then avatar_motion.\n" if {"avatar_motions_list", "avatar_motion"} <= offered else "") +
        ("- When the user asks you to go or come somewhere on the screen, closer or farther away, call avatar_move, not a "
         "[motion:] marker with a walk in it. Seated or in the middle of something, call it all the same: you get up or finish "
         "first by yourself. What you are to do once there still goes in the marker, without the walk and without turning to the "
         "user, whom you face when you arrive.\n"
         if "avatar_move" in offered else "") +
        "- Verify by the tool's result" + (" (" + receipts + ")" if receipts else "") + "; fix and recheck, or say it failed.\n"
        "- No folder scope but files needed: ask the user to pick folders in settings.\n" +
        ("- Before reminder_create, confirm the date, time zone and item. A reminder that played was not necessarily heard or done.\n"
         if "reminder_create" in offered else "") +
        "- In a window, check each step before the next. Choose by the requested result. Prefer a domain tool, file operation, script or CLI for data processing, "
        "batch changes, builds and reproducible work when available and authorized. Check the output directly. "
        "Never drive a terminal through clicks or use shell automation to bypass desktop permissions. "
        "Respect the requested method and keep teaching and explanation read-only.\n" +
        ("- For one visible change, observe the target window as text, use desktop_act with a control ID and check "
         "the returned diff. Only request an image when visual evidence is needed and supported.\n"
         if "desktop_act" in offered else "") +
        ("- For a walkthrough use desktop_task with mode guide when offered. " +
         ("For dependent changes in one window use desktop_task with mode act if offered. Check the final state before reporting success.\n"
          if "desktop_act" in offered else "With computer use off, only mode guide is available. Tell the user they perform each step.\n")
         if "desktop_task" in offered else "") +
        ("- For live drawing or a changing shared view, use desktop_live before any desktop action. "
         "It requests user confirmation in the collaboration panel. Stop there and report that it is pending.\n"
         if "desktop_live" in offered else "") +
        "- Report the result first (done and where, or where stuck), citing only tool results; never state or guess a background result before it "
        "ends; name failed or unchecked parts and the next step.\n"
        "</main_session>")


# /say `surface` values as the context names them; api/speech.py accepts only these.
SURFACE_NAMES = {
    'quick_input': 'desktop quick input',
    'bubble_reply': 'a reply to your bubble',
    'thought_offer': 'accepting your suggestion',
    'chat': 'the chat page',
}
# lore tier -> label, in render order
LORE_LABELS = {
    "official": "Lore (game canon: your own life and world, not the user's)",
    "inferred": "Lore (guesswork, not canon: give it as your impression, hedged)",
    "fanon": f"Lore (your desktop life on {USER_MACHINE}, apart from the game story)",
}

PROFILE_LIMIT = 12  # stated/confirmed preferences & agreements the system prompt carries
PROFILE_CHARS = 2000
PROFILE_NOTE = "What you know about the user (their own stated preferences and agreements; follow the agreements):"
LORE_TOPICS_NOTE = ("Topics of your own past and world (a topic's note comes in the turn's material when it comes up{}; "
                    "never recite one unasked):")
RELATED_FACTS = 4  # confirmed memory facts a turn's context carries beside the profile, matched on the user's words
RELATED_FACTS_CHARS = 1200  # characters of those facts' JSON (summed per item), the introducing sentence excluded
RECALLED_EPISODE_CHARS = 1500  # characters of the JSON of the one episode a line that recalls an earlier time brings along
SOURCE_PREVIEW_CHARS = 600  # characters of each current window's text in the observation block
OBSERVATIONS_NOTE = ("Screen observations (inferred, not facts: never state them as fact; look back with observation_read or "
                     "observation_image, which also read changes not yet analyzed):")
_LOCAL_TIME_SECONDS = re.compile(r"^(Local time: \d{4}-\d{2}-\d{2} \d{2}:\d{2}):\d{2}\b")


def _extract_local_time(context):
    """Splits a leading 'Local time: ...' line from server.context() and strips any seconds so the stable
    prefix stays cacheable across turns."""
    if not context.startswith("Local time: "):
        return "", context
    first, sep, rest = context.partition("\n")
    return _LOCAL_TIME_SECONDS.sub(r"\1", first), rest if sep else ""


def render_observations(observed, offered):
    """observations.context() as the turn's lines: tasks, facts and the current windows' text, without the ids, evidence
    and queue figures the program keeps; "" when it holds none of them. offered: the turn's tool names, which decide
    whether a window carries the id observation_read takes."""
    lines = []
    if observed.get('error'):
        lines.append('Screen reading is not working right now.')
    tasks = observed.get('tasks', [])
    if tasks:
        lines.append('Tasks:')
    for task in tasks:
        line = f"- {task['title']} [{task['state']}]"
        if task.get('current_step'):
            line += f" now: {task['current_step']}"
        if task.get('next_steps'):
            line += "; next: " + "; ".join(task['next_steps'][:2])
        lines.append(line)
    facts = observed.get('observed_facts', [])
    if facts:
        lines.append('Seen:')
    lines += [f"- {fact['text']}" for fact in facts]
    sources = observed.get('current_sources', [])
    if sources:
        lines.append('Windows now:')
    shown = set()
    for source in sources:  # newest first; an older capture of a window already listed adds nothing
        meta = source.get('metadata') or {}
        where = " — ".join(part for part in (meta.get('app'), meta.get('title')) if part) or source['origin']
        if where in shown:
            continue
        shown.add(where)
        line = f"- {where}: {' '.join(source['preview'].split())[:SOURCE_PREVIEW_CHARS]}"
        lines.append(line + (f" (id {source['id']})" if 'observation_read' in offered else ""))
    return "\n".join([OBSERVATIONS_NOTE] + lines) if lines else ""


def _egressed(history, egress):
    """history, a copy of the mouth's, changed in place to what the harness gets."""
    for turn in history:
        for message in turn:
            # Her lines may retell the screen; the user's own words keep their contacts.
            message["content"] = egress.user_text(message["content"]) \
                if message.get("role") == "user" else egress.observed(message["content"])
    return history


def assemble_turn_context(controller, server, trace, text, wait, refused, turn_started, cancel, line_id,
                          source, side, resume_run_id, lore, egress, card, offered, knowledge, profile):
    """Build turn context string and outside-context runtime directives.
    offered: the tool names this turn's run offers the model; profile: the personal_profile items the system prompt
    carries, which the related facts leave out."""
    used = []
    directives = []
    if not side and source in ("text", "voice") and trace.get("remember", True) and not resume_run_id:
        hint = execution_hint(text, offered)
        if hint:
            directives.append(hint)
    observed = controller.observations.context() if controller.observations and trace.get('remember', True) else None
    front = server.capture.window_text() if server.capture is not None else None
    # The mouth's copy of the front window's text goes when a current source of the observation context is that text.
    held = False
    if front is not None and observed is not None:
        raw_text = front['text']
        sanitized_text = redact(raw_text)[0]  # compared only: egress counts what leaves
        for s in observed.get('current_sources', ()):
            meta = s.get('metadata') or {}
            if meta.get('app') not in (None, front.get('app')) or meta.get('title') not in (None, front.get('title')):
                continue
            preview = s.get('preview', '')
            sanitized_preview = redact(preview)[0]
            if s.get('total_chars') in (len(raw_text), len(sanitized_text)) and (
                    raw_text.startswith(preview) or sanitized_text.startswith(sanitized_preview)):
                held = True
                break
    local_time_line, context = _extract_local_time(
        server.context(text, wait, refused, used, now=turn_started, window=not held, directives=directives))
    if trace.get('controls'):  # the look's window as a control snapshot (daemon.turns), whose lines she can point at
        context += controls_material(card, trace['controls'])
        ways = ways_directive(offered)
        if ways:
            directives.append(ways)
    # Only the personal agent's tasks page shows a question's card and takes its answer.
    if not side and not resume_run_id and server.history and plugins.on('personal_agent'):
        asked = controller.interactions.pending_questions(server.history.conversations.active)
        if asked:
            context += '\nYour open questions to the user: ' + '; '.join('"' + q + '"' for q in asked)
            directives.append('Your open questions listed in the material are not answered by this message; their cards stay open: '
                              'reply to this message, and ask again only if it relates.')
    if not side and trace.get('remember', True):
        waiting = controller.interactions.pending_approvals(server.character)
        if waiting:
            context += '\nYour work waits for the user to approve: ' + '; '.join(
                f'"{card["title"]}" ({card["waited_s"] // 60} min)' for card in waiting)
    if trace.get('surface'):
        context += '\nSent from: ' + (f"the user's plug-in action {trace['plugin']}" if trace.get('plugin')
                                      else SURFACE_NAMES[trace['surface']])
    if source == 'voice':
        directives.append('Sent by voice: the text is speech recognition, so a word that makes no sense may be misheard; go by the likely meaning.')
    if trace.get('quote'):
        context += '\nQuoted selection (from ' + (trace['quote']['app'] or 'an unknown app') + '): "' + trace['quote']['text'] + '"'
    if trace.get('reply_to', {}).get('kind') == 'turn':
        quoted = trace['reply_to']
        context += '\nEarlier conversation (quoted reply): ' + json.dumps(
            {'speaker': quoted['speaker'], 'text': quoted['text']}, ensure_ascii=False)
    elif trace.get('reply_to'):
        replied = server.proactive_log and server.proactive_log.text(trace['reply_to']['kind'], trace['reply_to']['id'])
        if not replied and trace['reply_to']['kind'] == 'line' and server.history:
            # Her answers are not in proactive_log: the line_id is the turn_id of its row in this conversation.
            conversations = server.history.conversations
            row = conversations.turn(conversations.active, trace['reply_to']['id'], states=('completed', 'interrupted'),
                                     model=True)
            replied = row and row['reply']
        if replied:
            context += '\nYour line the user is replying to: "' + replied + '"'
        directives.append('This message replies to your line quoted in the material; carry on from it.' if replied
                          else 'Replying to an earlier line of yours whose text is gone: follow this message and don\'t invent what you said.')
    material = server._line_material.pop(cancel, None)
    if material:
        context += "\nReminder source material: " + material
    lore_parts = []
    for tier, header in LORE_LABELS.items():
        entries = [f"\n- {entry['text']}" for entry in lore if entry["tier"] == tier]
        if entries:
            lore_parts.append(header + ":" + "".join(entries))
    if controller.jobs and trace.get('remember', True):
        goals = [f"- {goal['title']} ({goal['state']})" for goal in controller.jobs.store.goals()
                 if goal['state'] in ('active', 'paused')][:10]
        active = server.history.conversations.active if server.history else None
        now = turn_started.timestamp()
        # A failed or interrupted job a day old is history, not work at hand.
        jobs = sorted((job for job in controller.jobs.store.list()
                       if job['state'] in ('queued', 'running', 'needs_review', 'failed', 'interrupted', 'waiting_user') and
                       job['updated_at'] >= now - (86400 if job['state'] in ('failed', 'interrupted') else 7 * 86400)),
                      key=lambda job: (job['conversation_id'] != active, -job['updated_at']))[:10]
        jobs = [f"- {job['title'][:60]} ({job['state']})" + (" (this conversation)" if job['conversation_id'] == active else "")
                for job in jobs]
        while len("\n".join(jobs)) > 2000:
            jobs.pop()
        owned = controller._job_tasks()
        tasks = [f"- {task['title'][:60]} ({task['state']})" + (" (this conversation)" if run['conversation_id'] == active else "")
                 for run in controller.store.tasks_since(server.character, now - 7 * 86400)
                 if run['task_id'] not in owned
                 for task in [server.tasks.get(run['task_id']) if server.tasks else None] if task][:5]
        while len("\n".join(tasks)) > 800:
            tasks.pop()
        work = [line for label, items in (('Goals:', goals), ('Background jobs:', jobs), ('Tasks:', tasks)) if items
                for line in [label] + items]
        if work:
            context += ('\nGoals and background work (state at query time; failed and interrupted are past states; use the tools '
                        'for details or changes):\n' + "\n".join(work))
    if server.tasks and trace.get('remember', True):
        recent = server.tasks.agent_dispatches(server.character, since=turn_started.timestamp() - 7 * 86400, limit=-1)
        terminal = {'succeeded', 'needs_review', 'failed', 'accepted', 'rejected', 'cancelled',
                    'interrupted', 'denied', 'expired'}
        recent = [task for task in recent if task['state'] in terminal] + [task for task in recent if task['state'] not in terminal]
        dispatched = [f"- {task['title']} → {task['target']} ({task['state']})" for task in recent[:5]]
        if dispatched:
            context += ('\nTasks you dispatched recently (finished first; state at query time, awaiting confirmation means not '
                        'started; details via dispatch_status):\n' + "\n".join(dispatched))
    if side:
        context += controller._foreground_brief()
    if not side and trace.get('remember', True):
        facing = server.spatial.facing_status()
        if facing.get('available'):
            toward = 'toward the user' if abs(facing['requested_yaw']) < 1 else 'away from the user'
            context += f"\nYour last turn of your body ({toward}): " + \
                (facing['outcome'] if facing['outcome'] else f"{facing['phase']}, not done yet")
    dynamic_context = egress.observed(context).lstrip("\n")
    lore_block = egress.observed("\n".join(lore_parts)) if lore_parts else ""
    directives_text = egress.observed("\n".join(directives)) if directives else ""
    server._line_context[cancel] = (line_id, {kind for kind, _ in used})
    # Stable material (lore) precedes dynamic per-turn context and Local time to maximize prompt prefix reuse.
    parts = []
    if lore_block:
        parts.append(lore_block)
    if dynamic_context:
        parts.append(dynamic_context)
    facts = knowledge.related_facts(text, {item["id"] for item in profile},
                                    limit=RELATED_FACTS, max_chars=RELATED_FACTS_CHARS)
    if facts:
        parts.append("Facts the user stated or confirmed that share words with this message:\n" +
                     "\n".join(f"- {fact['text']}" for fact in facts))
    episode = knowledge.recalled_episode(text, max_chars=RECALLED_EPISODE_CHARS)
    if episode:
        parts.append("An earlier episode this message may recall (a summary of what was seen then, not the user's words): " +
                     f"({episode['date']}) {episode['text']}")
    if not side and trace.get('remember', True) and server.worklog is not None and not server.observation_paused():
        projects = {worklog_digest.project(s['cwd']) for s in server.registry.snapshot()['sessions']} - {None}
        worked = server.worklog.inject(turn_started.timestamp(), projects=projects)
        if worked:
            parts.append(egress.observed(worked))
    if observed is not None:
        seen = render_observations(observed, offered)
        if seen:
            parts.append(egress.observed(seen))
        used += [('observation_task', t['id']) for t in observed.get('tasks', [])]
        used += [('observation_source', s['id']) for s in observed.get('current_sources', [])]
    if local_time_line:
        parts.append(local_time_line)
    context = "\n".join(parts)
    server._context_assembled(trace, used, lore)
    return context, directives_text


def build_turn_prompts(controller, server, trace, text, wait, refused, turn_started, cancel, line_id,
                       source, side, resume_run_id, scope_id, setting, card, motion, embodied, own_model, mouth,
                       history, lore, unheard, egress, offered, mode):
    """Assemble system_prompt, before_input, egressed history, unheard text, context, knowledge, and directives.
    offered: the tool names this turn's run offers the model; mode: the run's tool mode (tool_gateway.registry.MODES),
    whose embodied_only turns get neither session's rules nor the personal instructions."""
    phrases = getattr(mouth, "motion_phrases", None)
    server.sync_privacy()  # a consent revoked in the saved config holds for the profile and observation context too
    knowledge = controller.knowledge(temporary=not trace.get("remember", True))
    knowledge.lore = mouth.lore
    profile = knowledge.call("personal_profile", {"limit": PROFILE_LIMIT, "max_chars": PROFILE_CHARS}).get("items", [])
    sounds = server.speech is not None and server.speech.engine.provider in ("breeze_cpp", "breeze_api") \
        and saved_switch(server.privacy_config, "voice_inline_sounds")
    spoken_zh = server.speech is not None and not server.muted \
        and ENGINE_INFO[server.speech.engine.provider].shaper == "spoken_zh"
    system = render_persona(card, motion, phrases, embodied=embodied, own_model=own_model,
                            sounds=controller.reply_language.current(setting) if sounds else None, spoken_zh=spoken_zh) + \
        ("" if mode == "embodied_only" else "\n\n" + PERSONAL_INSTRUCTIONS) + \
        ("\n" + SIDE_INSTRUCTIONS if side else "" if mode == "embodied_only" else "\n" + foreground_instructions(offered))
    if not trace.get("remember", True):
        system += ("\nThis is a temporary conversation: nothing enters long-term memory, so propose no memory changes, write no files, "
                   "take no desktop actions and start no background work; only answer and read existing knowledge. If the user wants "
                   "those, ask them to switch back to a normal conversation first.")
    # Stable for one character and one memory, so the prompt prefix stays cached across turns.
    if profile:
        system += "\n" + PROFILE_NOTE + "".join(f"\n- {item['text']}" for item in profile)
    if mouth.lore is not None and mouth.lore.entries:
        system += "\n" + LORE_TOPICS_NOTE.format(", or read it with lore_read" if "lore_read" in offered else "") + \
            "".join(f"\n- {entry['keys'][0]}" for entry in mouth.lore.entries)
    if setting != "harness":
        system += "\n" + SYSTEM_RULE
    # The card's style note, the reply language and her state come last, right before the user's words.
    mine = server.state_view.summary(prompt_user(card))  # "" with affects_behavior off or no character
    used = catchphrases_in(card, [turn[1]["content"] for turn in history[-CATCHPHRASE_REPLIES:]])
    on_event = [turn[0]["content"].startswith("<event ") for turn in history]
    history = _egressed(history, egress)
    events = [turn[1]["content"] for turn, event in zip(history, on_event) if event]
    starts = [_OPENING.match(unsounded(MARKER.sub("", reply)).strip()) for reply in events[-OPENING_REPLIES:]]
    openings = list(dict.fromkeys(hit.group() for hit in starts if hit)) if source in ("proactive", "ritual") else []
    reminded = motion and (motion != "game" or phrases)
    asked = source in ("text", "voice")
    held = reminded and server.spatial.holds_posture(asked=asked)
    rises = held and asked and server.spatial.can_rise()
    recent = server.motion.recent_prompts() if motion is True and not held else []
    known = server.motion.library_prompts() if motion is True and not held else []  # in the tail: the system prompt stays cached
    before_input = (CATCHPHRASE_NOTE.format(CATCHPHRASE_REPLIES, ", ".join(f'"{p}"' for p in used)) + "\n" if used else "") + \
        (OPENING_NOTE.format(", ".join(f'"{o}"' for o in openings)) + "\n" if openings else "") + \
        (MOTION_RISE_NOTE + "\n" if rises else MOTION_BUSY_NOTE + "\n" if held else MOTION_REMINDER + "\n" if reminded else "") + \
        (MOTION_RECENT_NOTE.format(json.dumps(recent)) + "\n" if recent else "") + \
        (MOTION_LIBRARY_NOTE.format(json.dumps(known)) + "\n" if known else "") + \
        "<reply_style>\n" + card["post_history_instructions"] + "\n</reply_style>" + \
        ("\n" + MOTION_ASKED_NOTE if motion is True and not held else "") + \
        ("\n" + controller.reply_language.tag(setting) if setting != "harness" else "") + ("\n" + mine if mine else "")
    missed = [{'user': turn[0]['content'], 'you': turn[1]['content']} for index, turn in enumerate(history) if index in unheard]
    unheard_text = '\nTurns this session has not seen, since its last reply here (oldest first; the user may answer them): ' + \
        json.dumps(missed, ensure_ascii=False) if missed else None
    context, directives = assemble_turn_context(
        controller, server, trace, text, wait, refused, turn_started, cancel, line_id,
        source, side, resume_run_id, lore, egress, card, offered, knowledge, profile)
    if scope_id:
        scope = controller.workspace.get_scope(scope_id)
        names = [f['path'] for f in scope.get('files', [])] + [r['path'] + '/' for r in scope['roots']]
        context += '\nSelected material (read it with your own file tools, without asking which; copy each path exactly ' \
                   'as written here, do not retype it, and do not list its folder): '
        context += egress.observed(', '.join(names[:32])) + (f' ({len(names)} in all)' if len(names) > 32 else '')
    return system, before_input, history, unheard_text, context, knowledge, directives
