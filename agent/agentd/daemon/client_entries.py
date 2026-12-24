"""The agentic-complex server in the user settings of other agents, where the user pasted the text of the Features page."""
from itertools import pairwise
import json
import logging
import os
from pathlib import Path
import re
import tomllib

from fsutil import atomic_write_text

LOG = logging.getLogger(__name__)
NAME = "agentic-complex"
OWN_TABLE = re.compile(rf'^[ \t]*\[\s*mcp_servers\s*\.\s*(?:{NAME}|"{NAME}")\s*[\].]', re.M)
TABLE = re.compile(r"^[ \t]*\[", re.M)
SPACE = re.compile(r"[ \t\r\n]*")


def settings_files():
    home = Path.home()
    return (Path(os.environ.get("CLAUDE_CONFIG_DIR") or home) / ".claude.json", home / ".gemini/settings.json", home / ".cursor/mcp.json",
            Path(os.environ.get("CODEX_HOME") or home / ".codex") / "config.toml")


def remove(bin_dir):
    """Takes the entry that runs the launcher in bin_dir out of each file; a file that cannot be read or cut cleanly stays."""
    for path in settings_files():
        try:
            if _remove(path, bin_dir):
                LOG.info("removed the %s MCP server from %s because external access is off", NAME, path)
        except FileNotFoundError:
            pass
        except (ValueError, OSError) as error:
            LOG.info("left the %s MCP server in %s: %s", NAME, path, error)


def _remove(path, bin_dir):
    file = path.resolve()  # a link to the user's dotfiles stays one
    original = file.read_bytes()
    if NAME.encode() not in original:
        return False
    text = original.decode("utf-8")
    parse, key, cut = (tomllib.loads, "mcp_servers", _cut_toml) if path.suffix == ".toml" else (json.loads, "mcpServers", _cut_json)
    data = parse(text)
    try:
        entry = data[key][NAME]
        words = [entry["command"], *entry["args"]]
        if not any(Path(word).parent == bin_dir and Path(word).stem == NAME for word in words):
            return False
    except (KeyError, TypeError):
        return False
    new = cut(text)
    left = parse(new)
    if NAME in left.get(key, {}) or _others(left, key) != _others(data, key):
        raise ValueError("it cannot be cut out without changing another setting")
    if file.read_bytes() != original:
        raise ValueError("the file changed meanwhile")
    atomic_write_text(file, new, mode=file.stat().st_mode & 0o777)
    return True


def _others(data, key):
    return {**data, key: {name: server for name, server in data.get(key, {}).items() if name != NAME}}


def _members(text, at):
    """(key, start, start of the value, end) of each member of the object at `at`, in text that is JSON."""
    decode, skip = json.JSONDecoder().raw_decode, lambda i: SPACE.match(text, i).end()
    i = skip(at + 1)
    while text[i] != "}":
        start = i
        key, i = decode(text, i)
        value = skip(skip(i) + 1)
        _, end = decode(text, value)
        yield key, start, value, end
        i = skip(end)
        if text[i] == ",":
            i = skip(i + 1)


def _cut_json(text):
    [at] = [value for key, _, value, _ in _members(text, text.index("{")) if key == "mcpServers"]
    members = list(_members(text, at))
    [i] = [i for i, member in enumerate(members) if member[0] == NAME]
    if i:
        start, end = members[i - 1][3], members[i][3]
    else:
        start, end = (members[0][1], members[1][1]) if members[1:] else (at + 1, members[0][3])
    return text[:start] + text[end:]


def _cut_toml(text):
    starts = [table.start() for table in TABLE.finditer(text)]
    for start, end in reversed([*pairwise([*starts, len(text)])]):
        if OWN_TABLE.match(text, start):
            lines = text[start:end].splitlines(keepends=True)
            while not lines[-1].strip() or lines[-1].lstrip().startswith("#"):  # what stands between it and the next table
                lines.pop()
            text = text[:start] + text[start + len("".join(lines)):]
    return text
