from collections import deque
import secrets
import threading
import time

POINTS = ("_state_pointfront_start", "_state_point3_start", "_state_pointsword_start")
RECORD_AGAIN = 1800.0  # seconds after which an unchanged behavior.ticked is recorded again
EVENT_FRESH = 60.0  # seconds a result may still cause a react
ENDS_KEPT = 256  # ends of late, for one told twice
HAPPY = {"session_done", "job_done"}
# (category, macOS bundle ids and the ids under them, Windows exe or AUMID package names); only it reaches the model
APPS = (
    ("coding", ("com.microsoft.VSCode", "com.microsoft.VSCodeInsiders"), ("code.exe", "code - insiders.exe")),
    ("coding", ("com.todesktop.230313mzl4w4u92",), ("cursor.exe",)),
    ("coding", ("com.exafunction.windsurf",), ("windsurf.exe",)),
    ("coding", ("dev.zed.Zed",), ("zed.exe",)),
    ("coding", ("com.apple.dt.Xcode",), ()),
    ("coding", (), ("devenv.exe",)),
    ("coding", ("com.jetbrains", "com.google.android.studio"),
     ("idea64.exe", "pycharm64.exe", "webstorm64.exe", "rider64.exe", "clion64.exe", "goland64.exe", "phpstorm64.exe",
      "rustrover64.exe", "datagrip64.exe", "studio64.exe")),
    ("coding", ("com.sublimetext.4", "com.sublimetext.3"), ("sublime_text.exe",)),
    ("terminal", ("com.apple.Terminal", "com.googlecode.iterm2"),
     ("windowsterminal.exe", "microsoft.windowsterminal", "microsoft.windowsterminalpreview", "cmd.exe", "powershell.exe",
      "pwsh.exe")),
    ("terminal", ("com.github.wez.wezterm",), ("wezterm-gui.exe",)),
    ("terminal", ("net.kovidgoyal.kitty", "com.mitchellh.ghostty", "org.alacritty"), ("alacritty.exe",)),
    ("terminal", ("dev.warp.Warp-Stable",), ("warp.exe",)),
    ("browsing", ("com.google.Chrome",), ("chrome.exe",)),
    ("browsing", ("com.microsoft.edgemac",), ("msedge.exe",)),
    ("browsing", ("org.mozilla.firefox",), ("firefox.exe",)),
    ("browsing", ("company.thebrowser.Browser", "company.thebrowser.dia"), ("thebrowsercompany.arc", "arc.exe")),
    ("browsing", ("com.brave.Browser",), ("brave.exe",)),
    ("browsing", ("com.vivaldi.Vivaldi",), ("vivaldi.exe",)),
    ("browsing", ("com.operasoftware.Opera",), ("opera.exe",)),
    ("browsing", ("com.apple.Safari",), ()),
    ("browsing", (), ("360se.exe", "360chrome.exe", "qqbrowser.exe", "sogouexplorer.exe")),
    ("assistant", ("com.anthropic.claudefordesktop",), ("claude.exe", "claude")),
    ("assistant", ("com.openai.chat",), ("chatgpt.exe",)),
    ("assistant", ("com.openai.codex",), ("codex.exe",)),
    ("writing", ("com.microsoft.Word",), ("winword.exe",)),
    ("writing", ("com.apple.iWork.Pages", "com.kingsoft.wpsoffice.mac"), ("wps.exe",)),
    ("writing", ("notion.id",), ("notion.exe",)),
    ("writing", ("md.obsidian",), ("obsidian.exe",)),
    ("writing", ("com.apple.Notes", "com.apple.TextEdit"), ("notepad.exe", "microsoft.windowsnotepad")),
    ("writing", ("com.evernote.Evernote",), ("evernote.exe",)),
    ("writing", ("com.microsoft.onenote.mac",), ("onenote.exe",)),
    ("writing", ("abnerworks.Typora",), ("typora.exe",)),
    ("writing", ("net.shinyfrog.bear",), ()),
    ("spreadsheet", ("com.microsoft.Excel", "com.apple.iWork.Numbers"), ("excel.exe", "et.exe")),
    ("spreadsheet", ("com.microsoft.Powerpoint", "com.apple.iWork.Keynote"), ("powerpnt.exe", "wpp.exe")),
    ("chat", ("com.tencent.xinWeChat",), ("wechat.exe", "weixin.exe")),
    ("chat", ("com.tencent.qq",), ("qq.exe",)),
    ("chat", ("com.tencent.WeWorkMac",), ("wxwork.exe",)),
    ("chat", ("com.alibaba.DingTalkMac",), ("dingtalk.exe",)),
    ("chat", ("com.bytedance.macos.feishu", "com.electron.lark"), ("feishu.exe", "lark.exe")),
    ("chat", ("com.tinyspeck.slackmacgap",), ("slack.exe",)),
    ("chat", ("com.hnc.Discord",), ("discord.exe",)),
    ("chat", ("ru.keepcoder.Telegram", "org.telegram.desktop"), ("telegram.exe",)),
    ("chat", ("net.whatsapp.WhatsApp",), ("whatsapp.exe",)),
    ("chat", ("com.apple.MobileSMS",), ("microsoft.yourphone",)),
    ("chat", ("com.apple.mail", "com.microsoft.Outlook"), ("outlook.exe", "olk.exe")),
    ("chat", ("org.mozilla.thunderbird",), ("thunderbird.exe",)),
    ("meeting", ("us.zoom.xos",), ("zoom.exe",)),
    ("meeting", ("com.microsoft.teams2", "com.microsoft.teams"), ("ms-teams.exe", "msteams", "teams.exe")),
    ("meeting", ("com.tencent.meeting",), ("wemeetapp.exe",)),
    ("meeting", ("com.apple.FaceTime", "Cisco-Systems.Spark"), ("webex.exe",)),
    ("canvas", ("com.figma.Desktop",), ("figma.exe",)),
    ("canvas", ("com.bohemiancoding.sketch3",), ()),
    ("canvas", ("com.adobe.Photoshop",), ("photoshop.exe",)),
    ("canvas", ("com.adobe.illustrator",), ("illustrator.exe",)),
    ("canvas", ("com.adobe.PremierePro",), ("adobe premiere pro.exe",)),
    ("canvas", ("com.adobe.AfterEffects",), ("afterfx.exe",)),
    ("canvas", ("org.blenderfoundation.blender",), ("blender.exe",)),
    ("canvas", ("com.lemon.lvpro",), ("jianyingpro.exe",)),
    ("canvas", ("com.lemon.lvoverseas",), ("capcut.exe",)),
    ("canvas", ("com.apple.FinalCut", "com.blackmagic-design.DaVinciResolve"), ("resolve.exe",)),
    ("canvas", ("com.apple.logic10", "com.apple.garageband10"), ()),
    ("canvas", ("org.kde.krita",), ("krita.exe",)),
    ("files", ("com.apple.finder",), ("explorer.exe",)),
    ("system", ("com.apple.systempreferences",), ("systemsettings.exe", "windows.immersivecontrolpanel")),
    ("system", ("com.apple.ActivityMonitor",), ("taskmgr.exe",)),
    ("system", ("com.apple.DiskUtility", "com.apple.Console"), ()),
    ("reading", ("com.apple.Preview",), ("sumatrapdf.exe",)),
    ("reading", ("com.adobe.Acrobat.Pro", "com.adobe.Reader"), ("acrobat.exe", "acrord32.exe")),
    ("reading", ("com.apple.iBooksX",), ()),
    ("reading", ("com.amazon.Kindle",), ("kindle.exe",)),
    ("video", ("io.mpv",), ("mpv.exe",)),
    ("video", ("com.colliderli.iina",), ()),
    ("video", (), ("potplayermini64.exe",)),
    ("video", ("org.videolan.vlc",), ("vlc.exe",)),
    ("video", ("com.apple.QuickTimePlayerX", "com.apple.TV", "com.firecore.infuse"), ()),
    ("media", ("com.spotify.client",), ("spotify.exe", "spotifyab.spotifymusic")),
    ("media", ("com.apple.Music",), ("appleinc.applemusicwin",)),
    ("media", ("com.netease.163music",), ("cloudmusic.exe",)),
    ("media", ("com.tencent.QQMusicMac",), ("qqmusic.exe",)),
    ("remote_desktop", ("com.apple.ScreenSharing", "com.microsoft.rdc.macos"), ("mstsc.exe",)),
)
CATEGORIES = {bundle: kind for kind, bundles, _ in APPS for bundle in bundles}
WINDOWS_CATEGORIES = {app_id: kind for kind, _, app_ids in APPS for app_id in app_ids}
OVERLAYS = {"com.apple.notificationcenterui", "com.apple.UserNotificationCenter", "com.apple.universalcontrol",
            "com.apple.controlcenter", "shellexperiencehost.exe", "microsoft.windows.shellexperiencehost",
            "shellhost.exe"}
