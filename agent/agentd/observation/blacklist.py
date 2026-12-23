"""<state-dir>/blacklist.json (C10). In "allow" mode a deny entry still hides."""
import json
import os
import re
import threading

from fsutil import atomic_write_json
from infra.paths import COMPANION_BUNDLE, COMPANION_WINDOWS_APP_ID

HIDDEN = {"app": "<hidden>"}
FIELDS = ("bundle_ids", "app_names", "domains", "title_patterns")
ALLOW_FIELDS = FIELDS[:3]
MODES = ("allow", "deny")
WINDOW_KEYS = ("app", "bundle_id", "pid", "window_id", "title", "url_host", "category")
TITLE_MAX = 256
ANY_TITLE = re.compile(r"[\s\S]")
HOST = re.compile(r"[\w-]+(?:\.[\w-]+)*\.?|\[[0-9A-Fa-f:.]+\]")
# the control panel is never observed; other local.agenticcomplex.* bundles are not implicitly hidden
CONTROL_PANEL_BUNDLES = frozenset((COMPANION_BUNDLE, COMPANION_WINDOWS_APP_ID))
DEFAULTS = {
    "bundle_ids": ["com.1password.1password", "com.agilebits.onepassword7", "com.bitwarden.desktop",
                   "org.keepassxc.keepassxc", "com.keepassium.macos", "com.hicknhacksoftware.MacPass",
                   "com.strongboxsafe.Strongbox", "com.dashlane.Dashlane", "com.dashlane.dashlanephonefinal",
                   "com.lastpass.LastPass", "me.proton.pass.electron", "in.sinew.Enpass-Desktop",
                   "com.nordpass.macos.NordPass",
                   "com.apple.keychainaccess", "com.apple.Passwords",
                   "com.apple.SecurityAgent", "com.apple.LocalAuthentication.UIAgent", "com.apple.CoreAuthUI",
                   "com.tencent.xinWeChat", "com.tencent.qq", "ru.keepcoder.Telegram",
                   "net.whatsapp.WhatsApp", "com.apple.MobileSMS", "jp.naver.line.mac",
                   "1password.exe", "bitwarden.exe", "keepass.exe", "keepassxc.exe",
                   "dashlane.exe", "lastpass.exe", "proton pass.exe", "protonpass.exe",
                   "enpass.exe", "nordpass.exe",
                   "credentialuibroker.exe", "consent.exe",
                   "wechat.exe", "weixin.exe", "qq.exe", "telegram.exe", "whatsapp.exe",
                   "5319275A.WhatsAppDesktop_cv1g1gvanyjgm!App", "line.exe",
                   "Microsoft.YourPhone_8wekyb3d8bbwe!App", "phoneexperiencehost.exe"],
    "app_names": ["1Password", "Bitwarden", "KeePass", "KeePassXC", "Dashlane", "LastPass", "Proton Pass", "Enpass",
                  "NordPass", "WeChat", "Weixin", "微信", "QQ", "Telegram Desktop", "WhatsApp", "LINE"],
    "domains": ["1password.com", "bitwarden.com", "dashlane.com", "lastpass.com", "pass.proton.me", "nordpass.com",
                "icbc.com.cn", "ccb.com", "boc.cn", "abchina.com",
                "bankcomm.com", "cmbchina.com", "paypal.com", "alipay.com", "web.whatsapp.com",
                "web.telegram.org", "wx.qq.com"],
    "title_patterns": [],
    "mode": "deny",
    "allow": {"bundle_ids": [], "app_names": [], "domains": []},
}
HIDE_ALL = {"mode": "allow", "all": True, "bundles": set(), "names": set(), "domains": [], "titles": [],
            "allow_bundles": set(), "allow_names": set(), "allow_domains": []}


