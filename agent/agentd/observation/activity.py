"""The one judgment of what the user is doing now; assemble() reads only the plain inputs dict of snapshot().
Titles, page and window text are low-trust: rules only match them, and facts never claim the user's tastes."""
import hashlib
import json
import re

from observation.attention import WEB_PULSE
from character.behavior import _windows_id, category
from observation.blacklist import HIDDEN, host_matches
from observation.user_now import ABSENT
from infra.paths import COMPANION_BUNDLE, COMPANION_WINDOWS_APP_ID

# -> user_state's mode
MODE = {"away": "away", "meeting": "meeting", "watching_video": "relaxing", "gaming": "relaxing",
        "editing_code": "coding", "build_failed": "coding", "terminal": "coding", "reading": "reading",
        "comparing_sources": "reading", "writing": "writing", "chatting": "writing", "typing": "writing",
        **dict.fromkeys(("using_assistant", "browsing", "designing", "spreadsheet", "managing_files",
                         "waiting_approval", "with_character", "unreadable", "switching", "unknown"), "other")}
# -> user_now's doing, else "idle"; meeting and gaming come from user_now, so doing never feeds itself
DOING = {"watching_video": "watching", "typing": "typing", "reading": "reading", "comparing_sources": "reading",
         "browsing": "browsing"}
# by the kind of evidence that decided the activity
CONFIDENCE = {
    "policy": 0.95,  # secure input or blacklist: the collector itself withholds the window
    "own": 0.95,  # the shell says the front window is her own
    "presence": 0.9,  # user_now's away, locked or asleep
    "user": 0.9,  # user_now's meeting, and its typing
    "state": 0.9,  # a session's own awaiting_approval state
    "event": 0.85,  # a failed command of a session the focus window is tied to
    "player": 0.8,  # the focus app is a video player
    "assertion": 0.8,  # the front app holds a video playback power assertion
    "path": 0.8,  # the focus window names a session's project
    "game": 0.8,  # the focus app declares itself a game (LSApplicationCategoryType)
    "exclusive": 0.8,  # a full-screen exclusive Direct3D program runs (Windows' notification state)
    "page": 0.75,  # browser heartbeats: an audible video host, back-and-forth page switches
    "gpu": 0.7,  # a fullscreen front window keeps the GPU busy
    "sound": 0.6,  # without a video signal: a media app or fullscreen browser plays sound and no key is pressed
    "keyword": 0.6,  # a failure keyword in readable window text
    "interpreted": 0.6,  # the continuous interpreter's task for this window, grounded in quotes of its content
    "category": 0.5,  # only the focus app's category, at once (reading in a browser after READ_DWELL)
    "switches": 0.5,  # front app switches the Companion counted
    "none": 0.0,
}

# a meeting app is not here: its call is user_now's meeting, by the microphone or camera
CATEGORY_ACTIVITY = {"coding": "editing_code", "terminal": "terminal", "assistant": "using_assistant",
                     "writing": "writing", "chat": "chatting", "browsing": "browsing",
                     "reading": "reading", "canvas": "designing", "spreadsheet": "spreadsheet", "files": "managing_files",
                     "system": "managing_files"}
READ_DWELL = 20.0  # seconds on one browser window without a key before it counts as reading
SOUND_KEYS_IDLE = 10.0  # seconds without a key before sound alone counts as watching
ACTIVE_STATES = {"thinking", "running_tool", "awaiting_approval"}
FAILURE_FOCUS = {"coding", "terminal"}
# -> the tool category it must carry (None: any)
FAILURE_EVENTS = {"tool_failure": "command", "stop_failure": None, "error": None}
EVENT_FRESH = 600.0  # seconds a failed command still explains what the user looks at
OBSERVATION_FRESH = 300.0  # seconds; matches server.VIEW_FRESH
FAILURE_KEYWORDS = ("error:", "error[", "BUILD FAILED", "FAILED", "Traceback (most recent call last)", "npm ERR!",
                    "fatal:", "编译失败", "构建失败", "ビルドに失敗", "コンパイルエラー")