APP_CATEGORIES = {"developer-tools": "coding", "video": "media", "entertainment": "media", "music": "media",
                  "graphics-design": "canvas", "photography": "canvas", "social-networking": "chat",
                  "utilities": "system", "reference": "reading", "books": "reading", "news": "reading"}
CATEGORY_NAMES = {"coding": "coding", "terminal": "terminal", "browsing": "browsing the web",
                  "assistant": "using an AI assistant", "files": "organizing files", "reading": "reading documents",
                  "writing": "writing", "media": "music", "video": "video", "meeting": "meeting", "game": "gaming",
                  "chat": "chatting", "spreadsheet": "spreadsheets or slides", "system": "system tools",
                  "other": "other", "canvas": "using a canvas", "remote_desktop": "using remote desktop"}


def _windows_id(bundle):
    return bundle.lower().split("!")[0].split("_")[0] if "!" in bundle else bundle.lower()


def category(window):
    bundle = (window or {}).get("bundle_id") or ""
    found = next((c for prefix, c in CATEGORIES.items() if bundle == prefix or bundle.startswith(prefix + ".")), None)
    found = found or WINDOWS_CATEGORIES.get(_windows_id(bundle))
    if found:
        return found
    declared = (window or {}).get("category")
    kind = declared.rsplit(".", 1)[-1] if isinstance(declared, str) else ""
    return "game" if kind == "games" or kind.endswith("-games") else APP_CATEGORIES.get(kind, "other")


