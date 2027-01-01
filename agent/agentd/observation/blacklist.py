"""<state-dir>/blacklist.json (C10): the apps, sites and window titles she never reads."""
import json
import os
import re
import threading
import time

from brain.egress import redact
from fsutil import atomic_write_json
from infra.paths import COMPANION_BUNDLE, COMPANION_WINDOWS_APP_ID
from infra.platform import private_mode
from observation.privacy import SETTLED_NS

HIDDEN = {"app": "<hidden>"}
DEFAULT_FIELDS = ("bundle_ids", "app_names", "domains")
# title_patterns: rules in the pattern language of an earlier version; while one is left no window is read
FIELDS = (*DEFAULT_FIELDS, "titles", "title_patterns")
WINDOW_KEYS = ("app", "bundle_id", "pid", "window_id", "title", "url_host", "category")
TITLE_MAX = 256
PATTERN = re.compile(r"[\\^$.|?*+()\[\]{}]|^$")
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
    "titles": [],
}
HIDE_ALL = {"all": True, "bundles": set(), "names": set(), "domains": [], "titles": []}
# mode "allow", a list of an earlier version that named the only windows to read: none is until the user was told
ONLY_LISTED = {**HIDE_ALL}


class Blacklist:
    def __init__(self, path, errors=None):
        self.path = path
        self.errors = errors
        if not path.exists():
            with os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "w", encoding="utf-8") as stream:
                stream.write(json.dumps(DEFAULTS, ensure_ascii=False, indent=2) + "\n")
        self._stamp = self.data = self._rules = None
        # One add() reads and rewrites the file at a time; a reload publishes its lists under it.
        self._lock = threading.RLock()
        self.rules()
        self._bring_up_to_date()

    def _bring_up_to_date(self):
        """Offers the defaults not offered before, and keeps an old title rule without pattern characters as the plain text it is."""
        with self._lock:
            if self._rules is HIDE_ALL:
                return
            offered = self.data.get("defaults_offered")
            offered = offered if isinstance(offered, dict) else {}
            old, titles = self.data.get("title_patterns", []), self.data.get("titles", [])
            plain = [rule for rule in old if not PATTERN.search(rule)]
            if not plain and all(offered.get(field) == DEFAULTS[field] for field in DEFAULT_FIELDS):
                return
            new = {field: [v for v in DEFAULTS[field] if v not in (offered.get(field) or [])
                           and v not in self.data.get(field, [])] for field in DEFAULT_FIELDS}
            moved = {"titles": list(dict.fromkeys(titles + plain)), "title_patterns": [r for r in old if r not in plain]} if plain else {}
            self._write({**self.data, **{field: self.data.get(field, []) + new[field] for field in DEFAULT_FIELDS}, **moved,
                         "defaults_offered": {field: DEFAULTS[field] for field in DEFAULT_FIELDS}})

    def rules(self):
        with self._lock:
            try:
                stat = self.path.stat()
                stamp = (stat.st_ino, stat.st_size, stat.st_mtime_ns, stat.st_mode)  # the mode: chmod may let it read
                if stamp == self._stamp:
                    return self._rules
                # a write within one clock tick may keep the whole stamp; a file not read is tried again each time
                self._stamp = None
                settled = time.time_ns() - max(stat.st_mtime_ns, stat.st_ctime_ns) > SETTLED_NS
                if not private_mode(stat):  # it lists what the user hides: private like the other state files
                    self.path.chmod(0o600)
                text = self.path.read_text(encoding="utf-8")
                self._stamp = stamp if settled else None
                data = json.loads(text)
                if not isinstance(data, dict):
                    raise TypeError(f"top level is {type(data).__name__}, not an object")
                for field in FIELDS:
                    value = data.get(field, [])
                    if not isinstance(value, list) or not all(isinstance(v, str) for v in value):
                        raise TypeError(f"{field} is not a list of strings")
                rules = ONLY_LISTED if data.get("mode", "deny") != "deny" else {
                    "bundles": set(data.get("bundle_ids", [])),
                    "names": {n.casefold() for n in data.get("app_names", [])},
                    "domains": [d.casefold() for d in data.get("domains", [])],
                    "titles": [_folded(t) for t in data.get("titles", [])]
                    + ([""] if data.get("title_patterns") else [])}  # "" is in every title
            except (OSError, ValueError, TypeError) as error:
                # Fail closed: a file that cannot be read, damaged or not let, hides every window until it is whole again.
                if self.errors is not None:
                    self.errors.record("blacklist_unreadable", f"blacklist.json unreadable: {type(error).__name__}",
                                       detail=f"{self.path}: {error}", error=error,
                                       cause="file_corrupt" if isinstance(error, (ValueError, TypeError)) else None)
                data, rules = {}, HIDE_ALL
            if (data, rules) != (self.data, self._rules):  # callers compare the object to see a change
                self.data, self._rules = data, rules
            return self._rules

    def add(self, field, value):
        """Whether it was not there. Either way the file has it as the user's own from now on."""
        return self._edit(field, lambda values: values if value in values else values + [value])

    def remove(self, field, value):
        return self._edit(field, lambda values: [v for v in values if v != value])

    def lists(self):
        """What the user can read and remove: each field's entries, and ["allow"] in mode while ONLY_LISTED holds."""
        with self._lock:
            only_listed = self.rules() is ONLY_LISTED
            return {**{field: self.data.get(field, []) for field in FIELDS}, "mode": ["allow"] if only_listed else []}

    def forget_only_listed(self):
        """From now on the exclusions decide alone; the old list stays in the file."""
        with self._lock:
            if self.rules() is not ONLY_LISTED:
                return False
            self._write({key: value for key, value in self.data.items() if key != "mode"})
            return True

    def _edit(self, field, change):
        with self._lock:
            self.rules()
            values, added = self.data.get(field, []), self.data.get("user_added", {})
            changed, own = change(values), change(added.get(field, []))
            if changed == values and own == added.get(field, []):
                return False
            self._write({**self.data, field: changed, "user_added": {**added, field: own}})
            return changed != values

    def restore_defaults(self):
        with self._lock:
            self.rules()
            missing = {field: [v for v in DEFAULTS[field] if v not in self.data.get(field, [])]
                       for field in DEFAULT_FIELDS}
            added = [(field, value) for field, values in missing.items() for value in values]
            if added:
                self._write({**self.data, **{field: self.data.get(field, []) + values
                                             for field, values in missing.items()}})
            return added

    def _write(self, data):
        if self._rules is HIDE_ALL:  # writing would replace the user's unreadable lists with this edit alone
            raise RuntimeError("blacklist_unreadable")
        atomic_write_json(self.path, data, 0o600, newline=True, ensure_ascii=False, indent=2)
        self._stamp = None  # reload even when the new file's stamp equals the old one's
        self.rules()

    def hides(self, window, rules=None):
        rules = self.rules() if rules is None else rules
        app = window.get("app")
        ids = app_ids(window)
        if rules.get("all") or not CONTROL_PANEL_BUNDLES.isdisjoint(ids) or not rules["bundles"].isdisjoint(ids) \
                or isinstance(app, str) and app and app.casefold() in rules["names"]:
            return True
        host = window.get("url_host")
        if host and _hides_host(rules, host):
            return True
        return _hides_text(rules, window.get("title"))

    def hides_text(self, text, rules=None):
        rules = self.rules() if rules is None else rules
        return bool(rules.get("all")) or _hides_text(rules, text)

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