VIDEO_HOSTS = ("youtube.com", "bilibili.com", "vimeo.com", "twitch.tv", "netflix.com", "iqiyi.com", "youku.com")
COMPARE_WINDOW = 300.0  # seconds of page history that may show a comparison
COMPARE_SWITCHES = 2  # A -> B -> A at least
# at least SWITCHES front switches over SWITCH_APPS apps in SWITCH_WINDOW s, with under SWITCH_KEYS keys
SWITCHES = 6
SWITCH_APPS = 3
SWITCH_KEYS = 20
SWITCH_WINDOW = 60.0
# $TERM_PROGRAM -> bundle id, when the origin carries none
TERM_PROGRAMS = {"Apple_Terminal": "com.apple.Terminal", "iTerm.app": "com.googlecode.iterm2",
                 "WezTerm": "com.github.wez.wezterm", "ghostty": "com.mitchellh.ghostty",
                 "WarpTerminal": "dev.warp.Warp-Stable", "vscode": "com.microsoft.VSCode"}
# A Windows origin's term_program (the hook forwarder's host exe) -> the focus app ids (_windows_id) of that app.
WINDOWS_HOSTS = {"code.exe": {"code.exe"}, "code - insiders.exe": {"code - insiders.exe"}, "cursor.exe": {"cursor.exe"},
                 "windowsterminal.exe": {"windowsterminal.exe", "microsoft.windowsterminal",
                                         "microsoft.windowsterminalpreview"}}
# session source -> hosts of the service it runs on
SERVICE_HOSTS = {"claude": ("claude.ai", "console.anthropic.com"), "codex": ("chatgpt.com", "platform.openai.com")}
APPROVAL_SURFACES = {COMPANION_BUNDLE, COMPANION_WINDOWS_APP_ID}  # where agentd's approval cards are shown
# cwd basenames too common to name a project in a window title.
GENERIC_DIRS = {"src", "app", "code", "work", "projects", "repos", "tmp", "home", "Desktop", "Documents",
                "Downloads"}
TITLE_TOKENS = re.compile(r"[\s/\\|·:\[\]()「」—–]+")
INTERPRETED_FRESH = 180.0  # seconds after its newest evidence an interpreter task still describes its window
# task state -> activity, where no rule names one
INTERPRETED_ACTIVITY = {"reading": "reading", "comparing": "reading", "investigating": "reading"}

# activities during which the character does not speak up unprompted
NO_INTERRUPT = {"typing", "away", "unreadable", "unknown", "meeting", "gaming", "switching"}
# user_now's stage offstage or quiet holds it too
INTERRUPT_HOLDS = ("fullscreen", "approval_elsewhere", "typing")


def snapshot(attention, registry, capture, own, user=None, fullscreen=False):
    """fullscreen: the flag the gate keeps."""
    now = attention.clock()
    focus, dwell_s = None, None
    run = attention.dwell()
    if run is not None:
        start, dwell_s, data = run
        raw = json.dumps({"start": start, "data": data}, sort_keys=True, ensure_ascii=False)
        focus = {**data, "id": f"focus:{hashlib.sha256(raw.encode()).hexdigest()[:12]}", "since": start,
                 "secure_input": attention.secure_input(), "fullscreen": fullscreen}
        declared = attention.app_category(data)
        if declared is not None:
            focus["category"] = declared
    presence = None
    status = attention.presence()
    if status is not None:
        sensed = attention.inputs()
        counts = [e["input"] for e in sensed if "input" in e]
        apps = None
        if counts and counts[-1].get("switches_60s", 0) >= SWITCHES:  # the window history only when it can decide
            apps = len({e["data"].get("bundle_id") or e["data"].get("app")
                        for e in attention.events("window", now - SWITCH_WINDOW)})
        presence = {"status": status[0], "seconds": status[1], "idle_s": attention.idle_s(), "inputs": sensed,
                    "apps_60s": apps}
    browser = attention.events("browser", now - COMPARE_WINDOW)
    shown = [e for e in browser if e["data"]["window_focused"] and e["data"]["visible"]
             and not attention.blacklist.hides(e["data"])]  # a page may be blacklisted since it was stored
    spans = [{"url_host": e["data"].get("url_host"), "title": e["data"].get("title"),
              "audible": bool(e["data"].get("audible")), "start": e["start"], "duration": e["duration"]} for e in shown]
    page = None
    if shown and shown[-1] is browser[-1] and now - (spans[-1]["start"] + spans[-1]["duration"]) <= WEB_PULSE:
        current = attention.current_page()
        page = {**spans[-1], "text": current["text"] if current else None}
    state = registry.snapshot(now)
    events = [{"session": o["display_session"], "kind": o["kind"], "tool": o.get("tool_name"),
               "tool_category": o.get("tool_category"), "ts": o["ts"]} for o in state["outcomes"]]
    return {"now": now, "focus": focus, "dwell_s": dwell_s, "presence": presence, "user": user, "page": page,
            "recent_pages": spans, "selection": attention.latest_selection(),
            "window_text": capture.window_text() if capture is not None else None,
            "observations": capture.observations_snapshot() if capture is not None else [],
            "own_sessions": [s.to_dict() for s in list(own.sessions.values())] if own is not None else [],
            "sessions": state["sessions"], "events": events}


