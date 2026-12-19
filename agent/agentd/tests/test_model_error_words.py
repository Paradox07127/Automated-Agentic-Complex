"""Every code the /model/* routes can answer has a sentence the settings page shows (web/src/pages/settings/api.ts
failure()): its own reason in settings:api.reason, the shared table, or the runtime error table."""
import json
from pathlib import Path
import re
import unittest

AGENTD = Path(__file__).resolve().parents[1]
ROOT = AGENTD.parents[1]


def read(path):
    return (ROOT / path).read_text(encoding="utf-8")


def answered_codes():
    """The ModelError codes of the model modules and the secret store, the route's own codes and the turn failure
    classes /model/test answers."""
    codes = set()
    for path in [*(AGENTD / "models").glob("*.py"), AGENTD / "infra/platform/posix.py", AGENTD / "infra/platform/windows.py"]:
        text = path.read_text(encoding="utf-8")
        codes |= set(re.findall(r'ModelError\("([a-z_]*[a-z])"\)', text))
        # ModelError("invalid_" + key) for key in a literal tuple.
        for keys in re.findall(r'for key in \(([^)]*)\):\s*\n\s*if key in body:[\s\S]{0,300}?ModelError\("invalid_" \+ key\)', text):
            codes |= {"invalid_" + key for key in re.findall(r'"([a-z_]+)"', keys)}
    route = read("agent/agentd/api/settings.py").split("def _models_post", 1)[1].split("\n    def ", 1)[0]
    codes |= set(re.findall(r'"error": "([a-z_]+)"', route))
    transport = read("agent/agentd/character_agent/harness/transport.py")
    messages = transport.split("FAILURE_MESSAGES = {", 1)[1].split("}", 1)[0]
    codes |= set(re.findall(r"'([a-z_]+)':", messages)) - {"unknown"}
    return codes


def words():
    """The codes failure() finds a sentence for."""
    zh = lambda name: json.loads(read(f"protocol/i18n/zh-Hans/{name}.json"))
    api = read("web/src/pages/settings/api.ts")
    listed = set(re.findall(r"'([a-z_]+)'", api.split("const REASON = [", 1)[1].split("] as const", 1)[0]))
    reasons = set(zh("settings")["api"]["reason"]) & listed
    table = {row["code"] for row in json.loads(read("protocol/errors/errors.json"))["errors"]}
    domain = set(zh("domain")["errorText"]["code"])
    runtime = set(re.findall(r"^  ([a-z_]+): err\(", read("web/src/domain/runtimeError.ts"), re.M))
    return reasons | table | domain | runtime


class ModelErrorWordsTest(unittest.TestCase):
    def test_every_model_route_code_has_a_sentence(self):
        codes = answered_codes()
        self.assertIn("missing_api_key", codes)
        self.assertIn("invalid_api_key", codes)
        self.assertEqual(sorted(codes - words()), [])


if __name__ == "__main__":
    unittest.main()