def app_ids(window):
    """The window's own id first. Electron keeps a packaged app's AUMID and executable together in observation records;
    a rule keeps a Windows program in lower case."""
    bundle = window.get("bundle_id")
    ids = bundle.split("|", 1) if bundle and "!" in bundle else (bundle,)
    return (*ids, *(one.lower() for one in ids if one and one.lower().endswith(".exe")))


def entry_hides(field, value, window):
    if field == "bundle_ids":
        return value in app_ids(window)
    if field == "app_names":
        app = window.get("app")
        return isinstance(app, str) and bool(app) and app.casefold() == value.casefold()
    if field == "domains":
        name, domain = normal_host(window.get("url_host") or ""), value.casefold()
        return bool(name) and host_matches(name, (domain,))
    return _folded(value) in _folded(window.get("title") or "")


def entry_deletes(field, value, window):
    """Whether an entry whose kept records go takes window's: nobody can say that a text without its title and site is of another one."""
    return entry_hides(field, value, window) or field in ("domains", "titles") and window.get("unplaced", False) \
        or field == "titles" and entry_hides(field, redact(value)[0], window)  # a kept title is masked


def _folded(text):
    """A rule may name a Windows path with either slash."""
    return text.casefold().replace("\\", "/")


def _hides_text(rules, text):
    text = _folded(text or "")
    return any(title in text for title in rules["titles"])


def host_matches(name, domains):
    return any(name == d or name.endswith("." + d) for d in domains)


def _hides_host(rules, name):
    name = normal_host(name)
    return bool(rules.get("all")) or host_matches(name, rules["domains"])


def bare_host(value):
    return isinstance(value, str) and HOST.fullmatch(value) is not None


def normal_host(value):
    return value.casefold().removesuffix(".")