def interpreted(understanding, get, now):
    """The tasks observed at most INTERPRETED_FRESH seconds ago, with the ids of the windows their evidence came from.
    get(observation_id) -> its row, None for revoked or expired evidence."""
    tasks = []
    for task in understanding.get("tasks") or []:
        at = task.get("last_observed_at")
        if at is None or now - at > INTERPRETED_FRESH:
            continue
        rows = [row for e in task.get("evidence") or [] if (row := get(e.get("observation_id"))) is not None
                and row["metadata"].get("kind") not in ("live_hook", "agent", "prompt")]
        tasks.append({"title": task["title"], "summary": task["current_step"], "state": task["state"],
                      "observed_at": at, "windows": [row["metadata"].get("window_id") for row in rows]})
    return tasks


def _host_in(host, hosts):
    return bool(host) and host_matches(host, hosts)


def _runs_in(origin, bundle):
    hosts = WINDOWS_HOSTS.get(origin.get("term_program"))
    if hosts and not origin.get("bundle_id"):
        return _windows_id(bundle or "") in hosts
    return bool(bundle) and (origin.get("bundle_id") or TERM_PROGRAMS.get(origin.get("term_program"))) == bundle


def _project(cwd):
    base = re.split(r"[\\/]", (cwd or "").rstrip("/\\"))[-1]  # a Windows cwd comes with backslashes
    return None if not base or base in GENERIC_DIRS else base


def _label(host, title):
    return f"{host}「{title}」" if title else host


class _Scene:

    def __init__(self, inputs):
        self.now = inputs["now"]
        self.focus = inputs["focus"]
        self.withheld = self.focus is not None and self.focus.get("app") == HIDDEN["app"]  # no content, no app
        self.own = self.withheld and self.focus.get("own") is True  # her own window, which the shell withholds
        self.hidden = self.withheld and not self.own  # the blacklist withholds it
        self.secure = self.focus is not None and bool(self.focus.get("secure_input"))
        self.kind = None if self.focus is None or self.withheld else category(self.focus)
        self.dwell = inputs["dwell_s"] or 0.0  # None without a focus
        self.presence = inputs["presence"]
        self.user = inputs["user"]  # user_now's, or None
        self.sensed = (self.presence or {}).get("inputs") or []  # ring entries, oldest first
        self.beat = self.sensed[-1] if self.sensed else {}
        self.page = inputs["page"]
        self.pages = inputs["recent_pages"]
        self.events = inputs["events"]
        self.sessions = [{"id": s["display_session"], "source": s["source"], "cwd": s.get("cwd"),
                          "state": s.get("effective_state") or s.get("state"), "tool": s.get("tool_name"),
                          "origin": s.get("origin") or {}} for s in inputs["sessions"]]
        self.sessions += [{"id": s["session_id"], "source": s.get("target"), "cwd": s.get("cwd"),
                           "state": s.get("state"), "tool": None, "origin": {}} for s in inputs["own_sessions"]]
        window_id = None if self.focus is None else self.focus.get("window_id")
        mine = [o for o in inputs["observations"] if window_id is not None and o.get("window_id") == window_id
                and self.now - (o.get("observed_at") or o.get("requested_at") or 0.0) <= OBSERVATION_FRESH]
        self.observation = max(mine, key=lambda o: o.get("requested_at") or 0.0, default=None)
        self.readable = []  # the texts the rules may match; none while the window is withheld
        if self.focus is not None and not self.secure and not self.withheld:
            readable = [inputs["window_text"], self.observation if self.observation
                        and self.observation["status"] == "ready" else None]
            if self.kind == "browsing":
                readable += [r for r in (self.page, inputs["selection"]) if r and r.get("url_host") != HIDDEN["app"]]
            self.readable = [r["text"] for r in readable if r and r.get("text")]
        # the freshest task whose evidence came from the focus window
        mine = [t for t in inputs.get("interpreted") or [] if window_id is not None and not self.withheld
                and not self.secure and window_id in t["windows"]]
        self.task = max(mine, key=lambda t: t["observed_at"], default=None)
        self.facts, self.related, self.identity = [], set(), set()
        self.flags = dict.fromkeys(INTERRUPT_HOLDS, False)

    def fact(self, text):
        if text not in self.facts:
            self.facts.append(text)

    def relate(self, session, text):
        self.related.add(session["id"])
        self.fact(text)


