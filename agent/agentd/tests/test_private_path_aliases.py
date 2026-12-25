"""On Windows the private-file checks read a path as the system opens it: a name past the drive holding a colon is an
NTFS stream or attribute (.env::$DATA is .env itself) and private; trailing dots and spaces are dropped before names
are matched. On macOS a colon and a trailing dot are plain name characters. agentd and pi_runner.mjs share the cases."""
import json
from pathlib import Path, PurePosixPath
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

AGENTD = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(AGENTD))

from character_agent.services import workspace  # noqa: E402
from infra.platform import windows_name_alias  # noqa: E402
from sessions import danger  # noqa: E402

CASES_FILE = AGENTD / "tests/fixtures/private-path-cases.json"
CASES = json.loads(CASES_FILE.read_text(encoding="utf-8"))["cases"]
RUNNER = AGENTD / "character_agent/harness/pi_runner.mjs"
# pi_runner.mjs's checks on the shared cases and on one grep result in WORKSPACE. A static import runs this module
# right after the runner's, before the runner can see its stdin end.
PROBE = """
import fs from "node:fs";
import { windowsNameAlias, isSecretPath, redactGrepResult } from RUNNER_URL;
const cases = JSON.parse(fs.readFileSync(CASES, "utf8")).cases;
const grep = redactGrepResult({ toolName: "grep", isError: false,
  content: [{ type: "text", text: GREP }] }, WORKSPACE);
process.stdout.write(JSON.stringify({ aliases: cases.map(c => windowsNameAlias(c.path)),
  private: cases.map(c => isSecretPath(c.path)), grep: grep ?? null }));
process.exit(0);
"""
# A grep of the Workspace: a line of notes.md whose text holds another ":N: ", and a line of .env read as its stream.
GREP = "notes.md:1: see foo:5: bar\n.env::$DATA:1: KEY=1"
WINDOWS_PLAIN = ["C:\\work\\notes.txt", "D:\\a\\b.md", "\\\\?\\C:\\work\\notes.txt", "\\\\server\\share\\notes.txt"]


class PrivatePathAliasTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name).resolve()
        self.addCleanup(self.tmp.cleanup)

    def probe(self, platform):
        node = shutil.which("node")
        self.assertIsNotNone(node, "the Pi runner checks need Node")
        workspace_dir = self.root / "workspace"
        workspace_dir.mkdir(exist_ok=True)
        (workspace_dir / "notes.md").write_text("see foo:5: bar\n", encoding="utf-8")
        (workspace_dir / ".env").write_text("KEY=1\n", encoding="utf-8")
        # On macOS a file of that name; on NTFS this writes .env itself.
        (workspace_dir / ".env::$DATA").write_text("KEY=1\n", encoding="utf-8")
        script = self.root / "probe.mjs"
        script.write_text(PROBE.replace("RUNNER_URL", json.dumps(RUNNER.as_uri())).replace("CASES", json.dumps(str(CASES_FILE)))
                          .replace("WORKSPACE", json.dumps(str(workspace_dir))).replace("GREP", json.dumps(GREP)), encoding="utf-8")
        pretend = f'data:text/javascript,Object.defineProperty(process,"platform",{{value:"{platform}"}})'
        result = subprocess.run([node, "--import", pretend, str(script)], stdin=subprocess.DEVNULL, capture_output=True,
                                encoding="utf-8", timeout=60)
        self.assertEqual(result.returncode, 0, result.stderr)
        return json.loads(result.stdout)

    def test_agentd_and_pi_runner_read_the_shared_cases_alike(self):
        windows, mac = self.probe("win32"), self.probe("darwin")
        for case, node_alias, on_windows, on_mac in zip(CASES, windows["aliases"], windows["private"], mac["private"]):
            with self.subTest(case["path"]):
                self.assertEqual(windows_name_alias(case["path"]), case["alias"])
                self.assertEqual(node_alias, case["alias"])
                self.assertEqual(on_windows, case["private"]["windows"])
                self.assertEqual(on_mac, case["private"]["mac"])

    def test_pi_runner_drops_a_stream_s_grep_line_and_keeps_text_holding_line_numbers(self):
        self.assertEqual(self.probe("win32")["grep"], {"content": [{"type": "text", "text": "notes.md:1: see foo:5: bar\n\n"
                          "[Matches in private files, such as .env files and keys, were left out.]"}]})
        self.assertIsNone(self.probe("darwin")["grep"])

    def test_agentd_reads_streams_and_trailing_dots_as_windows_opens_them(self):
        with patch.object(danger, "name_alias", windows_name_alias), \
                patch.object(workspace, "name_alias", windows_name_alias):
            for case in CASES:
                if case["alias"] is None:
                    with self.subTest(case["path"]):
                        self.assertTrue(danger.secret_path(case["path"]))
                        self.assertTrue(danger.classify("Write", case["path"])["dangerous"])
                        self.assertTrue(workspace._is_env_file(PurePosixPath(case["path"])))
            for path in ("C:\\Users\\me\\.ssh.\\config", "C:\\Users\\me\\.ssh \\config"):
                self.assertTrue(danger.secret_path(path), path)
            self.assertTrue(danger.classify("Write", "C:\\repo\\.git.\\hooks\\pre-commit")["dangerous"])
            # A name of dots and spaces alone stays, so the ".." after it does not climb out of .ssh or hooks.
            for path in ("C:\\Users\\me\\.ssh\\ .\\..\\config", "C:\\Users\\me\\.ssh\\...\\..\\config"):
                self.assertTrue(danger.secret_path(path), path)
            for path in ("C:\\repo\\.git\\hooks\\ .\\..\\pre-commit", "C:\\Windows\\...\\..\\System32\\x.dll"):
                self.assertTrue(danger.classify("Write", path)["dangerous"], path)
            for name in (".env ", ".env.", "app.env. "):
                self.assertTrue(workspace._is_env_file(PurePosixPath(name)), name)
            for path in WINDOWS_PLAIN:
                with self.subTest(path):
                    self.assertFalse(danger.secret_path(path))
                    self.assertFalse(danger.classify("Write", path)["dangerous"])
                    self.assertFalse(workspace._is_env_file(PurePosixPath(path)))
            self.assertFalse(danger.classify("Write", "notes.md", cwd="\\\\?\\C:\\work")["dangerous"])

    @unittest.skipIf(sys.platform == "win32", "a colon is a name character only off Windows")
    def test_on_macos_a_colon_or_trailing_dot_stays_part_of_the_name(self):
        for path in ("/repo/notes:draft.txt", "a:b/c.txt", "/repo/.env::$DATA", "/repo/.env "):
            with self.subTest(path):
                self.assertFalse(danger.secret_path(path))
                self.assertFalse(danger.classify("Write", path)["dangerous"])
                self.assertFalse(workspace._is_env_file(PurePosixPath(path)))
        self.assertTrue(workspace._is_env_file(PurePosixPath("/repo/.env")))
        self.assertTrue(danger.secret_path("/Users/me/.ssh/config"))
