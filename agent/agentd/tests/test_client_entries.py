"""Turning External Agent Access off takes our entry, as the Features page gives it, out of other agents' settings."""
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from daemon import client_entries  # noqa: E402

JSON = '{\n  "theme": "dark", "mcpServers": {%s}, "n": 1.50 }\n'
TOML = 'model = "gpt-5"  # mine\n\n%s\n# the other one\n[mcp_servers.other]\ncommand = "o"\n'


class ClientEntriesTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name).resolve()
        self.bin = self.home / "support dir" / "bin"
        self.enterContext(patch.object(Path, "home", return_value=self.home))
        self.enterContext(patch.dict("os.environ", {"CODEX_HOME": "", "CLAUDE_CONFIG_DIR": ""}))
        self.files = client_entries.settings_files()
        for path in self.files:
            path.parent.mkdir(exist_ok=True)

    def entry(self, bin_dir=None, windows=False):
        program = str((bin_dir or self.bin) / "agentic-complex")
        return {"command": "cmd", "args": ["/c", program + ".cmd", "mcp"]} if windows else {"command": program, "args": ["mcp"]}

    def pasted(self, entry):
        """{file: (its text with the entry, without it)}, the entry in each place a user can give it."""
        own, other = f'"agentic-complex": {json.dumps(entry, indent=2)}', '"other": {"command": "}", "args": []}'
        claude, gemini, cursor, codex = self.files
        table = f"[mcp_servers.agentic-complex]\ncommand = {json.dumps(entry['command'])}\nargs = {json.dumps(entry['args'])}\n"
        return {claude: (JSON % f"\n    {other},\n    {own}\n  ", JSON % f"\n    {other}\n  "),
                gemini: (JSON % f"\n    {own},\n    {other}\n  ", JSON % f"\n    {other}\n  "),
                cursor: (JSON % f"\n    {own}\n  ", JSON % "\n  "),
                codex: (TOML % (table + "[mcp_servers.agentic-complex.env]\nA = '1'\n") + "\n[mcp_servers.agentic-complex.tools.say]\nB = '2'\n",
                        TOML % "" + "\n")}

    def after(self, texts):
        for path, text in texts.items():
            path.write_text(text, encoding="utf-8", newline="")
        client_entries.remove(self.bin)
        return {path: path.read_text(encoding="utf-8") for path in texts}

    def test_our_entry_goes_and_every_other_byte_stays(self):
        for windows in (False, True):
            for newline in ("\n", "\r\n"):
                with self.subTest(windows=windows, newline=newline):
                    pasted = {path: [text.replace("\n", newline) for text in pair] for path, pair in self.pasted(self.entry(windows=windows)).items()}
                    self.after({path: before for path, (before, _) in pasted.items()})
                    self.assertEqual({path: path.read_bytes().decode() for path in pasted}, {path: left for path, (_, left) in pasted.items()})

    def test_an_entry_of_another_installation_or_program_stays(self):
        for entry in (self.entry(self.home / "elsewhere" / "bin"), {"command": "node", "args": ["agentic-complex", "mcp"]}):
            with self.subTest(entry=entry):
                texts = {path: before for path, (before, _) in self.pasted(entry).items()}
                self.assertEqual(self.after(texts), texts)

    def test_a_file_that_cannot_be_read_or_cut_stays_as_it_was(self):
        own = json.dumps(self.entry())
        texts = dict(zip(self.files, ('{"mcpServers": {"agentic-complex": ' + own + '},}', '{ // mine\n"mcpServers": {"agentic-complex": ' + own + '}}',
                                      '["agentic-complex"]', "[mcp_servers]\nagentic-complex = { command = " + json.dumps(self.entry()["command"])
                                      + ', args = ["mcp"] }\n')))
        self.assertEqual(self.after(texts), texts)

    def test_a_linked_settings_file_stays_a_link(self):
        link, (before, left) = self.files[3], self.pasted(self.entry())[self.files[3]]
        kept = self.home / "dotfiles"
        kept.write_text(before, encoding="utf-8")
        try:
            link.symlink_to(kept)
        except OSError as error:
            self.skipTest(f"no symlinks here: {error}")
        client_entries.remove(self.bin)
        self.assertEqual((link.is_symlink(), kept.read_text(encoding="utf-8")), (True, left))


if __name__ == "__main__":
    unittest.main()
