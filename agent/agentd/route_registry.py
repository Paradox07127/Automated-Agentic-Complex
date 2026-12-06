"""agentd's HTTP routes: one entry per route, in the order api.handler.Handler.parse_request matches them."""
from dataclasses import dataclass, field
import re

from infra.plugins_generated import PLUGINS

DECISION_PATH = re.compile(r"^/approvals/([0-9a-f]{1,64})/decision$")
SESSION_PATH = re.compile(r"^/sessions/([^/]{1,200})/(messages|interrupt)$")
LINES_PATH = re.compile(r"^/sessions/([^/]{1,200})/lines$")
TRACE_PATH = re.compile(r"^/trace/turns/([^/]{1,64})$")
FACT_PATH = re.compile(r"^/memory/facts/([^/]{1,64})$")
CONFIRM_PATH = re.compile(r"^/memory/facts/([^/]{1,64})/confirm$")
FACT_MARK_PATH = re.compile(r"^/memory/facts/([^/]{1,64})/(locked|quiet)$")
CONTEXT_ITEM_PATH = re.compile(r"^/context/items/([^/]{1,64})$")
TASK_PATH = re.compile(r"^/tasks/([^/]{1,64})/(accept|reject)$")
COMMITMENT_PATH = re.compile(r"^/commitments/([^/]{1,64})/(cancel|snooze|complete)$")
EPISODE_PATH = re.compile(r"^/episodes/(\d{1,18})$")
EVIDENCE_PATH = re.compile(r"^/episodes/([^/]{1,64})/evidence$")
MOTION_FILE_PATH = re.compile(r"^/motions/(gm-[0-9a-f]{16})/(meta|keys)$")
MOTION_TRACKS_PATH = re.compile(r"^/motions/(gm-[0-9a-f]{16})/tracks$")
MOCAP_CLIP_PATH = re.compile(r"^/mocap/clips/(mc-[0-9a-f]{16})/(meta|keys|face)$")
CHARACTER_BINDING_PATH = re.compile(r"^/characters/([a-z0-9_-]{1,64})/binding$")
CHARACTER_VOICE_PATH = re.compile(r"^/characters/([a-z0-9_-]{1,64})/voice$")
CHARACTER_MOTION_GRAPH_PATH = re.compile(r"^/characters/([a-z0-9_-]{1,64})/motion-graph$")
CHARACTER_MOTION_GROUPS_PATH = re.compile(r"^/characters/([a-z0-9_-]{1,64})/motion-groups$")
CHARACTER_MOD_SETTINGS_PATH = re.compile(r"^/characters/([a-z0-9_-]{1,64})/mod-settings$")
CHARACTER_PROFILE_PATH = re.compile(r"^/characters/([a-z0-9_-]{1,64})/profile$")
CHARACTER_STATE_PATH = re.compile(r"^/characters/([a-z0-9_-]{1,64})/state$")
INTEGRATION_REMINDER_PATH = re.compile(r"^/integration/reminders/([0-9a-f]{1,64})$")
MEMORY_TASK_PATH = re.compile(r"^/memory/tasks/([^/]{1,64})$")
MEMORY_RUN_PATH = re.compile(r"^/memory/runs/([A-Za-z0-9_-]{1,128})$")
OWN_SESSION_PATH = re.compile(r"^/sessions/(own:[a-f0-9]{12})$")
BRIEF_PATH = re.compile(r"^/observation/briefs/(brief-[a-f0-9]{32})$")
CHARACTER_TASK_PATH = re.compile(r"^/tasks/([^/]{1,128})/(continue|cancel)$")
SCOPE_REVOKE_PATH = re.compile(r"^/agent/scopes/([^/]{1,128})/revoke$")
GOAL_PATH = re.compile(r"^/agent/goals/([a-f0-9]{32})$")
INTERACTION_PATH = re.compile(r"^/agent/interactions/([a-f0-9]{32})/(answer|dismiss|continue)$")
JOB_PATH = re.compile(r"^/agent/jobs/([a-f0-9]{32})$")
JOB_ACTION_PATH = re.compile(r"^/agent/jobs/([a-f0-9]{32})/(cancel|resume)$")
RUN_CANCEL_PATH = re.compile(r"^/agent/runs/([A-Za-z0-9_-]{1,128})/cancel$")
RUN_ITEMS_PATH = re.compile(r"^/agent/runs/([A-Za-z0-9_-]{1,128})/items$")
CONVERSATION_PATH = re.compile(r"^/conversations/([a-f0-9]{32})$")
CONVERSATION_TURNS_PATH = re.compile(r"^/conversations/([a-f0-9]{32})/turns$")
CONVERSATION_ACTION_PATH = re.compile(r"^/conversations/([a-f0-9]{32})/(activate|messages|cancel)$")
CANONICAL_TASK_PATH = re.compile(r"^/agent/tasks/[^/]{1,196}(?:/steps)?$")
CANONICAL_TASK_FILES_PATH = re.compile(r"^/agent/tasks/[^/]{1,196}/files$")
CANONICAL_TASK_DECISION_PATH = re.compile(r"^/agent/tasks/[^/]{1,196}/(accept|reject)$")
DELIVERY_RECEIPT_PATH = re.compile(r"^/agent/deliveries/delivery-[a-f0-9]{32}/(presented|viewed)$")
DELIVERY_OPENED_PATH = re.compile(r"^/agent/deliveries/delivery-[a-f0-9]{32}/opened$")
OBSERVATION_SOURCE_PATH = re.compile(r"^/observation/sources/(?:(?:obs-|work-)[a-f0-9]{32}(?:/(?:changes|image))?|tl-[0-9]{1,18})$")
TASK_UNDERSTANDING_PATH = re.compile(r"^/task-understanding/(?:seg-|hyp-)?[A-Za-z0-9_-]{1,128}/correct$")

# server attribute names of the tokens a route accepts
NONE = ()
UI = ("ui_token",)
HOOK = ("hook_token",)
UI_EVENTS = ("ui_token", "events_token")
INTEGRATION = ("integration_token",)