class Blacklist:
    def __init__(self, path, errors=None, read_only=False):
        self.path = path
        self.errors = errors
        self.read_only = read_only
        if not read_only and not path.exists():
            with os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "w", encoding="utf-8") as stream:
                stream.write(json.dumps(DEFAULTS, ensure_ascii=False, indent=2) + "\n")
        self._stamp = None
        # One add() reads and rewrites the file at a time; a reload publishes its lists under it.
        self._lock = threading.RLock()
        self.rules()
        if not read_only:
            self._offer_new_defaults()

    def _offer_new_defaults(self):
        with self._lock:
            if self._rules is HIDE_ALL:
                return
            offered = self.data.get("defaults_offered")
            offered = offered if isinstance(offered, dict) else {}
            if all(offered.get(field) == DEFAULTS[field] for field in ALLOW_FIELDS):
                return
            new = {field: [v for v in DEFAULTS[field] if v not in (offered.get(field) or [])
                           and v not in self.data.get(field, [])] for field in ALLOW_FIELDS}
            self._write({**self.data, **{field: self.data.get(field, []) + new[field] for field in ALLOW_FIELDS},
                         "defaults_offered": {field: DEFAULTS[field] for field in ALLOW_FIELDS}})

    def rules(self):
        with self._lock:
            try:
                stat = self.path.stat()
            except FileNotFoundError:
                if not self.read_only:
                    raise
                stat = None
            # size and inode too: a write within one Windows clock tick keeps the mtime; the mode: chmod may let it read
            stamp = "missing" if stat is None else (stat.st_ino, stat.st_size, stat.st_mtime_ns, stat.st_mode)
            if stamp == self._stamp:
                return self._rules
            if not self.read_only and stat.st_mode & 0o077:  # it lists what the user hides: private like the other state files
                self.path.chmod(0o600)
            try:
                data = DEFAULTS if stat is None else json.loads(self.path.read_text(encoding="utf-8"))
                if not isinstance(data, dict):
                    raise TypeError(f"top level is {type(data).__name__}, not an object")
                allow = data.get("allow", {})
                for prefix, lists, fields in (("", data, FIELDS), ("allow.", allow, ALLOW_FIELDS)):
                    for field in fields:
                        value = lists.get(field, [])
                        if not isinstance(value, list) or not all(isinstance(v, str) for v in value):
                            raise TypeError(f"{prefix}{field} is not a list of strings")
                titles = []
                for p in data.get("title_patterns", []):
                    try:
                        titles.append(re.compile(p))
                    # re raises OverflowError for a repeat count it cannot hold, RecursionError for groups nested too deep.
                    except (re.error, OverflowError, RecursionError) as error:
                        # Fail closed as the shell does: a rule that cannot be read hides every window with a title.
                        titles.append(ANY_TITLE)
                        if self.errors is not None:
                            self.errors.record("blacklist_pattern_invalid",
                                               f"blacklist.json title pattern invalid: {error}",
                                               detail=f"title rule {p!r} in {self.path}: {error}")
                rules = {"mode": data.get("mode") if data.get("mode") in MODES else "allow",
                         "bundles": set(data.get("bundle_ids", [])),
                         "names": {n.casefold() for n in data.get("app_names", [])},
                         "domains": [d.casefold() for d in data.get("domains", [])],
                         "titles": titles,
                         "allow_bundles": set(allow.get("bundle_ids", [])),
                         "allow_names": {n.casefold() for n in allow.get("app_names", [])},
                         "allow_domains": [d.casefold() for d in allow.get("domains", [])]}
            except (OSError, ValueError, TypeError, AttributeError) as error:
                # Fail closed: a file that cannot be read, damaged or not let, hides every window until it is whole again.
                if self.errors is not None:
                    self.errors.record("blacklist_unreadable", f"blacklist.json unreadable: {type(error).__name__}",
                                       detail=f"{self.path}: {error}")
                data, rules = {}, HIDE_ALL
            self.data, self.mode, self._rules = data, rules["mode"], rules
            self._stamp = stamp
            return rules

    def add(self, field, value, allow=False):
        return self._edit(field, allow, lambda values: values if value in values else values + [value])

    def remove(self, field, value, allow=False):
        return self._edit(field, allow, lambda values: [v for v in values if v != value])

    def _edit(self, field, allow, change):
        with self._lock:
            self.rules()
            lists = self.data.get("allow", {}) if allow else self.data
            values = lists.get(field, [])
            changed = change(values)
            if changed == values:
                return False
            edited = {**lists, field: changed}
            self._write({**self.data, "allow": edited} if allow else edited)
            return True

    def restore_defaults(self):
        with self._lock:
            self.rules()
            missing = {field: [v for v in DEFAULTS[field] if v not in self.data.get(field, [])]
                       for field in ALLOW_FIELDS}
            added = [(field, value) for field, values in missing.items() for value in values]
            if added:
                self._write({**self.data, **{field: self.data.get(field, []) + values
                                             for field, values in missing.items()}})
            return added

    def set_mode(self, mode):
        with self._lock:
            self.rules()
            self._write({**self.data, "mode": mode})

    def _write(self, data):
        if self._rules is HIDE_ALL:  # writing would replace the user's unreadable lists with this edit alone
            raise RuntimeError("blacklist_unreadable")
        atomic_write_json(self.path, data, 0o600, newline=True, ensure_ascii=False, indent=2)
        self._stamp = None  # reload even when the new file's stamp equals the old one's
        self.rules()

    def hides(self, window, rules=None):
        rules = self.rules() if rules is None else rules
        app = window.get("app")
        if rules.get("all") or window.get("bundle_id") in CONTROL_PANEL_BUNDLES or window.get("bundle_id") in rules["bundles"] \
                or isinstance(app, str) and app and app.casefold() in rules["names"]:
            return True
        host = window.get("url_host")
        if host and _hides_host(rules, host):
            return True
        title = window.get("title") or ""
        if _hides_text(rules, title):
            return True
        return rules["mode"] == "allow" and not host and window.get("bundle_id") not in rules["allow_bundles"] \
            and not (isinstance(app, str) and app and app.casefold() in rules["allow_names"])

    def hides_text(self, text, rules=None):
        rules = self.rules() if rules is None else rules
        return bool(rules.get("all")) or _hides_text(rules, text or "")

    def hides_domain(self, host):
        return _hides_host(self.rules(), host)

    def scrub(self, window):
        if window is None:
            return None
        if "url_host" in window:  # a host only, never a URL, in its normal form before it is judged
            window = {**window, "url_host": normal_host(window["url_host"]) if bare_host(window["url_host"]) else None}
        if window.get("app") == HIDDEN["app"] or self.hides(window):
            return dict(HIDDEN)
        kept = {k: window[k] for k in WINDOW_KEYS if k in window}
        if isinstance(kept.get("title"), str):
            kept["title"] = kept["title"][:TITLE_MAX]
        return kept


