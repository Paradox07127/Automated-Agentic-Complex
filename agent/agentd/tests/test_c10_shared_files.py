"""C10: agentd writes blacklist.json with the example's keys and JSON types, and reads the example privacy config and
TTS token."""
import json
from pathlib import Path
import random
import re
import sys
import tempfile
import unicodedata
import unittest

AGENTD = Path(__file__).resolve().parents[1]
ROOT = AGENTD.parents[1]
EXAMPLES = ROOT / "protocol/C10-shared-files/examples"
MATCHES = ROOT / "protocol/C10-shared-files/fixtures/blacklist-matches.json"
sys.path.insert(0, str(AGENTD))

from daemon.main import parse_args  # noqa: E402
from infra.secrets import MemorySecrets
from voice.credential import TtsCredential  # noqa: E402
from observation.blacklist import ALLOW_FIELDS, DEFAULTS, FIELDS, Blacklist  # noqa: E402
from observation.privacy import saved_consent, saved_switch  # noqa: E402

# Names, ids, hosts and titles in other cases, with case folding Python and JavaScript must agree on. Title rules: plain
# ones, ones in Python's own dialect the shell translates, ones it does not (flags, lookbehinds, \N{…}, backreferences,
# atomic groups, conditionals, a repeat after a comment, repeats JavaScript cannot compile) and ones Python cannot
# compile. No empty app name and no Windows control panel app id: the shell judges those apart from title rules.
NAMES = ["WeChat", "wechat", "WECHAT", "Straße", "STRASSE", "STRAẞE", "Dıvan", "DIVAN", "divan", "İstanbul", "istanbul",
         "微信", "Ｗｅｃｈａｔ", "ﬁle", "FILE", "Σίσυφος", "ΣΊΣΥΦΟΣ", "ꭰꭱ", "ᎠᎡ", "Kelvin", "kelvin"]
BUNDLES = ["com.tencent.xinWeChat", "COM.tencent.xinWeChat", "com.apple.TextEdit", "a.b", "", "x.y",
           "local.agenticcomplex.companion", "wechat.exe"]
DOMAINS = ["paypal.com", "PayPal.com", "github.com", "secret.github.com", "xn--mnchen-3ya.de", "münchen.de", "example.com.",
           "com", ""]
HOSTS = ["paypal.com", "www.paypal.com.", "Login.PAYPAL.com", "notpaypal.com", "github.com", "gist.github.com",
         "login.secret.github.com", "xn--mnchen-3ya.de", "example.com", "example.com.", "com", None, ""]
PATTERNS = ["bank", "Bank", "工资", "^工资", "备忘|notes", "\\x41", "[\\u4e00-\\u9fff]", "ß", ".", "\\.txt", "x{2}", "a{",
            "\\-", "(?P<w>bank)", "^\\d+ 封新邮件$", "\\w+银行", "^\\w+$", "工资\\d+", "\\bbank\\b", "\\b工资", "\\Bank", "\\B",
            "bank$", "\\Abank", "bank\\Z", "^x{,2}$", "\\s", "^\\S+$", "\\W", "\\D+", "[\\d\\s]+$", "[^\\w]", "[\\W\\d]",
            "a.b", "(?#note)bank", "\\u3000", "[\\x1c-\\x1f]",
            "\\A\\Z", "^$", "(?:\\A|x)\\Z", "x\\Z", "x$", "^😀$", "\\B\\Z", "(?!\\b)", "e\\B", "\\b\\U00010400",
            "(?i)bank", "(?i:bank)", "\\N{DIGIT ONE}", "(?<=my )bank", "(\\d)\\1", "(?>ba)nk", "(b)?(?(1)ank|x)", "a*+b",
            "(?=b)*bank", "x*+", "(?=x)*", "(?P<y>\\d)(?P=y)", "(?:(?P<a>x)|y)+(?P=a)$", "(?:(?P<a>x)|y)(?P=a)", "ab(?#c)?c",
            "(unclosed", "[unclosed", "(?<w>bank)", "\\p{L}", "x{2,1}", "(?P<a>b(?P=a))", "(?P<a>b)|(?P<a>x)", "x{2}(?#c)?"]