# owner: the agentd module whose route() answers the route, or api.handler with the route's action
SERVER = "api.handler"
AGENT_HTTP = "character_agent.routes.http"
OBSERVATION_HTTP = "character_agent.routes.observation_http"
BRIEFS_HTTP = "character_agent.routes.observation_briefs_http"
WORKLOG_HTTP = "character_agent.routes.worklog_http"
UNDERSTANDING_HTTP = "character_agent.routes.task_understanding_http"
CONTROL_PANEL = "control_panel"
MOTION = "motion.routes"
MOCAP = "mocap.routes"
CHARACTER_BINDINGS = "character.binding_routes"
CHARACTER_MOTION_GRAPH = "character.motion_graph_routes"
CHARACTER_MOD_SETTINGS = "character.mod_settings_routes"
CHARACTER_PROFILE = "character.profile_routes"
CHARACTER_LOOKS = "character.looks"
INTEGRATION_HTTP = "api.integration"
COMPONENTS = "api.components"


PLUGIN_PREFIXES = {}
for entry in PLUGINS:
    for prefix in entry["agentd"]["routes"]:
        PLUGIN_PREFIXES.setdefault(prefix, []).append(entry["id"])


@dataclass(frozen=True, slots=True)
class Route:
    method: str
    path: str | re.Pattern  # a literal path, or a pattern the whole path must match
    tokens: tuple
    ui_class: str  # protocol/ui-bridge/routes.json "class"
    surfaces: tuple  # web surfaces that may send it
    templates: tuple = ()  # ":param" forms of a pattern path, one per alternation
    owner: str | None = None
    action: str | None = None  # the Handler method that answers an api.handler route; it gets the pattern's groups
    summary: str = ""
    response: str | None = None
    request: str | None = None
    stream: str | None = None
    no_body: tuple = ()  # templates (or the literal path) agentd answers without reading a body
    plugin: str | None = field(init=False, default=None)
    shared_plugins: tuple = field(init=False, default=())

    def __post_init__(self):
        # A more specific prefix owns routes such as /observation/briefs.
        path = self.templates[0] if self.templates else self.path
        while path:
            if path in PLUGIN_PREFIXES:
                owners = PLUGIN_PREFIXES[path]
                if len(owners) == 1:
                    object.__setattr__(self, "plugin", owners[0])
                else:
                    object.__setattr__(self, "shared_plugins", tuple(owners))
                break
            path = path.rpartition("/")[0]


