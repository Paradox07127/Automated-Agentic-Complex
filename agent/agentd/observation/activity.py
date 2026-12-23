"""Titles, page and window text are low-trust: rules only match them."""
import re

from character.behavior import _windows_id, category
from observation.attention import WEB_PULSE
from observation.blacklist import HIDDEN, host_matches
from infra.paths import COMPANION_BUNDLE, COMPANION_WINDOWS_APP_ID

FAILURE_FOCUS = {"coding", "terminal"}
# -> the tool category it must carry (None: any)
FAILURE_EVENTS = {"tool_failure": "command", "stop_failure": None, "error": None}
EVENT_FRESH = 600.0  # seconds a failed command still explains what the user looks at
OBSERVATION_FRESH = 300.0  # seconds; matches daemon.constants.VIEW_FRESH
FAILURE_KEYWORDS = ("error:", "error[", "BUILD FAILED", "FAILED", "Traceback (most recent call last)", "npm ERR!",
                    "fatal:", "编译失败", "构建失败", "ビルドに失敗", "コンパイルエラー")
VIDEO_HOSTS = ("youtube.com", "bilibili.com", "vimeo.com", "twitch.tv", "netflix.com", "iqiyi.com", "youku.com")
TERM_PROGRAMS = {"Apple_Terminal": "com.apple.Terminal", "iTerm.app": "com.googlecode.iterm2",
                 "WezTerm": "com.github.wez.wezterm", "ghostty": "com.mitchellh.ghostty",
                 "WarpTerminal": "dev.warp.Warp-Stable", "vscode": "com.microsoft.VSCode"}
WINDOWS_HOSTS = {"code.exe": {"code.exe"}, "code - insiders.exe": {"code - insiders.exe"}, "cursor.exe": {"cursor.exe"},
                 "windowsterminal.exe": {"windowsterminal.exe", "microsoft.windowsterminal",
                                         "microsoft.windowsterminalpreview"}}
SERVICE_HOSTS = {"claude": ("claude.ai", "console.anthropic.com"), "codex": ("chatgpt.com", "platform.openai.com")}
APPROVAL_SURFACES = {COMPANION_BUNDLE, COMPANION_WINDOWS_APP_ID}
GENERIC_DIRS = {"src", "app", "code", "work", "projects", "repos", "tmp", "home", "Desktop", "Documents",
                "Downloads"}
TITLE_TOKENS = re.compile(r"[\s/\\|·:\[\]()「」—–]+")

NO_INTERRUPT = {"away", "sharing", "meeting", "gaming", "typing"}
HOLDS = ("fullscreen", "approval_elsewhere", "typing", "withheld")


def _focus(attention):
    """The front window with `since`, or None."""
    run = attention.dwell()
    if run is None:
        return None
    focus = {**run[2], "since": run[0], "secure_input": attention.secure_input()}
    declared = attention.app_category(focus)
    return focus if declared is None else {**focus, "category": declared}


def _page(attention):
    """The page the front browser window shows, or None."""
    now = attention.clock()
    spans = attention.events("browser", now - WEB_PULSE)
    data = spans[-1]["data"] if spans else None
    if data is None or not data["window_focused"] or not data["visible"] or attention.blacklist.hides(data):
        return None
    return {"url_host": data.get("url_host"), "title": data.get("title"), "audible": bool(data.get("audible"))}


def window_of(focus):
    """What stays the same while titles change."""
    return [focus.get("bundle_id") or focus.get("app"), focus.get("window_id")]


def front(attention):
    """What user_now.judge() needs of the front window; kind None: it may not be read. None: no window known."""
    focus = _focus(attention)
    if focus is None:
        return None
    kind = None if focus.get("app") == HIDDEN["app"] or focus["secure_input"] else category(focus)
    page = _page(attention) if kind == "browsing" else None
    return {"window": window_of(focus), "kind": kind, "since": focus["since"],
            "video_page": page is not None and page["audible"] and _host_in(page["url_host"], VIDEO_HOSTS)}


