"""C10: agentd writes blacklist.json with the example's keys and JSON types, and reads the example privacy config and
TTS token, with the keys and defaults of settings.ts."""
import ast
import json
from pathlib import Path
import re
import sys
import tempfile
import unittest

AGENTD = Path(__file__).resolve().parents[1]
ROOT = AGENTD.parents[1]
EXAMPLES = ROOT / "protocol/C10-shared-files/examples"
MATCHES = ROOT / "protocol/C10-shared-files/fixtures/blacklist-matches.json"
SETTINGS = ROOT / "app/electron/src/common/settings.ts"
sys.path.insert(0, str(AGENTD))

from daemon.main import parse_args  # noqa: E402
from infra.secrets import MemorySecrets
from voice.credential import TtsCredential  # noqa: E402
from observation.blacklist import Blacklist  # noqa: E402
from observation.privacy import saved_consent, saved_switch  # noqa: E402


def shape(value):
    return {key: type(item) for key, item in value.items()}


def shell_defaults():
    """settings.ts: key -> the default of its first toggle or dropdown item."""
    text = SETTINGS.read_text(encoding="utf-8")
    rows = [(key, value == "true") for key, value in re.findall(r"\btoggle\('(\w+)', '[^']*', (true|false)\b", text)]
    rows += re.findall(r"\bdropdown\('(\w+)', '[^']*', \[.*\], '([^']*)'", text)
    found = {}
    for key, value in rows:
        found.setdefault(key, value)
    return found


def agentd_defaults():
    """config.json key -> the defaults agentd reads it with: each saved_switch or saved_value call outside the tests,
    and what saved_consent gives on a file without the key."""
    found = {}
    for source in AGENTD.rglob("*.py"):
        if "tests" in source.relative_to(AGENTD).parts:
            continue
        for node in ast.walk(ast.parse(source.read_text(encoding="utf-8"))):
            if isinstance(node, ast.Call) and getattr(node.func, "id", None) in ("saved_switch", "saved_value") \
                    and isinstance(node.args[1], ast.Constant):
                default = [*node.args[2:], *(k.value for k in node.keywords if k.arg == "default")]
                found.setdefault(node.args[1].value, set()).add(ast.literal_eval(default[0]) if default else False)
    with tempfile.TemporaryDirectory() as tmp:
        path = Path(tmp) / "config.json"
        path.write_text("{}", encoding="utf-8")
        capabilities = dict.fromkeys(("window_text", "page_text", "screenshots", "typed_text", "agent_sessions"), True)
        permissions, level = saved_consent(path, capabilities)
    for kind, on in permissions.items():
        found.setdefault(f"share_{kind}", set()).add(on)
    found.setdefault("screen_context_level", set()).add(level)
    return found


class BlacklistWriterTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.path = Path(self.tmp.name) / "blacklist.json"
        self.example = json.loads((EXAMPLES / "blacklist.json").read_text(encoding="utf-8"))

    def test_new_file_matches_the_example(self):
        Blacklist(self.path)
        written = json.loads(self.path.read_text(encoding="utf-8"))
        self.assertEqual(shape(written), shape(self.example))
        self.assertEqual(shape(written["allow"]), shape(self.example["allow"]))
        self.assertEqual(written["schema"], 1)
        self.assertEqual(written["mode"], "deny")

    def test_a_rewrite_adds_schema_to_a_file_without_it(self):
        self.path.write_text(json.dumps({k: v for k, v in self.example.items() if k != "schema"}), encoding="utf-8")
        Blacklist(self.path).add("domains", "x.com")
        written = json.loads(self.path.read_text(encoding="utf-8"))
        self.assertEqual(shape(written), shape(self.example))
        self.assertEqual(written["schema"], 1)


class BlacklistMatchTest(unittest.TestCase):
    def test_the_shared_cases(self):
        """The cases the shell's attention hides() runs too."""
        with tempfile.TemporaryDirectory() as tmp:
            for case in json.loads(MATCHES.read_text(encoding="utf-8"))["cases"]:
                with self.subTest(case["name"]):
                    path = Path(tmp) / "blacklist.json"
                    path.write_text(json.dumps(case["rules"]), encoding="utf-8")
                    self.assertEqual(Blacklist(path).hides(case["window"]), case["hidden"])


class PrivacyReaderTest(unittest.TestCase):
    def test_reads_the_example(self):
        path = EXAMPLES / "privacy-config.json"
        capabilities = dict.fromkeys(("window_text", "page_text", "screenshots", "typed_text", "agent_sessions"), True)
        self.assertEqual(saved_consent(path, capabilities),
                         ({"window_text": True, "page_text": True, "screenshots": False, "typed_text": False,
                           "agent_sessions": False}, "window"))
        self.assertIs(saved_switch(path, "share_page_text"), True)

    def test_agentd_reads_the_example_keys_with_the_settings_table_defaults(self):
        agentd = agentd_defaults()
        self.assertEqual(set(agentd), set(json.loads((EXAMPLES / "privacy-config.json").read_text(encoding="utf-8"))))
        shell = shell_defaults()
        self.assertEqual(agentd, {key: {shell.get(key)} for key in agentd})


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