def _base_facts(scene):
    focus, presence, user, seen = scene.focus, scene.presence, scene.user, scene.observation
    if scene.hidden:
        scene.fact("The foreground window is blacklisted; what it shows cannot be seen")
    elif scene.own:
        scene.fact("The foreground window is the character's own (her chat or settings)")
    elif scene.secure:
        scene.fact(f"The foreground window {focus.get('app')} is in secure input (a password field, for example)")
    elif focus is not None:
        title = f" \"{focus['title']}\"" if focus.get("title") else ""
        scene.fact(f"The foreground window is {focus.get('app')}{title}, in front for {round(scene.dwell)} s")
    if presence is not None:
        if presence["status"] == "afk":
            scene.fact(f"Keyboard and mouse idle for {round(presence['seconds'] / 60)} min")
        else:
            idle = "" if presence.get("idle_s") is None else \
                f", {round(presence['idle_s'], 1)} s since the last keyboard or mouse input"
            scene.fact(f"The user is at the computer{idle}")
    if user is not None and user["presence"] in ABSENT:
        scene.fact("The user has left the computer")
    if focus is not None and not scene.withheld:
        scene.flags["fullscreen"] = bool(focus.get("fullscreen"))
    if user is not None and user["typing"]:
        scene.flags["typing"] = True
        scene.fact("Keyboard input keeps going")
    if user is not None and user["doing"] == "sharing":  # user_now's offstage stage holds her then
        scene.fact("Presentation mode is on" if scene.beat.get("screen_mode") == "presentation"
                   else "The screen is being shared or recorded")
    if seen and seen["status"] in ("declined", "unavailable", "failed"):
        scene.fact(f"The request to see this window ended {seen['status']} ({seen.get('reason') or 'no reason'})")


def _relate(scene):
    focus = scene.focus
    if focus is None or scene.withheld:
        return
    title = focus.get("title") or ""
    tokens = {t.casefold() for t in TITLE_TOKENS.split(title) if t}
    # 1. Window or page identity.
    terminals = [s for s in scene.sessions if _runs_in(s["origin"], focus.get("bundle_id"))]
    if len(terminals) > 1:  # several sessions in this terminal app: only the one the title names
        terminals = [s for s in terminals if (_project(s["cwd"]) or "").casefold() in tokens]
    for s in terminals:
        scene.identity.add(s["id"])
        scene.relate(s, f"The foreground window is the terminal session {s['id']} runs in")
    page = scene.page
    if scene.kind == "browsing" and page is not None:
        for s in scene.sessions:
            if _host_in(page.get("url_host"), SERVICE_HOSTS.get(s["source"], ())):
                scene.identity.add(s["id"])
                scene.relate(s, f"The browser page {page['url_host']} is the service session {s['id']} uses")
    # 2. Project path: the title names the cwd's last part or holds the whole path; window text only the path.
    for s in scene.sessions:
        project = _project(s["cwd"])
        if project and project.casefold() in tokens or s["cwd"] and s["cwd"] in title:
            scene.relate(s, f"\"{project or s['cwd']}\" in the window title matches the working directory of session "
                         f"{s['id']}")
        elif s["cwd"] and any(s["cwd"] in text for text in scene.readable):
            scene.relate(s, f"The window text shows the working directory of session {s['id']}")
    # 3. Same task: a session's command failed, then the focus moved to an editor or a terminal.
    if scene.kind in FAILURE_FOCUS:
        by_id = {s["id"]: s for s in scene.sessions}
        for e in _failures(scene):
            if e["session"] in by_id and e["ts"] <= focus.get("since", scene.now):
                scene.relate(by_id[e["session"]], f"After {e.get('tool') or e['kind']} of session {e['session']} "
                             f"failed, the focus moved to this window")