def judges(blacklist):
    """(hides, hides_text) under the rules as they are now: a loop reads the file's state once, not once per row."""
    rules = blacklist.rules()
    return (lambda window: blacklist.hides(window, rules)), (lambda text: blacklist.hides_text(text, rules))


def entry_hides(field, value, window):
    if field == "bundle_ids":
        return window.get("bundle_id") == value
    if field == "app_names":
        app = window.get("app")
        return isinstance(app, str) and bool(app) and app.casefold() == value.casefold()
    if field == "domains":
        name, domain = normal_host(window.get("url_host") or ""), value.casefold()
        return bool(name) and host_matches(name, (domain,))
    return _matches(re.compile(value), window.get("title") or "")


def _matches(pattern, text):
    """A rule may name a Windows path with either slash, and one backslash in a pattern means something else."""
    return pattern.pattern in text or any(map(pattern.search, {text, text.replace("\\", "/")}))


def _hides_text(rules, text):
    return any(_matches(p, text) for p in rules["titles"])


def host_matches(name, domains):
    return any(name == d or name.endswith("." + d) for d in domains)


def _hides_host(rules, name):
    name = normal_host(name)
    if rules.get("all") or host_matches(name, rules["domains"]):
        return True
    return rules["mode"] == "allow" and not host_matches(name, rules["allow_domains"])


def bare_host(value):
    return isinstance(value, str) and HOST.fullmatch(value) is not None


def normal_host(value):
    return value.casefold().removesuffix(".")
