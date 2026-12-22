"""<state-dir>/blacklist.json (C10): windows, domains and titles that never leave the collector.

Collectors drop matches before sending; agentd checks again on receive. In "deny" mode (the default) every window but
the deny entries is read; in "allow" mode only the windows and hosts on the allow lists are, and a deny entry still
hides a window."""
import json
import os
import re
import threading

from fsutil import atomic_write_json
from infra.paths import COMPANION_BUNDLE, COMPANION_WINDOWS_APP_ID

HIDDEN = {"app": "<hidden>"}
FIELDS = ("bundle_ids", "app_names", "domains", "title_patterns")  # the lists POST /blacklist may add to
ALLOW_FIELDS = ("bundle_ids", "app_names", "domains")  # the lists of "allow"
MODES = ("allow", "deny")
WINDOW_KEYS = ("app", "bundle_id", "pid", "window_id", "title", "url_host", "category")
TITLE_MAX = 256
ANY_TITLE = re.compile(r"[\s\S]")  # matches every non-empty title
# A host name alone, in any case and with its root dot, or a bracketed IPv6 address; normal_host() is its normal form.
HOST = re.compile(r"[\w-]+(?:\.[\w-]+)*\.?|\[[0-9A-Fa-f:.]+\]")
# Never observe the control panel itself, even with an old or customized blacklist.json; on Windows its app_id is the
# lower-case tools/release/package_windows.py EXECUTABLE.
# Other local.agenticcomplex.* bundles (including user test fixtures) are not implicitly hidden.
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
                   # Windows: the helper's app_id, a lower-case exe name or a packaged app's AUMID.
                   "1password.exe", "bitwarden.exe", "keepass.exe", "keepassxc.exe",
                   "dashlane.exe", "lastpass.exe", "proton pass.exe", "protonpass.exe",
                   "enpass.exe", "nordpass.exe",
                   "credentialuibroker.exe", "consent.exe",
                   "wechat.exe", "weixin.exe", "qq.exe", "telegram.exe", "whatsapp.exe",
                   "5319275A.WhatsAppDesktop_cv1g1gvanyjgm!App", "line.exe",
                   "Microsoft.YourPhone_8wekyb3d8bbwe!App", "phoneexperiencehost.exe"],
    # The names of the apps above that Windows also has as packages, whose app_id is an AUMID.
    "app_names": ["1Password", "Bitwarden", "KeePass", "KeePassXC", "Dashlane", "LastPass", "Proton Pass", "Enpass",
                  "NordPass", "WeChat", "Weixin", "微信", "QQ", "Telegram Desktop", "WhatsApp", "LINE"],
    "domains": ["1password.com", "bitwarden.com", "dashlane.com", "lastpass.com", "pass.proton.me", "nordpass.com",
                "icbc.com.cn", "ccb.com", "boc.cn", "abchina.com",
                "bankcomm.com", "cmbchina.com", "paypal.com", "alipay.com", "web.whatsapp.com",
                "web.telegram.org", "wx.qq.com"],
    "title_patterns": [],
    "incognito": True,
    "mode": "deny",
    "allow": {"bundle_ids": [], "app_names": [], "domains": []},
}
# The rules of a blacklist.json that cannot be read.
HIDE_ALL = {"mode": "allow", "all": True, "bundles": set(), "names": set(), "domains": [], "titles": [],
            "allow_bundles": set(), "allow_names": set(), "allow_domains": []}