def _failures(scene):
    return [e for e in scene.events if e["kind"] in FAILURE_EVENTS and scene.now - e["ts"] <= EVENT_FRESH
            and FAILURE_EVENTS[e["kind"]] in (None, e.get("tool_category"))]


def _project_of(scene, ids):
    by_id = {s["id"]: s for s in scene.sessions}
    return next((_project(by_id[i]["cwd"]) for i in ids if i in by_id and _project(by_id[i]["cwd"])), None)


# Detectors: each returns None or (a MODE key, a CONFIDENCE key, the subject or None).

def _unreadable(scene):
    return ("unreadable", "policy", None) if scene.secure or scene.hidden else None


def _meeting(scene):
    if scene.user is None or scene.user["doing"] != "meeting":
        return None
    scene.fact("The user is in a meeting or a call")
    return "meeting", "user", None


def _gaming(scene):
    if scene.user is None or scene.user["doing"] != "gaming":
        return None
    subject = None if scene.focus is None else scene.focus.get("app")
    if scene.kind == "game":
        scene.fact(f"{subject} is a game")
        return "gaming", "game", subject
    if scene.kind in ("browsing", "media", "video"):
        return None  # a browser or a player loads the GPU with video as a game does, or takes the screen exclusively
    if scene.beat.get("screen_mode") == "exclusive":
        scene.fact("A full-screen exclusive graphics program is running")
        return "gaming", "exclusive", subject
    scene.fact("The foreground window is fullscreen and the GPU stays busy")
    return "gaming", "gpu", subject


def _watching_video(scene):
    focus, page, last = scene.focus, scene.page, scene.beat
    subject = None if focus is None else focus.get("title") or focus.get("app")
    if scene.kind == "video":
        scene.fact(f"{focus.get('app')} is a video player")
        return "watching_video", "player", subject
    if last.get("front_video") is True:
        scene.fact("The foreground app is playing video")
        return "watching_video", "assertion", subject
    if page and page.get("audible") and _host_in(page.get("url_host"), VIDEO_HOSTS) \
            and (focus is None or scene.kind == "browsing"):
        label = _label(page["url_host"], page.get("title"))
        scene.fact(f"The browser page {label} is playing sound")
        return "watching_video", "page", label
    # No video signal from the helper (Windows has none): a media app or a fullscreen browser playing sound, no key.
    keys_idle = (last.get("input") or {}).get("key_idle_s")
    if "front_video" not in last and last.get("front_audio_out") is True and keys_idle is not None \
            and keys_idle >= SOUND_KEYS_IDLE \
            and (scene.kind == "media" or scene.kind == "browsing" and bool(focus.get("fullscreen"))):
        scene.fact(f"{focus.get('app')} plays sound and no key was pressed for {round(SOUND_KEYS_IDLE)} s")
        return "watching_video", "sound", subject
    return None


def _away(scene):
    return ("away", "presence", None) if scene.user is not None and scene.user["presence"] in ABSENT else None


def _waiting_approval(scene):
    waiting = [s for s in scene.sessions if s["state"] == "awaiting_approval"]
    for s in waiting:
        scene.relate(s, f"Session {s['id']} is waiting for approval ({s['tool'] or 'a tool'})")
    if not waiting:
        return None
    on_card = scene.focus is not None and (scene.focus.get("bundle_id") in APPROVAL_SURFACES or scene.own
                                           or any(s["id"] in scene.identity for s in waiting))
    scene.flags["approval_elsewhere"] = not on_card
    return "waiting_approval", "state", f"{waiting[0]['id']} awaiting approval"


def _with_character(scene):
    return ("with_character", "own", None) if scene.own else None


def _build_failed(scene):
    for e in _failures(scene):
        if e["session"] in scene.related:
            scene.fact(f"{e.get('tool') or e['kind']} of session {e['session']} failed "
                       f"{round(scene.now - e['ts'])} s ago")
            return "build_failed", "event", _project_of(scene, [e["session"]])
    if scene.kind in FAILURE_FOCUS:
        keyword = next((k for text in scene.readable for k in FAILURE_KEYWORDS if k in text), None)
        if keyword:
            scene.fact(f"The window text shows a failure sign \"{keyword}\"")
            return "build_failed", "keyword", scene.focus.get("title") or scene.focus.get("app")
    return None