def read(attention):
    """What a scene reads from the attention store."""
    page = _page(attention)
    if page is not None:
        current = attention.current_page()
        page["text"] = current["text"] if current else None
    return {"focus": _focus(attention), "page": page, "selection": attention.latest_selection()}


def snapshot(stored, now, registry, capture, own):
    """stored: read()'s."""
    state = registry.snapshot(now)
    events = [{"session": o["display_session"], "kind": o["kind"], "tool": o.get("tool_name"),
               "tool_category": o.get("tool_category"), "ts": o["ts"]} for o in state["outcomes"]]
    return {**stored, "now": now,
            "window_text": capture.window_text() if capture is not None else None,
            "observations": capture.observations_snapshot() if capture is not None else [],
            "own_sessions": [s.to_dict() for s in list(own.sessions.values())] if own is not None else [],
            "sessions": state["sessions"], "events": events}


def _host_in(host, hosts):
    return bool(host) and host_matches(host, hosts)


def _runs_in(origin, bundle):
    hosts = WINDOWS_HOSTS.get(origin.get("term_program"))
    if hosts and not origin.get("bundle_id"):
        return _windows_id(bundle or "") in hosts
    return bool(bundle) and (origin.get("bundle_id") or TERM_PROGRAMS.get(origin.get("term_program"))) == bundle


def _project(cwd):
    base = re.split(r"[\\/]", (cwd or "").rstrip("/\\"))[-1]
    return None if not base or base in GENERIC_DIRS else base


def _label(host, title):
    return f"{host}「{title}」" if title else host


class _Scene:

    def __init__(self, inputs, user):
        self.now = inputs["now"]
        self.focus = inputs["focus"]
        self.withheld = self.focus is not None and self.focus.get("app") == HIDDEN["app"]
        self.own = self.withheld and self.focus.get("own") is True
        self.hidden = self.withheld and not self.own
        self.secure = self.focus is not None and bool(self.focus.get("secure_input"))
        self.kind = None if self.focus is None or self.withheld else category(self.focus)
        self.user = user  # user_now's snapshot
        self.page = inputs["page"]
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
                readable += [self.page, inputs["selection"]]
            self.readable = [r["text"] for r in readable if r and r.get("text")]
        self.facts, self.related, self.identity = [], set(), set()
        self.flags = dict.fromkeys(HOLDS, False)

    def fact(self, text):
        if text not in self.facts:
            self.facts.append(text)


def _base_facts(scene):
    focus, seen = scene.focus, scene.observation
    scene.flags.update(typing=scene.user["typing"], withheld=scene.hidden or scene.secure,
                       fullscreen=focus is not None and not scene.withheld and scene.user["flags"]["fullscreen"])
    if scene.hidden:
        scene.fact("The foreground window is blacklisted; what it shows cannot be seen")
    elif scene.own:
        scene.fact("The foreground window is the character's own (her chat or settings)")
    elif scene.secure:
        scene.fact(f"The foreground window {focus.get('app')} is in secure input (a password field, for example)")
    elif focus is not None:
        title = f" \"{focus['title']}\"" if focus.get("title") else ""
        scene.fact(f"The foreground window is {focus.get('app')}{title}, in front for {round(scene.now - focus['since'])} s")
        page = scene.page if scene.kind == "browsing" else None
        if page and page["url_host"]:
            scene.fact(f"The browser's current page is {_label(page['url_host'], page['title'])}")
    if seen and seen["status"] in ("declined", "unavailable", "failed"):
        scene.fact(f"The request to see this window ended {seen['status']} ({seen.get('reason') or 'no reason'})")