TITLES = ["my bank.txt", "MY BANK", "工资2026", "工资٢٠٢٦", "备忘", "notes", "٤٥٦٧", "１２３４", "Straße", "A", "abc\n", "x-y",
          "a{", "\t", "", None, "12 封新邮件", "１２ 封新邮件", "十二 封新邮件", "12 封新邮件\n", "招商银行", "my bank", "my bank\n",
          "bank\n\n", "my 工资", "我的工资11", "a\rb", "a\nb", "a\u2028b", "\x1c", "\x85", "\ufeff", "\u3000", " \n", "xx", "xxx",
          "😀", "a😀", "x😀", "😀\n", "\U00010400", "e\u0301", "xyx", "y", "abc", "ac"]
# Anything but a list of strings, where the file has a list.
NOT_A_LIST = [None, "bank", 5, True, {"a": 1}, [None], [[]], ["bank", 5]]


def _rules(rng):
    """A blacklist.json value: mostly an object of lists, some lists, the allow entry or the whole file malformed."""
    if rng.random() < 0.03:
        return rng.choice([[], "x", 5, None, ["bank"]])

    def lists(fields, pools):
        return {field: [rng.choice(pool) for _ in range(rng.randint(0, 3))] if rng.random() < 0.95
                else rng.choice(NOT_A_LIST + [rng.choice(pool)]) for field, pool in zip(fields, pools) if rng.random() < 0.6}

    rules = lists(FIELDS, (BUNDLES, NAMES, DOMAINS, PATTERNS))
    if rng.random() < 0.9:
        rules["mode"] = rng.choice(["deny"] * 5 + ["allow", "other", None, 1])
    if rng.random() < 0.5:
        rules["allow"] = lists(ALLOW_FIELDS, (BUNDLES, NAMES, DOMAINS)) if rng.random() < 0.85 \
            else rng.choice([None, [], "x", 5, ["a.b"]])
    return rules


def _window(rng):
    window = {key: rng.choice(pool) for key, pool in (("app", NAMES), ("bundle_id", BUNDLES), ("title", TITLES),
                                                      ("url_host", HOSTS)) if rng.random() < 0.7}
    return {key: value for key, value in window.items() if value is not None}


# Pieces of titles for the title rules alone: Chinese, digits of other scripts, each kind of space and line break,
# characters beyond the BMP (two UTF-16 units in the shell) and combining marks.
FRAGMENTS = ["bank", "Bank", "工资", "12", "１２", "٤٥", "十二", " 封新邮件", "招商银行", "my ", "x", " ", "\t", "\n", "\r",
             "\x1c", "\x85", "\ufeff", "\u3000", "\u2028", "备忘", "_", "-", "a", "b", "11", "😀", "\U00010400", "\U0001F3FB",
             "e", "\u0301", "y", "c"]


def _title_rules(rng):
    rules = {"mode": "deny", "title_patterns": [rng.choice(PATTERNS) for _ in range(rng.randint(1, 2))]}
    windows = [{"app": "Notes"} if rng.random() < 0.1 else
               {"app": "Notes", "title": rng.choice(TITLES[:15]) if rng.random() < 0.2
                else "".join(rng.choice(FRAGMENTS) for _ in range(rng.randint(1, 4)))} for _ in range(4)]
    return rules, windows


def generated_cases(seed=20261222, rules=100, windows=4, titled=300):
    """The fixture's generated cases: random rules, windows under each, and agentd's verdict; then title rules alone
    over titles built from FRAGMENTS and windows without a title."""
    rng = random.Random(seed)
    with tempfile.TemporaryDirectory() as tmp:
        cases = [[r, [[w, _blacklist(tmp, r).hides(w)] for w in (_window(rng) for _ in range(windows))]]
                 for r in (_rules(rng) for _ in range(rules))]
        return cases + [[r, [[w, _blacklist(tmp, r).hides(w)] for w in ws]]
                        for r, ws in (_title_rules(rng) for _ in range(titled))]


def class_ranges():
    """What Python's re takes for \\w, \\d and \\s over every code point, and the code points its Unicode data does not
    know, as [first, last] runs; the shell's translations of them are checked against these."""
    classes = {name: re.compile(rf"\{name}") for name in "wds"}
    runs = {name: [] for name in (*classes, "unassigned")}
    for cp in range(sys.maxunicode + 1):
        c = chr(cp)
        member = {name: pattern.match(c) is not None for name, pattern in classes.items()}
        member["unassigned"] = unicodedata.category(c) == "Cn"
        for name, inside in member.items():
            if inside and runs[name] and runs[name][-1][1] == cp - 1:
                runs[name][-1][1] = cp
            elif inside:
                runs[name].append([cp, cp])
    return {"unicode": unicodedata.unidata_version, **runs}