def _comparing_sources(scene):
    if scene.kind != "browsing":
        return None
    runs = []
    for p in scene.pages:
        if p["start"] + p["duration"] >= scene.now - COMPARE_WINDOW and p.get("url_host") != HIDDEN["app"]:
            key = (p.get("url_host"), p.get("title"))
            if not runs or runs[-1] != key:
                runs.append(key)
    labels = list(dict.fromkeys(label for key in runs if (label := _label(*key)) is not None))
    if len(labels) < 2 or len(runs) - 1 < COMPARE_SWITCHES:
        return None
    scene.fact(f"In the last {round(COMPARE_WINDOW)} s the user switched {len(runs) - 1} times between "
               f"{' and '.join(labels[:3])}")
    return "comparing_sources", "page", " ↔ ".join(labels[:2])


def _quiet_keys(scene):
    """By the ring's key counts, else by user_now's typing."""
    recent = [e["input"] for e in scene.sensed if "input" in e and e["ts"] >= scene.now - READ_DWELL]
    if recent:
        return all(c.get("keys_10s", 0) == 0 for c in recent)
    return scene.user is None or not scene.user["typing"]


def _by_category(scene):
    name = CATEGORY_ACTIVITY.get(scene.kind)
    if name is None:
        return None
    focus, page = scene.focus, scene.page
    subject = focus.get("title") or focus.get("app")
    if name in ("editing_code", "terminal"):
        for s in scene.sessions:
            if s["id"] in scene.identity and s["state"] in ACTIVE_STATES:
                scene.fact(f"Session {s['id']} in this window is at work ({s['state']})")
        project = _project_of(scene, sorted(scene.related))
        return name, "path" if project else "category", project or subject
    if name == "browsing":
        if page and page.get("url_host") and page["url_host"] != HIDDEN["app"]:
            subject = _label(page["url_host"], page.get("title"))
            scene.fact(f"The browser's current page is {subject}")
        if scene.dwell >= READ_DWELL and _quiet_keys(scene):
            name = "reading"
    return name, "category", subject


def _typing(scene):
    if scene.user is None or not scene.user["typing"]:
        return None
    return "typing", "user", None if scene.focus is None else scene.focus.get("app")


def _switching(scene):
    last = next((e["input"] for e in reversed(scene.sensed) if "input" in e), {})
    if last.get("switches_60s", 0) < SWITCHES or last.get("keys_60s", 0) >= SWITCH_KEYS \
            or (scene.presence.get("apps_60s") or 0) < SWITCH_APPS:
        return None
    scene.fact("In the last minute the foreground switched back and forth between several apps")
    return "switching", "switches", None


# first match wins: withheld windows before anything is read, sound before AFK, a session's request before the user's
# own work, switching before the app it happens in, and an app's category before typing
RULES = (_unreadable, _meeting, _gaming, _watching_video, _away, _waiting_approval, _with_character, _build_failed,
         _comparing_sources, _switching, _by_category, _typing)


def assemble(inputs, correction=None):
    """correction: the user's {"activity", "until", "focus_id"}; while it holds the rules do not run."""
    scene = _Scene(inputs)
    _base_facts(scene)
    _relate(scene)
    focus_id = None if scene.focus is None else scene.focus["id"]
    corrected = correction is not None and correction["focus_id"] in (None, focus_id) \
        and scene.now < correction["until"]
    found = (correction["activity"], None, None) if corrected \
        else next(filter(None, (detect(scene) for detect in RULES)), None)
    task = scene.task if found is None else None
    if task is not None:
        scene.fact(f"Continuous observation sees this in the window: {task['title']} ({task['summary']})")
        if task["state"] in INTERPRETED_ACTIVITY:
            found = INTERPRETED_ACTIVITY[task["state"]], "interpreted", task["title"]
    activity, evidence, subject = found or ("unknown", "none", None)
    holds = [h for h in INTERRUPT_HOLDS if scene.flags[h]]
    return {"activity": activity, "subject": subject, "facts": scene.facts,
            "confidence": 1.0 if corrected else CONFIDENCE[evidence], "related_session_ids": sorted(scene.related),
            "focus_id": focus_id, "corrected": corrected, "interpreted": task, "holds": holds,
            "can_interrupt": activity not in NO_INTERRUPT and not holds
            and (scene.user is None or scene.user["stage"] not in ("offstage", "quiet"))}