def _relate(scene):
    focus = scene.focus
    if focus is None or scene.withheld:
        return
    title = focus.get("title") or ""
    tokens = {t.casefold() for t in TITLE_TOKENS.split(title) if t}
    terminals = [s for s in scene.sessions if _runs_in(s["origin"], focus.get("bundle_id"))]
    if len(terminals) > 1:
        terminals = [s for s in terminals if (_project(s["cwd"]) or "").casefold() in tokens]
    for s in terminals:
        scene.identity.add(s["id"])
    page = scene.page
    if scene.kind == "browsing" and page is not None:
        for s in scene.sessions:
            if _host_in(page.get("url_host"), SERVICE_HOSTS.get(s["source"], ())):
                scene.identity.add(s["id"])
    scene.related |= scene.identity
    for s in scene.sessions:
        project = _project(s["cwd"])
        if project and project.casefold() in tokens or s["cwd"] and any(s["cwd"] in text for text in (title, *scene.readable)):
            scene.related.add(s["id"])
    if scene.kind in FAILURE_FOCUS:
        known = {s["id"] for s in scene.sessions}
        for e in _failures(scene):
            if e["session"] in known and e["ts"] <= focus["since"]:
                scene.related.add(e["session"])
                scene.fact(f"After {e.get('tool') or e['kind']} of session {e['session']} failed, the focus moved to "
                           "this window")


def _failures(scene):
    return [e for e in scene.events if e["kind"] in FAILURE_EVENTS and scene.now - e["ts"] <= EVENT_FRESH
            and FAILURE_EVENTS[e["kind"]] in (None, e.get("tool_category"))]


def _project_of(scene, ids):
    by_id = {s["id"]: s for s in scene.sessions}
    return next((_project(by_id[i]["cwd"]) for i in ids if i in by_id and _project(by_id[i]["cwd"])), None)


def _waiting(scene):
    """A session that waits for the user's approval holds her while its card is in another window."""
    waiting = [s for s in scene.sessions if s["state"] == "awaiting_approval"]
    scene.related.update(s["id"] for s in waiting)
    on_card = scene.focus is not None and (scene.focus.get("bundle_id") in APPROVAL_SURFACES or scene.own
                                           or any(s["id"] in scene.identity for s in waiting))
    scene.flags["approval_elsewhere"] = bool(waiting) and not on_card


def _failed(scene):
    """Whether a command failed in what the user looks at."""
    failure = next((e for e in _failures(scene) if e["session"] in scene.related), None)
    if failure is not None:
        scene.fact(f"{failure.get('tool') or failure['kind']} of session {failure['session']} failed "
                   f"{round(scene.now - failure['ts'])} s ago")
        return True
    keyword = next((k for text in scene.readable for k in FAILURE_KEYWORDS if k in text), None) \
        if scene.kind in FAILURE_FOCUS else None
    if keyword:
        scene.fact(f"The window text shows a failure sign \"{keyword}\"")
    return keyword is not None


def _subject(scene):
    focus, page = scene.focus, scene.page
    if focus is None or scene.withheld or scene.secure:
        return None
    if scene.kind == "browsing" and page and page["url_host"]:
        return _label(page["url_host"], page["title"])
    project = _project_of(scene, sorted(scene.related)) if scene.kind in FAILURE_FOCUS else None
    return project or focus.get("title") or focus.get("app")


def assemble(inputs, user):
    """What the user does by user_now's snapshot `user`, with the window, page and sessions it goes with."""
    scene = _Scene(inputs, user)
    _base_facts(scene)
    _relate(scene)
    _waiting(scene)
    failed, focus = _failed(scene), scene.focus
    holds = [h for h in HOLDS if scene.flags[h]]
    return {"activity": user["doing"], "why": user["why"], "corrected": user["why"] == "user", "subject": _subject(scene),
            "facts": scene.facts, "failed": failed, "related_session_ids": sorted(scene.related),
            "focus_id": focus and f"focus:{':'.join(map(str, window_of(focus)))}:{focus['since']}",
            "window": focus and window_of(focus), "holds": holds,
            "can_interrupt": user["presence"] == "present" and user["doing"] not in NO_INTERRUPT and not holds
            and user["stage"] == "normal"}
