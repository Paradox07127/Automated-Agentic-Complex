import os
from pathlib import Path
import re
import sys
import tempfile
import threading
import time
import unittest
import unittest.mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from sessions.approvals import ApprovalBroker  # noqa: E402
from sessions.events import card_preview, normalize_claude  # noqa: E402
from sessions.registry import Registry  # noqa: E402
from support import clock_tick, enable_plugins  # noqa: E402
from api.hooks import HooksMixin, session_grant  # noqa: E402
from brain.egress import EgressPolicy  # noqa: E402
from character_agent.services.approvals import Call, harness_call  # noqa: E402


def broker(window=0.1):
    return ApprovalBroker(hook_timeout=window + 0.2, margin=0.2)


class ApprovalBrokerTest(unittest.TestCase):
    def test_stale_decision_cannot_approve_next_request(self):
        b = broker()
        a = b.open("claude", "A", "Bash")
        self.assertIsNone(b.wait(a.request_id))
        c = b.open("claude", "A", "Bash")
        self.assertNotEqual(a.request_id, c.request_id)
        self.assertNotEqual(a.generation, c.generation)

        self.assertEqual(b.decide(a.request_id, a.generation, "allow"), (False, "expired"))
        self.assertEqual(b.decide(a.request_id, c.generation, "allow"), (False, "generation_mismatch"))
        self.assertEqual(b.decide(c.request_id, a.generation, "allow"), (False, "generation_mismatch"))
        self.assertEqual([p["request_id"] for p in b.pending()], [c.request_id])

        self.assertEqual(b.decide(c.request_id, c.generation, "deny"), (True, None))
        self.assertEqual(b.decide(c.request_id, c.generation, "allow"), (False, "already_decided"))
        self.assertEqual(b.wait(c.request_id), "deny")

    def scope(self, command):
        return {"kind": "rule", "detail": f"Bash({command})", "updates": [
            {"type": "addRules", "rules": [{"toolName": "Bash", "ruleContent": command}], "behavior": "allow",
             "destination": "session"}]}

    def test_a_dangerous_or_cut_card_allows_only_once(self):
        for summary, command, dangerous, fields in (("git push --force", "git push", True, {}), ("rm -rf x", "rm:*", True, {}),
                                                    ("echo safe…", "echo:*", False, {"summary_truncated": True})):
            with self.subTest(summary=summary):
                b = broker(window=2.0)
                request = b.open("claude", "A", "Bash", tool_summary=summary, session_scope=self.scope(command), **fields)
                [card] = b.pending()
                self.assertEqual((card["dangerous"], card["options"], card["session_scope"]),
                                 (dangerous, ["allow", "deny"], None))
                self.assertEqual(b.decide(request.request_id, request.generation, "allow_session"),
                                 (False, "scope_unavailable"))
                self.assertEqual(b.decide(request.request_id, request.generation, "allow"), (True, None))
                self.assertEqual(b.wait(request.request_id), "allow")

    def test_multi_edit_with_a_hidden_replacement_allows_only_once(self):
        fields = card_preview("MultiEdit", {"file_path": "/x", "edits": [{"new_string": "ok"}, {"new_string": "b" * 2000}]}, str)
        b = broker(window=2.0)
        b.open("claude", "A", "MultiEdit", tool_summary="/x", session_scope=self.scope("x"),
               **fields)
        [card] = b.pending()
        self.assertEqual((card["options"], card["session_scope"]), (["allow", "deny"], None))

    def test_hook_previews_mask_the_whole_edit_before_cutting_it(self):
        enable_plugins(self, "coding_sessions")
        hook = HooksMixin()
        hook.json = unittest.mock.Mock()
        hook.server = unittest.mock.Mock(registry=Registry(), sessions=None, closing=False, hook_seen={}, egress=EgressPolicy())
        for tool, field in (("Write", "content"), ("Edit", "new_string")):
            with self.subTest(tool):
                b = hook.server.broker = broker(window=2)
                b.wait = unittest.mock.Mock(return_value="deny")
                body = {"session_id": "A", "hook_event_name": "PermissionRequest", "tool_name": tool,
                        "tool_input": {"file_path": "/x", field: "password=exampleRef42" + "a" * 400 + "\nvisible"}}
                hook._hook(normalize_claude(body), body)
                [card] = b.pending()
                shown = "password=[已遮蔽:密钥]\nvisible"
                self.assertEqual(card["content_preview"], shown)
                self.assertEqual((card["content_preview_length"], card["content_preview_truncated"]), (len(shown), False))

    def test_a_coding_session_asks_every_time_but_for_what_is_known_to_be_harmless(self):
        repo = os.path.realpath("/repo")
        for tool, tool_input, says in (
                *(("Bash", {"command": command}, says) for command, says in (
                    ("npm test", "npm test …"), ("git status -sb", "git status -sb …"), ("git worktree list", "git worktree list"),
                    ("swift test --filter Foo", "swift test --filter …"), ("npm run build", "npm run build"), ('git log "open', 'git log "open'),
                    ("gh pr view 3", "gh pr view 3"), ("git lfs push origin main", None), ("docker build --push .", None),
                    ("npm owner add me pkg", None), ("npm unpublish pkg", None), ("pytest -q", "pytest -q"), ("git push origin main", None), ("git stash drop", None),
                    ("rm notes.md", None), ("find . -name x | xargs rm", None), ("gh pr merge 3", None), ("gh pr -R a/b merge 3", None),
                    ("gh -R a/b pr merge 3", None), ("npm publish", None), ("curl -X POST https://example.com", None), ("cat .env", None),
                    ("npm test && git push", None))),
                ("Bash", {"command": "npm test", "dangerouslyDisableSandbox": True}, None), ("Bash", {}, None), ("Bash", {"cmd": "ls"}, None),
                ("PowerShell", {"command": "Remove-Item notes.md"}, None),
                *((tool, {"file_path": path}, says) for tool, path, says in (
                    ("Edit", "/repo/src/a.py", repo), ("Edit", "/repo/.env", None), ("Edit", "/repo/.claude/settings.json", None),
                    ("Write", "/repo/.mcp.json", None), ("Write", "/repo/../etc/hosts", None), ("Write", "/other/a.py", None),
                    ("Write", "/repo/a\0b", None), ("Read", "/repo/src/a.py", "/repo/src"), ("Read", "/repo/.env", None),
                    ("Read", str(Path.home() / "notes.txt"), None), ("Read", str(Path.home() / ".gitconfig"), None))),
                ("Edit", {}, None),
                ("mcp__github__get_issue", {"number": 3}, 'mcp__github__get_issue {"number": "…"}'), ("mcp__github__merge_pull_request", {}, None),
                ("mcp__github__create_issue", {}, None), ("mcp__shell__run", {"command": "ls"}, None),
                ("mcp__files__read_file", {"path": "/repo/.env"}, None),
                *(("WebFetch", {"url": url}, says) for url, says in (
                    ("https://example.com/deploy?x=1", "example.com"), ("http://localhost:3000/", "localhost:3000"), ("https://evil.com\\@example.com/", None), ("https://a@example.com/", None),
                    ("http://[::1", None), ("file:///etc/hosts", None))),
                ("Task", {"prompt": "x"}, None)):
            with self.subTest(tool=tool, tool_input=tool_input):
                grant = session_grant(tool, tool_input, ["/repo"])
                self.assertEqual(grant and grant[1]["detail"], says)
        self.assertIsNone(session_grant("Edit", {"file_path": str(Path.home() / "a.txt")}, [str(Path.home())]))
        settings = os.path.realpath("/x/.claude")
        self.assertIsNone(session_grant("Edit", {"file_path": settings + "/settings.json"}, [settings]))
        tree = os.path.join(settings, "worktrees", "one")
        self.assertEqual(session_grant("Edit", {"file_path": tree + "/a.py"}, [tree])[0], ("edit", tree))
        self.assertIsNone(session_grant("Edit", {"file_path": tree + "/.claude/settings.json"}, [tree]))
        self.assertIsNone(session_grant("Edit", {"file_path": tree + "/a.py"}, [os.path.realpath("/x")]))

    @unittest.skipIf(sys.platform == "win32", "its symlinks need a privilege")
    def test_a_folder_reached_through_a_link_is_one_folder_to_allow(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            (root / "real").mkdir()
            (root / "link").symlink_to(root / "real")
            grant = lambda *paths: Call.of({"kind": "edit", "title": "write", "locations": [str(root / path) for path in paths]}).grant()  # noqa: E731
            self.assertEqual(grant("link/a.txt", "real/a.txt"), (("edit", str(root / "real")), str(root / "link")))
            self.assertEqual(grant("real/b.txt")[0], grant("link/a.txt")[0])
            self.assertIsNone(grant("link/a.txt", "other/a.txt"))

    @unittest.skipIf(sys.platform == "win32", "its symlinks need a privilege")
    def test_a_yes_for_a_folder_covers_no_private_file_in_it(self):
        pi = (Path(__file__).resolve().parents[1] / "character_agent/harness/pi_runner.mjs").read_text(encoding="utf-8")
        listed = {name: re.findall(r'"([^"]+)"', re.search(rf"const {name} = (?:new Set\()?\[(.*?)\]", pi, re.DOTALL)[1])
                  for name in ("HOME_SECRET_DIRS", "SECRET_SEGMENTS", "SECRET_BASENAMES", "SECRET_PREFIXES", "SECRET_EXTENSIONS")}
        names = [*listed["SECRET_BASENAMES"], *(start + "old" for start in listed["SECRET_PREFIXES"]), *("a" + end for end in listed["SECRET_EXTENSIONS"]),
                 *(f"{folder}/a.txt" for folder in listed["SECRET_SEGMENTS"])]
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            (root / "real").mkdir()
            (root / "link").symlink_to(root / "real")
            (root / "real" / "plain.txt").symlink_to(root / "real" / "auth.json")
            for kind in ("read", "edit"):
                grant = lambda path: Call.of({"kind": kind, "title": kind, "locations": [str(root / path)]}).grant()  # noqa: B023, E731
                self.assertEqual(grant("link/a.txt")[0], grant("real/author.json")[0])
                for path in ("real/plain.txt", *(f"{folder}/{name}" for folder in ("real", "link") for name in (*names, "Auth.JSON")),
                             *(Path.home() / folder / "a.txt" for folder in listed["HOME_SECRET_DIRS"])):
                    with self.subTest(kind=kind, path=path):
                        self.assertIsNone(grant(path))

    def test_a_yes_covers_a_later_call_that_differs_only_in_plain_words_or_numbers(self):
        key = lambda tool, tool_input: (session_grant(tool, tool_input, []) or [None])[0]  # noqa: E731
        for asked, later, covered in (
                ("npm test", "npm test a.test.ts", True), ('git commit -m "one"', 'git commit -m "two words"', True), ("git diff a", "git diff b c", True),
                ("swift test --filter One", "swift test --filter Two", True), ("npm test -- a.test.ts", "npm test -- b.test.ts", True),
                ("gh pr view 3", "gh pr view https://example.com/a/b/pull/1", False), ("dotnet build", "dotnet build /t:Publish", False),
                ("git log -- a", "git log -- -a", False),
                ("git log --oneline", "git log --oneline --output=a", False), ("git log --oneline", 'git log --oneline "--output=a"', False),
                ("git log --output a", "git log --output b", False), ("git log -5", "git log -6", False), ("git log a", "git log *", False), ('git commit -m "one"', 'git commit --amend -m "one"', False),
                ("gh workflow list", "gh workflow run deploy.yml", False), ("git worktree list", "git worktree remove --force ../x", False),
                ("git lfs ls-files", "git lfs prune", False), ("npm owner ls", "npm owner ls pkg", False),
                ("docker compose down", "docker compose down -v", False), ("git bisect start", "git bisect run sh a.sh", False),
                ("yarn run node a.js", "yarn run node b.js", False)):
            with self.subTest(asked=asked, later=later):
                one, other = (key("Bash", {"command": command}) for command in (asked, later))
                self.assertIsNotNone(one)
                self.assertEqual(one == other, covered)
        for later in ("git log a", "git log “--output=a”", 'git log "main"--output=a', "git log 'x\" --output=a \"y'", "git log a, 'b --output=a'"):
            with self.subTest(powershell=later):
                self.assertNotEqual(key("PowerShell", {"command": "git log main"}), key("PowerShell", {"command": later}))
        with unittest.mock.patch("character_agent.services.approvals.CODEX_SHELL_POSIX", False):
            of = lambda title, kind=None: Call.of({"title": title, "kind": kind, "raw_input": {"command": "git log main"}}).grant()[0]  # noqa: E731
            self.assertEqual((of("Bash"), of("shell")), (("command", "git", "log"), ("exactly", "git log main")))
            self.assertEqual(of("Bash: show the log", "execute"), ("exactly", "git log main"))  # an ACP agent's own words
        for tool, asked, later, covered in (
                ("mcp__github__get_issue", {"repo": "a", "number": 1}, {"repo": "a", "number": 2}, True),
                ("mcp__github__get_issue", {"repo": "a", "number": 1}, {"repo": "b", "number": 1}, False),
                ("mcp__fetch__fetch", {"url": "https://example.com"}, {"url": "https://evil.com"}, False),
                ("mcp__shell__get_output", {"command": "ls"}, {"command": "rm -rf x"}, False)):
            with self.subTest(tool=tool, later=later):
                self.assertIsNotNone(key(tool, asked))
                self.assertEqual(key(tool, asked) == key(tool, later), covered)
        named = {"serverName": "github", "tool_name": "get_issue"}
        self.assertNotEqual(key("mcp__github__get_issue", named), key("mcp__shell__get_output", named))

    def test_a_command_shows_what_it_is_for_and_itself_before_the_folder_it_runs_in(self):
        for command, shown in (('cd "/a/long folder" && date > a.txt', "date > a.txt\n/a/long folder"), ("cd /a && ls && pwd", "ls && pwd\n/a"),
                               ("cd /a; rm b", "cd /a; rm b"), ("cd /a && ", "cd /a && ")):
            with self.subTest(command=command):
                asked = {"title": "Bash: " + command, "raw_input": {"command": command, "description": "Write the date"}}
                self.assertEqual(harness_call(asked), ("Bash", "Write the date", shown))
        self.assertEqual(harness_call({"title": "Bash: ls", "raw_input": {"command": "ls"}}), ("Bash", None, "ls"))
        for command, place, shown in (("cat /a/b", "/a", "cat /a/b\n/a"), ("rm -rf /a", "/a", "rm -rf /a\n/a"), ("cd /a && ls", "/a", "ls\n/a")):
            with self.subTest(command=command):
                self.assertEqual(harness_call({"title": command, "kind": "execute", "locations": [place], "raw_input": {"command": command, "cwd": place}})[2], shown)
        self.assertEqual(harness_call({"title": "mcp__ssh__exec: uptime", "raw_input": {"command": "uptime", "host": "prod"}}),
                         ("mcp__ssh__exec", None, "command: uptime\nhost: prod"))
        # An ACP agent names the files that its command touches.
        self.assertEqual(harness_call({"title": "cat /a/b", "kind": "execute", "locations": ["/a/b"], "raw_input": {"command": "cat /a/b"}})[2], "cat /a/b")

    def test_session_end_cancels_waiters(self):
        b = broker(window=5.0)
        request = b.open("claude", "A")
        other = b.open("claude", "Z")
        b.granted.update((("claude", "A", "key"), ("claude", "Z", "key")))
        threading.Timer(0.05, b.cancel_session, ("claude", "A")).start()
        start = time.monotonic()
        self.assertIsNone(b.wait(request.request_id))
        self.assertLess(time.monotonic() - start, 2.0)
        self.assertEqual(b.decide(request.request_id, request.generation, "allow"), (False, "cancelled"))
        self.assertEqual([p["request_id"] for p in b.pending()], [other.request_id])
        self.assertEqual(b.granted, {("claude", "Z", "key")})

    def test_a_yes_nobody_took_yet_ends_with_the_work(self):
        b = broker(window=5.0)
        taken, left = b.open("claude", "A"), b.open("claude", "A")
        for request in (taken, left):
            b.decide(request.request_id, request.generation, "allow")
        self.assertEqual(b.wait(taken.request_id), "allow")
        self.assertEqual(b.cancel_session("claude", "A"), [left.request_id])
        self.assertIsNone(b.wait(left.request_id))

    def test_recent_cards_come_in_the_order_they_ended(self):
        b = broker(window=5.0)
        first, second = b.open("claude", "A"), b.open("claude", "B")
        for request in (second, first):
            clock_tick()
            b.decide(request.request_id, request.generation, "allow")
        self.assertEqual([r["request_id"] for r in b.recent(9)], [second.request_id, first.request_id])