REGISTRY = (
    Route("GET", "/health", NONE, "read", ("main",),
          owner=SERVER, action="_health", summary="Liveness and startup stage", response="health.json"),
    Route("GET", "/context/browser/policy", HOOK, "hook_only", (),
          owner=SERVER, action="_browser_policy", summary="Browser host asks whether it may sample pages and text"),
    Route("GET", "/state", UI_EVENTS, "read", ("main",),
          owner=SERVER, action="_state", summary="Sessions, focus, character and switch state snapshot",
          response="state.json"),
    Route("GET", "/events", UI_EVENTS, "stream", (),
          owner=SERVER, action="_events", summary="C1 intent and behavior SSE for the character process"),
    Route("GET", "/speech", UI_EVENTS, "stream", (),
          owner=SERVER, action="_speech", summary="C2 speech NDJSON stream for the character process"),
    Route("GET", "/character/state", UI_EVENTS, "read", ("main",),
          owner=SERVER, action="_character_state", summary="Current character's own state",
          response="character-state.json"),
    Route("GET", "/character/state/history", UI, "read", ("main",),
          owner=SERVER, action="_state_history", summary="Recorded history of the character's state"),
    Route("GET", CHARACTER_BINDING_PATH, UI, "read", ("main",), templates=("/characters/:character_id/binding",),
          owner=CHARACTER_BINDINGS, summary="Effective voice, motion and persona binding for one character"),
    Route("GET", CHARACTER_VOICE_PATH, UI, "read", ("main",), templates=("/characters/:character_id/voice",),
          owner=SERVER, action="_character_voice_get",
          summary="One character's saved voice tuning and the TTS profiles and reference clips it can use"),
    Route("GET", "/voice/reference", UI, "read", ("main",),
          owner=SERVER, action="_voice_reference", summary="One TTS reference clip of a character's voice as s16le PCM"),
    Route("GET", "/voice/base", UI, "read", ("main", "stack"),
          owner=SERVER, action="_voice_base", summary="The shared TTS base model's download state, share and bytes on disk"),
    Route("GET", "/components", UI, "read", ("main",),
          owner=COMPONENTS, summary="Installed components, the signed component index and install jobs"),
    Route("GET", CHARACTER_MOTION_GRAPH_PATH, UI, "read", ("main",), templates=("/characters/:character_id/motion-graph",),
          owner=CHARACTER_MOTION_GRAPH, summary="The installed pack's motion graph of one character"),
    Route("GET", CHARACTER_MOTION_GROUPS_PATH, UI, "read", ("main",), templates=("/characters/:character_id/motion-groups",),
          owner=CHARACTER_MOTION_GRAPH, summary="Proposed pool members for the clips the current character's pack does not draw"),
    Route("GET", CHARACTER_MOD_SETTINGS_PATH, UI, "read", ("main",), templates=("/characters/:character_id/mod-settings",),
          owner=CHARACTER_MOD_SETTINGS, summary="Each appearance's mod settings in the installed pack of one character"),
    Route("GET", CHARACTER_PROFILE_PATH, UI, "read", ("main",), templates=("/characters/:character_id/profile",),
          owner=CHARACTER_PROFILE, summary="The official profile items and personnel records of one character's package"),
    Route("GET", "/approvals", UI, "read", ("main",),
          owner=SERVER, action="_approvals", summary="Pending approval requests"),
    Route("GET", "/feed", UI, "stream", (),
          owner=SERVER, action="_feed", summary="SSE of lines, announcements, commands and requests for Companion"),
    Route("GET", "/agent/snapshot", UI, "read", ("main",),
          owner=SERVER, action="_agent_snapshot", summary="All card state in one read",
          response="agent-snapshot.json"),
    Route("GET", "/attention/summary", UI, "read", ("main",),
          owner=SERVER, action="_attention_summary_get", summary="Attention time summary by app, title or domain"),
    Route("GET", "/attention/browser", UI, "read", ("main",),
          owner=SERVER, action="_attention_browser", summary="Today's browser site time and connection state"),
    Route("GET", "/sessions", UI, "read", ("main",),
          owner=SERVER, action="_sessions_list", summary="Harness and own sessions"),
    Route("GET", "/history", UI, "read", ("main",),
          owner=SERVER, action="_history_get", summary="Chat history page, newest first",
          response="history.json"),
    Route("GET", "/memory", UI, "read", ("main",),
          owner=SERVER, action="_memory_get", summary="Active memory facts and counts",
          response="memory.json"),
    Route("GET", "/memory/sessions", UI, "read", ("main",),
          owner=WORKLOG_HTTP, summary="Session summaries for one day", response="memory-sessions.json"),
    Route("GET", "/memory/tasks", UI, "read", ("main",),
          owner=WORKLOG_HTTP, summary="Task cards and visible status counts", response="memory-tasks.json"),
    Route("GET", MEMORY_TASK_PATH, UI, "read", ("main",),
          templates=("/memory/tasks/:task_id",), owner=WORKLOG_HTTP,
          summary="One task card and its session summaries", response="memory-task.json"),
    Route("PATCH", MEMORY_TASK_PATH, UI, "write", ("main",),
          templates=("/memory/tasks/:task_id",), owner=WORKLOG_HTTP, summary="Correct a task card at its revision"),
    Route("GET", "/memory/days", UI, "read", ("main",),
          owner=WORKLOG_HTTP, summary="Daily summaries for up to 31 days", response="memory-days.json"),
    Route("GET", "/memory/export", UI, "read", ("main",),
          owner=SERVER, action="_memory_get", summary="Export the active facts, of one owner with ?owner="),
    Route("GET", re.compile(r"^/memory/facts/([^/]{1,64})/versions$"), UI, "read", ("main",),
          templates=("/memory/facts/:fact_id/versions",), owner=SERVER, action="_fact_versions_get",
          summary="Every kept version of a memory fact", response="memory-versions.json"),
    Route("GET", re.compile(r"^/memory/facts/([^/]{1,64})/cascade$"), UI, "read", ("main",),
          templates=("/memory/facts/:fact_id/cascade",), owner=SERVER, action="_fact_cascade_get",
          summary="The other memory facts correcting or deleting this one also deletes"),
    Route("GET", "/diag/state", UI, "read", ("main", "onboarding"),
          owner=SERVER, action="_diag_state", summary="Diagnostics snapshot for the control panel",
          response="diag-state.json"),
    Route("GET", "/diag/stream", UI, "stream", (),
          owner=SERVER, action="_diag_stream", summary="Diagnostics snapshot SSE"),
    Route("GET", "/blacklist", UI, "read", ("main",),
          owner=SERVER, action="_blacklist_get", summary="Attention blacklist"),
    Route("GET", "/desktop/presence", UI, "host_only", (),
          owner=SERVER, action="_desktop_presence", summary="Small snapshot the desktop layer reads",
          response="desktop-presence.json"),
    Route("GET", "/user/now", UI, "host_only", (),
          owner=SERVER, action="_user_now", summary="Current user state and recent transitions",
          response="user-now.json"),
    Route("POST", "/desktop/sessions/seen", UI, "write", ("main", "stack"),
          owner=SERVER, action="_desktop_session_seen", summary="Acknowledge a finished session opened by the user"),
    Route("GET", "/model/settings", UI, "read", ("main", "onboarding"),
          owner=SERVER, action="_model_settings", summary="pi credentials and default connection without keys", response="model-settings.json"),
    Route("GET", "/motion/settings", UI, "read", ("main",),
          owner=MOTION, summary="Motion backend and token status without the token"),
    Route("GET", MOTION_FILE_PATH, UI_EVENTS, "host_only", (),
          templates=("/motions/:motion_id/meta", "/motions/:motion_id/keys"),
          owner=MOTION, summary="A generated motion's clip document or EFKEY001 keys"),
    Route("GET", MOTION_TRACKS_PATH, UI_EVENTS, "host_only", (), templates=("/motions/:motion_id/tracks",),
          owner=MOTION, summary="A host-requested motion's endfield-generated-tracks/v1 document"),
    Route("GET", "/mocap/settings", UI, "read", ("main",),
          owner=MOCAP, summary="Video mocap default engine, options and token status without the token"),
    Route("GET", "/mocap/health", UI, "read", ("main",),
          owner=MOCAP, summary="Reachability and backend capabilities of the video mocap service"),
    Route("GET", MOCAP_CLIP_PATH, UI_EVENTS, "host_only", (),
          templates=("/mocap/clips/:clip_id/meta", "/mocap/clips/:clip_id/keys", "/mocap/clips/:clip_id/face"),
          owner=MOCAP, summary="A captured mocap clip's metadata, EFKEY001 keys or anime facial track"),
    Route("GET", "/tasks", UI, "read", ("main",),
          owner=SERVER, action="_tasks_get", summary="Dispatched tasks, most recently updated first",
          response="tasks.json"),
    Route("GET", "/capabilities", UI, "read", ("main",),
          owner=SERVER, action="_capabilities", summary="Capability snapshot from existing state",
          response="capabilities.json"),
    Route("GET", "/day/segments", UI, "read", ("main",),
          owner=SERVER, action="_day_get", summary="Per-project work segments of one day",
          response="day-segments.json"),
    Route("GET", "/episodes", UI, "read", ("main",),
          owner=SERVER, action="_day_get", summary="Ten-minute activity summaries of one day",
          response="episodes.json"),
    Route("GET", "/commitments", UI, "read", ("main",),
          owner=SERVER, action="_commitments_get", summary="Reminders by due time",
          response="commitments.json"),
    Route("GET", "/schedules", UI, "read", ("main",),
          owner=SERVER, action="_schedules_get", summary="Local scheduled tasks", response="schedules.json"),
    Route("POST", "/schedules", UI, "write", ("main",),
          owner=SERVER, action="_schedules_post", summary="Create a user schedule", request="schedules-create.json"),
    Route("PUT", re.compile(r"^/schedules/([^/]{1,64})$"), UI, "write", ("main",),
          templates=("/schedules/:schedule_id",), owner=SERVER, action="_schedule_put", summary="Edit or enable a schedule",
          request="schedules-update.json"),
    Route("DELETE", re.compile(r"^/schedules/([^/]{1,64})$"), UI, "write", ("main",),
          templates=("/schedules/:schedule_id",), owner=SERVER, action="_schedule_delete", summary="Delete a schedule and its runs"),
    Route("POST", re.compile(r"^/schedules/([^/]{1,64})/run$"), UI, "write", ("main",),
          templates=("/schedules/:schedule_id/run",), owner=SERVER, action="_schedule_run", summary="Run a schedule now"),
    Route("GET", "/focus", UI, "read", ("main", "stack"),
          owner=SERVER, action="_focus_get", summary="The running focus session",
          response="focus.json"),
    Route("GET", "/proactive/settings", UI, "read", ("main", "onboarding"),
          owner=SERVER, action="_proactive_settings_get", summary="Companion mode and quiet hours"),
    Route("GET", "/proactive/stats", UI, "read", ("main",),
          owner=SERVER, action="_proactive_stats_get", summary="Proactive response counts by trigger"),
    Route("GET", "/brief/day", UI, "read", ("main",),
          owner=SERVER, action="_brief_day_get", summary="Local daily brief from recorded activity"),
    Route("GET", "/summary/runs", UI, "read", ("main",),
          owner=SERVER, action="_day_get", summary="Summary run receipts of one day",
          response="summary-runs.json"),
    Route("GET", "/trace/turns", UI, "read", ("main",),
          owner=SERVER, action="_trace_get", summary="T1 trace, one row per turn",
          response="trace-turns.json"),
    Route("GET", "/trace/decisions", UI, "read", ("main",),
          owner=SERVER, action="_trace_get", summary="T1 decision events"),
    Route("GET", "/trace/export", UI, "read", ("main",),
          owner=SERVER, action="_trace_get", summary="All T1 trace events"),
    Route("GET", "/trace/events", UI, "read", ("main",),
          owner=SERVER, action="_trace_get", summary="T1 events of every trace in a time range, a page at a time",
          response="trace-events.json"),
    Route("GET", LINES_PATH, UI, "read", ("main",), templates=("/sessions/:session_id/lines",),
          owner=SERVER, action="_lines_get", summary="Lines of one session after a cursor"),
    Route("GET", TRACE_PATH, UI, "read", ("main",), templates=("/trace/turns/:trace_id",),
          owner=SERVER, action="_trace_get", summary="All trace events of one turn"),
    Route("GET", EVIDENCE_PATH, UI, "read", ("main",), templates=("/episodes/:episode_id/evidence",),
          owner=SERVER, action="_episode_evidence", summary="Facts and run receipt behind one summary"),
    Route("GET", re.compile(r"^/diag/observations/([0-9a-f]{12})$"), UI, "read", ("main",), templates=("/diag/observations/:request_id",),
          owner=SERVER, action="_diag_observation", summary="One in-memory observation detail"),
    Route("GET", "/conversations", UI, "read", ("main",),
          owner=CONTROL_PANEL, summary="Conversations and whether one is busy",
          response="conversations.json"),
    Route("GET", CONVERSATION_TURNS_PATH, UI, "read", ("main",), templates=("/conversations/:conversation_id/turns",),
          owner=CONTROL_PANEL, summary="Turns of one conversation", response="conversations-turns.json"),
    Route("GET", "/character/runtime", UI, "read", ("main", "stack", "onboarding"),
          owner=AGENT_HTTP, summary="Personal agent runtime settings and status",
          response="character-runtime.json"),
    Route("GET", "/character/models", UI, "read", ("main", "onboarding"),
          owner=AGENT_HTTP, summary="Models and reasoning efforts one kernel lists for its saved login; refresh=1 skips the cache"),
    Route("GET", "/character/local-kernels", UI, "read", ("main", "onboarding"),
          owner=AGENT_HTTP, summary="Codex, Claude Code and DeepSeek Harness already signed in on this machine; probes them"),
    Route("GET", "/character/acp/agents", UI, "read", ("main",),
          owner=AGENT_HTTP, summary="Local and launchable ACP agents; refresh=1 probes the local ones"),
    Route("GET", "/agent/scopes", UI, "read", ("main", "stack"),
          owner=AGENT_HTTP, summary="Workspace scopes"),
    Route("GET", "/agent/web-search", UI, "read", ("main",),
          owner=AGENT_HTTP, summary="The web search backend, its SearXNG address and whether its key is saved",
          response="agent-web-search.json"),
    Route("GET", "/agent/runs", UI, "read", ("main",),
          owner=AGENT_HTTP, summary="Agent runs"),
    Route("GET", RUN_ITEMS_PATH, UI, "read", ("main",), templates=("/agent/runs/:run_id/items",),
          owner=AGENT_HTTP, summary="Items of one agent run"),
    Route("GET", "/memory/runs", UI, "read", ("main",),
          owner=AGENT_HTTP, summary="Memory pipeline runs"),
    Route("GET", MEMORY_RUN_PATH, UI, "read", ("main",), templates=("/memory/runs/:run_id",),
          owner=AGENT_HTTP, summary="One memory pipeline run"),
    Route("GET", "/agent/goals", UI, "read", ("main",),
          owner=AGENT_HTTP, summary="Background goals", response="agent-goals.json"),
    Route("GET", "/agent/jobs", UI, "read", ("main",),
          owner=AGENT_HTTP, summary="Background jobs", response="agent-jobs.json"),
    Route("GET", "/agent/tasks", UI, "read", ("main",),
          owner=AGENT_HTTP, summary="Canonical tasks page", response="agent-tasks.json"),
    Route("GET", CANONICAL_TASK_PATH, UI, "read", ("main",),
          templates=("/agent/tasks/:task_id", "/agent/tasks/:task_id/steps"),
          owner=AGENT_HTTP, summary="One canonical task or its steps"),
    Route("GET", CANONICAL_TASK_FILES_PATH, UI, "read", ("main",), templates=("/agent/tasks/:task_id/files",),
          owner=AGENT_HTTP, summary="Files of one canonical task"),
    Route("GET", "/agent/deliveries", UI, "read", ("main",),
          owner=AGENT_HTTP, summary="Deliveries page"),
    Route("POST", CANONICAL_TASK_DECISION_PATH, UI, "write", ("main", "stack"),
          templates=("/agent/tasks/:task_id/accept", "/agent/tasks/:task_id/reject"),
          owner=AGENT_HTTP, summary="Accept or reject a canonical task's delivery"),
    Route("POST", DELIVERY_RECEIPT_PATH, UI, "write", ("main",),
          templates=("/agent/deliveries/:delivery_id/presented", "/agent/deliveries/:delivery_id/viewed"),
          owner=AGENT_HTTP, summary="Presented or viewed receipt for a delivery"),
    Route("POST", DELIVERY_OPENED_PATH, UI, "write", ("main",),
          templates=("/agent/deliveries/:delivery_id/opened",),
          owner=AGENT_HTTP, summary="Mark one of a delivery's artifacts opened"),
    Route("GET", "/task-understanding", UI, "read", ("main",),
          owner=UNDERSTANDING_HTTP, summary="Provisional task understanding",
          response="task-understanding.json"),
    Route("GET", "/observation/state", UI, "read", ("main",),
          owner=OBSERVATION_HTTP, summary="Continuous observation context",
          response="observation-state.json"),
    Route("GET", "/observation/sources", UI, "read", ("main",),
          owner=OBSERVATION_HTTP, summary="Search observation sources",
          response="observation-sources.json"),
    Route("GET", OBSERVATION_SOURCE_PATH, UI, "read", ("main",),
          templates=("/observation/sources/:source_id", "/observation/sources/:source_id/changes", "/observation/sources/:source_id/image"),
          owner=OBSERVATION_HTTP, summary="One observation source, its changes or image"),
    Route("GET", "/observation/briefs", UI, "read", ("main",),
          owner=BRIEFS_HTTP, summary="Observation brief settings and reports",
          response="observation-briefs.json"),
    Route("GET", "/observation/briefs/settings", UI, "read", ("main",),
          owner=BRIEFS_HTTP, summary="Observation brief settings",
          response="observation-briefs-settings.json"),
    Route("GET", BRIEF_PATH, UI, "read", ("main",), templates=("/observation/briefs/:brief_id",),
          owner=BRIEFS_HTTP, summary="One observation brief"),
    Route("POST", "/observation/briefs", UI, "write", ("main",),
          owner=BRIEFS_HTTP, summary="Request an observation brief"),
    Route("POST", "/observation/briefs/settings", UI, "write", ("main",),
          owner=BRIEFS_HTTP, summary="Change observation brief settings"),
    Route("DELETE", BRIEF_PATH, UI, "write", ("main",), templates=("/observation/briefs/:brief_id",),
          owner=BRIEFS_HTTP, summary="Dismiss an observation brief"),
    Route("POST", TASK_UNDERSTANDING_PATH, UI, "write", ("main",),
          templates=("/task-understanding/:item_id/correct",),
          owner=UNDERSTANDING_HTTP, summary="Correct a provisional task understanding"),
    Route("GET", JOB_PATH, UI, "read", ("main",), templates=("/agent/jobs/:job_id",),
          owner=AGENT_HTTP, summary="One background job"),
    Route("GET", "/agent/interactions", UI, "read", ("main",),
          owner=AGENT_HTTP, summary="Open agent questions and approvals",
          response="agent-interactions.json"),
    Route("POST", "/hook/claude", HOOK, "hook_only", (),
          owner=SERVER, action="_hook_post", summary="Claude Code hook event"),
    Route("POST", "/context/browser", HOOK, "hook_only", (),
          owner=SERVER, action="_browser", summary="Browser host page, selection and metrics"),
    Route("POST", "/integration/notify", INTEGRATION, "integration_only", (),
          owner=INTEGRATION_HTTP, summary="An outside agent's notice: she passes it on in her own words, else a card"),
    Route("POST", "/integration/reminders", INTEGRATION, "integration_only", (),
          owner=INTEGRATION_HTTP, summary="Propose a reminder; an approval card keeps it once the user allows it"),
    Route("GET", INTEGRATION_REMINDER_PATH, INTEGRATION, "integration_only", (),
          templates=("/integration/reminders/:request_id",), owner=INTEGRATION_HTTP,
          summary="Whether a proposed reminder is pending, accepted, declined or expired"),
    Route("GET", "/integration/memory", INTEGRATION, "integration_only", (),
          owner=INTEGRATION_HTTP, summary="Active memory facts that share words with a query"),
    Route("POST", "/integration/memory", INTEGRATION, "integration_only", (),
          owner=INTEGRATION_HTTP, summary="Propose a memory candidate for the user to confirm or reject"),
    Route("GET", "/integration/timeline", INTEGRATION, "integration_only", (),
          owner=INTEGRATION_HTTP, summary="Focus time by app, window title and host per 10-minute segment"),
    Route("POST", "/integrations/hooks/disconnect", UI, "write", ("main",),
          owner=SERVER, action="_hooks_disconnect", summary="Disconnect the installed agent hooks"),
    Route("POST", "/context/privacy/sync", UI, "native_only", (),
          owner=SERVER, action="_privacy_sync", summary="Native privacy settings sync"),
    Route("POST", "/chat/prewarm", UI, "write", ("main",),
          owner=SERVER, action="_chat_prewarm", summary="Prewarm the character's chat session; only a Pi or Codex kernel starts one", response="chat-prewarm.json"),
    Route("POST", "/say", UI, "write", ("main",),
          owner=SERVER, action="_say_post", summary="User text or voice turn"),
    Route("POST", "/speech/cancel", UI, "host_only", (),
          owner=SERVER, action="_speech_cancel", summary="Cancel one speech"),
    Route("POST", "/speech/playback", UI, "host_only", (),
          owner=SERVER, action="_speech_playback", summary="Speech playback receipt"),
    Route("POST", "/voice/reset", UI, "write", ("main", "onboarding"),
          owner=SERVER, action="_voice_reset", summary="Reset the voice service", no_body=("/voice/reset",)),
    Route("POST", "/voice/base/retry", UI, "write", ("main", "stack"),
          owner=SERVER, action="_voice_base_retry", summary="Download an absent or failed TTS base model again",
          no_body=("/voice/base/retry",)),
    Route("POST", "/voice/base/import", UI, "write", ("main", "stack"),
          owner=SERVER, action="_voice_base_import",
          summary="Copy an absent or failed TTS base model's files from a folder, checked like a download"),
    Route("POST", "/components/refresh", UI, "write", ("main",),
          owner=COMPONENTS, summary="Fetch the component index again and check its signature",
          no_body=("/components/refresh",)),
    Route("POST", "/components/install", UI, "write", ("main",),
          owner=COMPONENTS, summary="Download, check and install one component of the index"),
    Route("POST", "/components/remove", UI, "write", ("main",),
          owner=COMPONENTS, summary="Remove one installed component"),
    Route("POST", "/voice/test", UI, "write", ("main", "onboarding"),
          owner=SERVER, action="_voice_test", summary="Synthesize one test clause on a TTS service and check its C2 stream"),
    Route("POST", "/voice/preview", UI, "write", ("main",),
          owner=SERVER, action="_voice_preview", summary="Synthesize a line in one character's voice under a tuning; its PCM"),
    Route("POST", "/voice/packs", UI, "write", ("main",),
          owner=SERVER, action="_voice_packs",
          summary="Upload a voice pack to the TTS service and bind a character to its voice; NDJSON progress and result"),
    Route("POST", "/voice/token", UI, "write", ("main", "onboarding"),
          owner=SERVER, action="_voice_token", summary="Save the TTS service token"),
    Route("POST", "/turn/cancel", UI, "write", ("main", "stack"),
          owner=SERVER, action="_turn_cancel", summary="Interrupt the whole turn"),
    Route("POST", "/character", UI, "host_only", (),
          owner=SERVER, action="_character", summary="Switch character"),
    Route("POST", "/user/coarse", UI, "host_only", (),
          owner=SERVER, action="_user_coarse", summary="Content-free host heartbeat", request="user-coarse-full.json"),
    Route("POST", "/context/attention", UI, "host_only", (),
          owner=SERVER, action="_attention_beat", summary="Attention heartbeat"),
    Route("POST", "/context/events", UI, "host_only", (),
          owner=SERVER, action="_attention_events", summary="Accessibility event batch"),
    Route("POST", "/context/panel", UI, "host_only", (),
          owner=SERVER, action="_context_panel", summary="A panel of the shell's opened or closed on a screen side of her"),
    Route("POST", "/context/timeline", UI, "host_only", (),
          owner=SERVER, action="_timeline_post", summary="Timeline record batch",
          request="context-timeline.json"),
    Route("GET", "/context/timeline/summaries", UI, "read", ("main",),
          owner=SERVER, action="_timeline_summaries_get", summary="List or search 10-minute timeline summaries"),
    Route("POST", "/sessions", UI, "write", ("main",),
          owner=SERVER, action="_session_post", summary="Start a harness session"),
    Route("POST", "/context/text", UI, "host_only", (),
          owner=SERVER, action="_context_capture", summary="Window text"),
    Route("POST", "/context/image", UI, "host_only", (),
          owner=SERVER, action="_context_capture", summary="Window image for an image request"),
    Route("POST", "/look", UI, "host_only", (),
          owner=SERVER, action="_context_capture", summary="Look at the focused window now"),
    Route("POST", "/trace/events", UI, "host_only", (),
          owner=SERVER, action="_trace_events", summary="T1 events from Companion and the character process"),
    Route("POST", "/memory/facts", UI, "write", ("main",),
          owner=SERVER, action="_fact_post", summary="Add a memory fact"),
    Route("POST", "/feedback", UI, "write", ("main", "stack"),
          owner=SERVER, action="_feedback", summary="Feedback on a line or thought: useful, less, dismissed or do-not-disturb"),
    Route("POST", "/blacklist", UI, "write", ("main",),
          owner=SERVER, action="_blacklist_add", summary="Add a blacklist entry"),
    Route("POST", "/blacklist/defaults", UI, "write", ("main",),
          owner=SERVER, action="_blacklist_defaults_post", summary="Restore default blacklist entries"),
    Route("POST", "/blacklist/mode", UI, "write", ("main",),
          owner=SERVER, action="_blacklist_mode", summary="Switch the read mode"),
    Route("POST", "/reset", UI, "confirm_native", ("main",),
          owner=SERVER, action="_reset", summary="Reset all local data after native confirmation"),
    Route("POST", "/behavior/receipts", UI, "host_only", (),
          owner=SERVER, action="_behavior_receipt", summary="Behavior execution receipt"),
    Route("POST", "/behavior/motion_state", UI, "host_only", (),
          owner=SERVER, action="_motion_state", summary="A clip boundary of the renderer's playback"),
    Route("POST", "/behavior/body_state", UI, "host_only", (),
          owner=SERVER, action="_body_state", summary="Who holds the avatar's body and where she can go"),
    Route("POST", "/behavior/body_action", UI, "host_only", (),
          owner=SERVER, action="_body_action", summary="An action the renderer started, ended or refused on its own"),
    Route("POST", "/behavior/window_scene", UI, "host_only", (),
          owner=SERVER, action="_behavior_window_scene", summary="The windows around the avatar, answered with her window play"),
    Route("POST", "/behavior/user_play", UI, "host_only", (),
          owner=SERVER, action="_behavior_user_play", summary="The user's own play: her body behaviors give way until it is over"),
    Route("POST", "/avatar/looks/receipts", UI, "host_only", (),
          owner=CHARACTER_LOOKS, summary="Companion's receipt of a /feed looks event: what she wears after her own change"),
    Route("POST", "/motions/generate", UI, "host_only", (),
          owner=MOTION, summary="Generate a motion for geometry the host computed; answered by event: motion"),
    Route("POST", "/motions/try", UI, "write", ("main",),
          owner=MOTION, summary="Generate a motion from the user's words for the character page to try; its id, kept with the last motions"),
    Route("POST", "/motion/test", UI, "write", ("main",),
          owner=MOTION, summary="Check the motion service's health and skeleton and time one short clip retargeted for the current character"),
    Route("POST", "/focus", UI, "write", ("main", "stack"),
          owner=SERVER, action="_focus_post", summary="Start a focus session"),
    Route("POST", "/interaction/tap", UI, "host_only", (),
          owner=SERVER, action="_tap", summary="User tapped the character"),
    Route("POST", "/interaction/gift", UI, "host_only", (),
          owner=SERVER, action="_gift", summary="User gave the character a gift"),
    Route("POST", "/interaction/record", UI, "host_only", (),
          owner=SERVER, action="_record", summary="A touch of the character or her greeting, for the daily brief"),
    Route("POST", "/character/greeting", UI, "host_only", (),
          owner=SERVER, action="_greeting", summary="Her opening line once the first-run guide is done"),
    Route("POST", "/model/settings", UI, "write", ("main", "onboarding"),
          owner=SERVER, action="_model_post", summary="Change pi credentials and default connection"),
    Route("POST", "/model/catalog", UI, "write", ("main", "onboarding"),
          owner=SERVER, action="_model_post", summary="List the saved pi provider's models"),
    Route("POST", "/model/test", UI, "write", ("main", "onboarding"),
          owner=SERVER, action="_model_post", summary="Ping the current kernel with one review task"),
    Route("POST", "/model/chatgpt/start", UI, "write", ("main", "onboarding"),
          owner=SERVER, action="_model_post", summary="Start ChatGPT sign-in"),
    Route("POST", "/model/chatgpt/cancel", UI, "write", ("main", "onboarding"),
          owner=SERVER, action="_model_post", summary="Cancel ChatGPT sign-in"),
    Route("POST", "/model/chatgpt/select", UI, "write", ("main", "onboarding"),
          owner=SERVER, action="_model_post", summary="Select a ChatGPT profile"),
    Route("POST", "/model/chatgpt/logout", UI, "write", ("main", "onboarding"),
          owner=SERVER, action="_model_post", summary="Sign out a ChatGPT profile"),
    Route("POST", "/character/prepare", UI, "host_only", (),
          owner=SERVER, action="_switch_post", summary="Character switch step 1"),
    Route("POST", "/character/commit", UI, "host_only", (),
          owner=SERVER, action="_switch_post", summary="Character switch commit"),
    Route("POST", "/character/abort", UI, "host_only", (),
          owner=SERVER, action="_switch_post", summary="Character switch rollback"),
    Route("POST", DECISION_PATH, UI, "write", ("main", "stack"), templates=("/approvals/:request_id/decision",),
          owner=SERVER, action="_decision", summary="Decide an approval request"),
    Route("POST", SESSION_PATH, UI, "write", ("main",), templates=("/sessions/:session_id/messages", "/sessions/:session_id/interrupt"),
          owner=SERVER, action="_session_post", summary="Follow up or interrupt a session",
          no_body=("/sessions/:session_id/interrupt",)),
    Route("POST", CONFIRM_PATH, UI, "write", ("main",), templates=("/memory/facts/:fact_id/confirm",),
          owner=SERVER, action="_fact_post", summary="Confirm a memory fact"),
    Route("POST", re.compile(r"^/memory/facts/([^/]{1,64})/reject$"), UI, "write", ("main",), templates=("/memory/facts/:fact_id/reject",),
          owner=SERVER, action="_fact_post", summary="Reject a candidate memory fact"),
    Route("POST", TASK_PATH, UI, "write", ("main", "stack"), templates=("/tasks/:task_id/accept", "/tasks/:task_id/reject"),
          owner=SERVER, action="_task_post", summary="Accept or reject a task under review",
          no_body=("/tasks/:task_id/accept", "/tasks/:task_id/reject")),
    Route("POST", COMMITMENT_PATH, UI, "write", ("main", "stack"),
          templates=("/commitments/:commitment_id/cancel", "/commitments/:commitment_id/snooze", "/commitments/:commitment_id/complete"),
          owner=SERVER, action="_commitment_action", summary="Cancel, snooze or complete a reminder",
          no_body=("/commitments/:commitment_id/cancel", "/commitments/:commitment_id/complete")),
    Route("POST", re.compile(r"^/commitments/([^/]{1,64})/seen$"), UI, "write", ("main", "stack"),
          templates=("/commitments/:commitment_id/seen",),
          owner=SERVER, action="_commitment_seen", summary="Receipt that a reminder's card was on screen"),
    Route("POST", "/conversations", UI, "write", ("main",),
          owner=CONTROL_PANEL, summary="Create a conversation"),
    Route("POST", CONVERSATION_ACTION_PATH, UI, "write", ("main",),
          templates=("/conversations/:conversation_id/activate", "/conversations/:conversation_id/messages", "/conversations/:conversation_id/cancel"),
          owner=CONTROL_PANEL, summary="Activate, message or cancel a conversation"),
    Route("POST", "/agent/scopes", UI, "write", ("main", "stack"),
          owner=AGENT_HTTP, summary="Create a workspace scope"),
    Route("POST", SCOPE_REVOKE_PATH, UI, "write", ("main", "stack"), templates=("/agent/scopes/:scope_id/revoke",),
          owner=AGENT_HTTP, summary="Revoke a workspace scope"),
    Route("POST", "/agent/artifacts/revert", UI, "write", ("main",),
          owner=AGENT_HTTP, summary="Write an artifact's previous version back as its next version"),
    Route("POST", CHARACTER_TASK_PATH, UI, "write", ("main",),
          templates=("/tasks/:task_id/continue", "/tasks/:task_id/cancel"),
          owner=AGENT_HTTP, summary="Continue or cancel a character task"),
    Route("POST", RUN_CANCEL_PATH, UI, "write", ("main", "stack"),
          templates=("/agent/runs/:run_id/cancel",),
          owner=AGENT_HTTP, summary="Cancel an agent run"),
    Route("POST", "/character/acp/install", UI, "write", ("main",),
          owner=AGENT_HTTP, summary="Install a registry ACP agent's npm or uv package globally"),
    Route("POST", "/character/login/start", UI, "write", ("main",),
          owner=AGENT_HTTP, summary="Start the in-app sign-in of the saved kernel"),
    Route("POST", "/character/login/cancel", UI, "write", ("main",),
          owner=AGENT_HTTP, summary="Cancel the in-app kernel sign-in"),
    Route("POST", "/character/login/logout", UI, "write", ("main",),
          owner=AGENT_HTTP, summary="Sign the saved kernel out of its in-app login"),
    Route("POST", INTERACTION_PATH, UI, "write", ("main", "stack"),
          templates=("/agent/interactions/:interaction_id/answer", "/agent/interactions/:interaction_id/dismiss", "/agent/interactions/:interaction_id/continue"),
          owner=AGENT_HTTP, summary="Answer, dismiss or continue an agent question or approval",
          request="approval-answer.schema.json"),
    Route("POST", "/agent/goals", UI, "write", ("main",),
          owner=AGENT_HTTP, summary="Create a background goal"),
    Route("POST", GOAL_PATH, UI, "write", ("main",), templates=("/agent/goals/:goal_id",),
          owner=AGENT_HTTP, summary="Update a background goal"),
    Route("POST", "/agent/jobs", UI, "write", ("main", "stack"),
          owner=AGENT_HTTP, summary="Submit a background job"),
    Route("POST", JOB_ACTION_PATH, UI, "write", ("main", "stack"),
          templates=("/agent/jobs/:job_id/cancel", "/agent/jobs/:job_id/resume"),
          owner=AGENT_HTTP, summary="Cancel or resume a background job"),
    Route("POST", "/mocap/capture", UI, "write", ("main",),
          owner=MOCAP, summary="Analyze a local video via the mocap service and retarget onto the active character"),
    Route("POST", "/mocap/live/frame", UI, "write", ("main",),
          owner=MOCAP, summary="Analyze one live video frame and return a causal Unity-space body and facial pose"),
    Route("POST", "/mocap/live/stop", UI, "write", ("main",),
          owner=MOCAP, summary="Reset live mocap streaming state and return inactive pose"),
    Route("PUT", "/observation/paused", UI, "write", ("main",),
          owner=SERVER, action="_observation_mode_put", summary="Pause observation for some minutes"),
    Route("PUT", "/observation/meeting", UI, "write", ("main", "stack"),
          owner=SERVER, action="_observation_mode_put", summary="Manual meeting mode"),
    Route("PUT", "/observation/quiet", UI, "write", ("main", "stack"),
          owner=SERVER, action="_observation_mode_put", summary="Quiet mode until a time"),
    Route("PUT", "/proactive/settings", UI, "write", ("main", "onboarding"),
          owner=SERVER, action="_proactive_settings_put", summary="Set companion mode and quiet hours without restarting"),
    Route("PUT", "/motion/settings", UI, "write", ("main",),
          owner=MOTION, summary="Set the motion backend and token"),
    Route("PUT", "/mocap/settings", UI, "write", ("main",),
          owner=MOCAP, summary="Set the video mocap default options and token"),
    Route("PUT", "/context/activity", UI, "write", ("main",),
          owner=SERVER, action="_activity_put", summary="Correct the current activity"),
    Route("PUT", "/behavior/capabilities", UI, "host_only", (),
          owner=SERVER, action="_capabilities_put", summary="Character process behavior capabilities"),
    Route("PUT", "/behavior/motion_prefs", UI, "host_only", (),
          owner=SERVER, action="_motion_prefs_put", summary="The current character's action switches, motion overrides and framing",
          request="behavior-motion-prefs.json"),
    Route("PUT", "/behavior/switches", UI, "native_only", (),
          owner=SERVER, action="_switches_put", summary="Behavior switches"),
    Route("PUT", "/settings/live", UI, "native_only", (),
          owner=SERVER, action="_live_settings_put", summary="Apply the saved launch settings without restarting"),
    Route("PUT", "/avatar/visibility", UI, "host_only", (),
          owner=SERVER, action="_avatar_put", summary="Whether the character is shown"),
    Route("PUT", "/character/state/switch", UI, "native_only", (),
          owner=SERVER, action="_state_switch_put", summary="Whether state affects behavior"),
    Route("PUT", "/memory/paused", UI, "write", ("main",),
          owner=SERVER, action="_memory_paused_put", summary="Pause memory"),
    Route("PUT", FACT_MARK_PATH, UI, "write", ("main",),
          templates=("/memory/facts/:fact_id/locked", "/memory/facts/:fact_id/quiet"), owner=SERVER,
          action="_fact_mark_put", summary="Lock a memory fact, or mark it 不再提及"),
    Route("PUT", CONVERSATION_PATH, UI, "write", ("main",), templates=("/conversations/:conversation_id",),
          owner=CONTROL_PANEL, summary="Update or archive a conversation"),
    Route("PUT", OWN_SESSION_PATH, UI, "write", ("main",), templates=("/sessions/:session_id",),
          owner=CONTROL_PANEL, summary="Update an own session"),
    Route("PUT", "/character/runtime", UI, "write", ("main", "onboarding"),
          owner=AGENT_HTTP, summary="Change personal agent runtime settings"),
    Route("PUT", "/agent/web-search", UI, "write", ("main",),
          owner=AGENT_HTTP, summary="Change the web search backend, its SearXNG address or its key"),
    Route("PUT", CHARACTER_VOICE_PATH, UI, "write", ("main",), templates=("/characters/:character_id/voice",),
          owner=SERVER, action="_character_voice_put", summary="Save one character's voice tuning for its speech"),
    Route("PATCH", FACT_PATH, UI, "write", ("main",), templates=("/memory/facts/:fact_id",),
          owner=SERVER, action="_fact_patch", summary="Correct a memory fact"),
    Route("DELETE", "/attention", UI, "write", ("main",),
          owner=SERVER, action="_attention_delete", summary="Clear attention and browser context"),
    Route("DELETE", "/focus", UI, "write", ("main", "stack"),
          owner=SERVER, action="_focus_delete", summary="End the focus session early"),
    Route("DELETE", "/memory", UI, "write", ("main",),
          owner=SERVER, action="_memory_remove", summary="Delete facts, history or both"),
    Route("DELETE", "/observation", UI, "write", ("main",),
          owner=SERVER, action="_observation_delete", summary="Delete recent observation"),
    Route("DELETE", "/blacklist", UI, "write", ("main",),
          owner=SERVER, action="_blacklist_remove", summary="Remove a blacklist entry"),
    Route("DELETE", CHARACTER_STATE_PATH, UI, "write", ("main",), templates=("/characters/:character_id/state",),
          owner=SERVER, action="_character_state_forget", summary="Delete one character's state, the current one's included"),
    Route("DELETE", "/character/state", UI, "write", ("main",),
          owner=SERVER, action="_character_state_delete", summary="Reset the current character's state"),
    Route("DELETE", FACT_PATH, UI, "write", ("main",), templates=("/memory/facts/:fact_id",),
          owner=SERVER, action="_memory_remove", summary="Delete a memory fact"),
    Route("DELETE", CONTEXT_ITEM_PATH, UI, "write", ("main",), templates=("/context/items/:type",),
          owner=SERVER, action="_context_item_delete", summary="Clear one context item"),
    Route("DELETE", EPISODE_PATH, UI, "write", ("main",), templates=("/episodes/:episode_id",),
          owner=SERVER, action="_episode_remove", summary="Delete a summary"),
    Route("DELETE", CONVERSATION_PATH, UI, "write", ("main",), templates=("/conversations/:conversation_id",),
          owner=CONTROL_PANEL, summary="Delete a conversation"),
    Route("DELETE", OWN_SESSION_PATH, UI, "write", ("main",), templates=("/sessions/:session_id",),
          owner=CONTROL_PANEL, summary="Delete an own session"),
)


def reads_no_body(route, path):
    """True when path, which route matched, is one of the route's no_body templates."""
    return any(re.fullmatch(re.sub(r":[A-Za-z_]\w*", "[^/]+", t), path) for t in route.no_body)


def owns(owner, path):
    """True when a route of owner, of any method, takes path."""
    return any(r.path == path if isinstance(r.path, str) else r.path.fullmatch(path)
               for r in REGISTRY if r.owner == owner)