class Blacklist:
    def __init__(self, path, errors=None, read_only=False):
        """errors: agentd's ErrorLog, where an unreadable file or an invalid title pattern is recorded; None records
        nothing. read_only: the file is never written, and read as DEFAULTS while it does not exist."""
        self.path = path
        self.errors = errors
        self.read_only = read_only
        if not read_only and not path.exists():
            with os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "w", encoding="utf-8") as stream:
                stream.write(json.dumps(DEFAULTS, ensure_ascii=False, indent=2) + "\n")
        self._stamp = None
        # One add() reads and rewrites the file at a time; a reload publishes its lists under it.
        self._lock = threading.RLock()
        self._load()
        if not read_only:
            self._offer_new_defaults()

    def _offer_new_defaults(self):
        """Adds the DEFAULTS entries not yet in the file's defaults_offered, so one the user removed stays removed;
        a file without that record gets every default it lacks."""
        with self._lock:
            if self._rules is HIDE_ALL:
                return
            offered = self.data.get("defaults_offered")
            offered = offered if isinstance(offered, dict) else {}
            fields = ("bundle_ids", "app_names", "domains")
            if all(offered.get(field) == DEFAULTS[field] for field in fields):
                return
            new = {field: [v for v in DEFAULTS[field] if v not in (offered.get(field) or [])
                           and v not in self.data.get(field, [])] for field in fields}
            self._write({**self.data, **{field: self.data.get(field, []) + new[field] for field in fields},
                         "defaults_offered": {field: DEFAULTS[field] for field in fields}})

    def _load(self):
        """The current lists, read again when the file changed; a caller judges a window by one result."""
        with self._lock:
            try:
                stat = self.path.stat()
            except FileNotFoundError:
                if not self.read_only:
                    raise
                stat = None
            # Size and inode too: a write within one Windows clock tick keeps the mtime; the mode, so a file made
            # readable again is read.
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
        """Appends value to field's list (with allow, the allow list's) once, rewrites the file atomically (0600) and
        reloads; True when added."""
        with self._lock:
            self._load()
            lists = self.data.get("allow", {}) if allow else self.data
            values = lists.get(field, [])
            if value in values:
                return False
            edited = {**lists, field: values + [value]}
            self._write({**self.data, "allow": edited} if allow else edited)
            return True

    def restore_defaults(self):
        """Puts back the DEFAULTS entries of bundle_ids, app_names and domains the file lacks, as add() does; the
        (field, value) pairs put back."""
        with self._lock:
            self._load()
            missing = {field: [v for v in DEFAULTS[field] if v not in self.data.get(field, [])]
                       for field in ("bundle_ids", "app_names", "domains")}
            added = [(field, value) for field, values in missing.items() for value in values]
            if added:
                self._write({**self.data, **{field: self.data.get(field, []) + values
                                             for field, values in missing.items()}})
            return added

    def remove(self, field, value, allow=False):
        """Drops value from field's list (with allow, the allow list's), rewrites the file atomically (0600) and
        reloads; True when it was there."""
        with self._lock:
            self._load()
            lists = self.data.get("allow", {}) if allow else self.data
            values = lists.get(field, [])
            if value not in values:
                return False
            edited = {**lists, field: [v for v in values if v != value]}
            self._write({**self.data, "allow": edited} if allow else edited)
            return True

    def set_mode(self, mode):
        """Writes "allow" or "deny" as the file's mode, rewriting it atomically (0600)."""
        with self._lock:
            self._load()
            self._write({**self.data, "mode": mode})

    def _write(self, data):
        if self._rules is HIDE_ALL:  # writing would replace the user's unreadable lists with this edit alone
            raise RuntimeError("blacklist_unreadable")
        atomic_write_json(self.path, data, 0o600, newline=True, ensure_ascii=False, indent=2)
        self._stamp = None  # reload even when the new file's stamp equals the old one's
        self._load()

    def rules(self):
        """The current lists, for hides() and hides_text() to judge many windows or texts by one reading."""
        return self._load()

    def hides(self, window, rules=None):
        rules = self._load() if rules is None else rules
        app = window.get("app")
        # The deny entries win in both modes.
        if rules.get("all") or window.get("bundle_id") in CONTROL_PANEL_BUNDLES or window.get("bundle_id") in rules["bundles"] \
                or isinstance(app, str) and app and app.casefold() in rules["names"]:
            return True
        host = window.get("url_host")
        if host and _hides_host(rules, host):
            return True
        title = window.get("title") or ""
        if any(p.search(title) for p in rules["titles"]):
            return True
        return rules["mode"] == "allow" and not host and window.get("bundle_id") not in rules["allow_bundles"] \
            and not (isinstance(app, str) and app and app.casefold() in rules["allow_names"])

    def hides_text(self, text, rules=None):
        """Whether the lists hide a text of no window: every text while the file cannot be read, else one a title
        rule matches; the allow lists name windows, so they leave it read."""
        rules = self._load() if rules is None else rules
        return bool(rules.get("all")) or any(p.search(text or "") for p in rules["titles"])

    def hides_domain(self, host):
        return _hides_host(self._load(), host)

    def scrub(self, window):
        """The window with only known keys, or HIDDEN when it is blacklisted; None stays None."""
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


def entry_hides(field, value, window):
    """Whether the one entry `value` of `field` hides window, by the rule hides() applies to that field."""
    if field == "bundle_ids":
        return window.get("bundle_id") == value
    if field == "app_names":
        app = window.get("app")
        return isinstance(app, str) and bool(app) and app.casefold() == value.casefold()
    if field == "domains":
        name, domain = normal_host(window.get("url_host") or ""), value.casefold()
        return bool(name) and host_matches(name, (domain,))
    return re.search(value, window.get("title") or "") is not None


def host_matches(name, domains):
    """Whether host name is one of domains or a subdomain of one."""
    return any(name == d or name.endswith("." + d) for d in domains)


def _hides_host(rules, name):
    name = normal_host(name)
    if rules.get("all") or host_matches(name, rules["domains"]):
        return True
    return rules["mode"] == "allow" and not host_matches(name, rules["allow_domains"])


def bare_host(value):
    """Whether value is a host name alone: no scheme, path, port or whitespace."""
    return isinstance(value, str) and HOST.fullmatch(value) is not None


def normal_host(value):
    """A bare host in the form the lists match: lower case, without its root dot."""
    return value.casefold().removesuffix(".")