def _blacklist(tmp, rules):
    path = Path(tmp) / "blacklist.json"
    # Every default already offered, so the case's own rules are all the file holds.
    offered = {field: DEFAULTS[field] for field in ("bundle_ids", "app_names", "domains")}
    path.write_text(json.dumps({**rules, "defaults_offered": offered} if isinstance(rules, dict) else rules), encoding="utf-8")
    return Blacklist(path)


def _malformed(rules):
    """The file cannot be read: not an object, a list that is not a list of strings, or an allow entry that is not an
    object."""
    def bad(lists, fields):
        return any(field in lists and not (isinstance(lists[field], list) and all(isinstance(v, str) for v in lists[field]))
                   for field in fields)
    return not isinstance(rules, dict) or bad(rules, FIELDS) or "allow" in rules and (
        not isinstance(rules["allow"], dict) or bad(rules["allow"], ALLOW_FIELDS))


def _uncompiled(rules):
    def compiles(pattern):
        try:
            re.compile(pattern)
            return True
        except re.error:
            return False
    return not all(compiles(p) for p in rules.get("title_patterns", []))


class BlacklistMatchTest(unittest.TestCase):
    def test_the_shared_cases(self):
        """The cases the shell's attention hides() runs too."""
        with tempfile.TemporaryDirectory() as tmp:
            for case in json.loads(MATCHES.read_text(encoding="utf-8"))["cases"]:
                with self.subTest(case["name"]):
                    self.assertEqual(_blacklist(tmp, case["rules"]).hides(case["window"]), case["hidden"])

    def test_the_dialect_and_generated_cases_and_any_rules_fail_closed(self):
        """The dialect cases and the generated ones the shell runs too, with agentd's verdicts; over the generated ones
        a file that cannot be read hides every window and a title rule that does not compile every window with a title."""
        shared = json.loads(MATCHES.read_text(encoding="utf-8"))
        with tempfile.TemporaryDirectory() as tmp:
            for case in shared["dialect"]["cases"]:
                with self.subTest(case["name"]):
                    self.assertEqual(_blacklist(tmp, case["rules"]).hides(case["window"]), case["hidden"])
        generated = generated_cases()
        self.assertEqual(len(generated), len(shared["generated"]["cases"]))
        for n, ((rules, windows), stored) in enumerate(zip(generated, shared["generated"]["cases"])):
            # The fixture holds what the generator yields with agentd's verdicts; rewrite it from generated_cases().
            self.assertEqual([rules, windows], stored, f"generated case {n}")
            for window, hidden in windows:
                if _malformed(rules) or _uncompiled(rules) and window.get("title"):
                    self.assertTrue(hidden, f"generated case {n}: {rules!r} {window!r}")
        # Rewrite it from class_ranges() too.
        self.assertEqual({k: v for k, v in shared["classes"].items() if k != "about"}, class_ranges())


class PrivacyReaderTest(unittest.TestCase):
    def test_reads_the_example(self):
        path = EXAMPLES / "privacy-config.json"
        capabilities = dict.fromkeys(("window_text", "page_text", "screenshots", "background_screenshots", "typed_text", "agent_sessions"), True)
        self.assertEqual(saved_consent(path, capabilities),
                         ({"window_text": True, "page_text": True, "screenshots": False, "background_screenshots": False, "typed_text": False,
                           "agent_sessions": False}, "window"))
        self.assertIs(saved_switch(path, "share_page_text"), True)


class TtsTokenReaderTest(unittest.TestCase):
    def test_flag_reads_the_example_token(self):
        text = (EXAMPLES / "tts-token").read_text(encoding="utf-8")
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "tts-token"
            store = MemorySecrets()
            TtsCredential(path, store).put(text.strip())
            args = parse_args(["--tts-token-file", str(path)])
            self.assertEqual(TtsCredential(args.tts_token_file, store).get(), text.strip())


if __name__ == "__main__":
    unittest.main()