def overlay(window):
    bundle = (window or {}).get("bundle_id") or ""
    return bundle in OVERLAYS or _windows_id(bundle) in OVERLAYS


class Behavior:
    def __init__(self, emit, on_decision, *, routine, mood, clock=time.time):
        self.emit, self.on_decision, self.clock, self.routine, self._mood = emit, on_decision, clock, routine, mood
        self.first_face = lambda emotion: None  # shows an emotion before the mood she is in
        self._events = []
        self._ends = deque(maxlen=ENDS_KEPT)
        self._recorded, self._recorded_at = None, None
        self._lock = threading.Lock()

    def event(self, kind, key, served=True):
        """key: names the end, as a hook, an announcement and a job may each tell of one. served: False when a service did not take the
        work, which leaves her mood as it is."""
        happy = kind in HAPPY
        with self._lock:
            if (happy, key) in self._ends:
                return
            self._ends.append((happy, key))
            now = self.clock()
            self._events.append((kind, now))
            if kind == "session_done":
                self.routine.after_celebration(now)
        if happy or served:
            self._mood.felt("done" if happy else "failed")
        # not with the react, which waits while a failed session needs the user
        if not happy and (first := self._mood.temper().reactions.get("failed")) is not None:
            self.first_face(first)

    def reaction(self, now):
        """(the mood of the react the oldest fresh result calls for, the emotion her nature puts on her face first or None),
        taken; None for none."""
        with self._lock:
            self._events = [e for e in self._events if now - e[1] <= EVENT_FRESH]
            if not self._events:
                return None
            kind, _ = self._events.pop(0)
            return ("happy", None) if kind in HAPPY else ("sad", self._mood.temper().reactions.get("failed"))

    def mood(self):
        return self._mood.word()

    def face(self):
        return self._mood.face()

    def likes(self):
        return self._mood.temper().likes

    def show(self, activity, mood, face, reason, cause, previous):
        """face: the mood her face shows."""
        with self._lock:
            self.emit(activity, mood, face)
            attrs = {"chosen": activity, "mood": mood, "reason": reason, "cause": cause, "previous": previous}
            now = self.clock()
            if attrs == self._recorded and now - self._recorded_at < RECORD_AGAIN:
                return
            self.on_decision("behavior.ticked", attrs, secrets.token_hex(8))
            self._recorded, self._recorded_at = attrs, now
