"""The one table of dangerous actions. It marks an approval card and says when to look twice at a call; nothing here blocks
a command. The patterns search the whole text, so a command that only mentions such words is marked too."""
import os
import posixpath
import re

from infra.platform import name_alias

COMMAND_TOOLS = {"Bash", "command", "commandExecution", "shell"}
FILE_TOOLS = {"Write", "Edit", "MultiEdit", "NotebookEdit", "fileChange"}
_REST = r"[^\n;|&]*"  # the rest of one simple command
_END = r"(?=[\s\"')]|$)"
_DELETERS = r"(?<![\w-])(?:rm|rmdir|rd|ri|del|erase|remove-item)(?:\.exe)?(?=\s)"
_GIT = r"(?<![\w-])git\s+(?:-[cC]\s+(?:\"[^\"]*\"|'[^']*'|\S+)\s+|-\S+\s+)*"
# (rule, pattern): the first that matches names the rule on the card.
TABLE = tuple((rule, re.compile(pattern)) for rule, pattern in (
    ("sudo", r"(?<![\w.-])(?:sudo|doas)\s"),
    ("find_delete", rf"(?<![\w-])find\s{_REST}\s(?:-delete\b|-(?:exec|ok)(?:dir)?\s+(?:\S*/)?rm\b)"),
    ("rm_recursive", rf"(?i){_DELETERS}{_REST}\s(?:-[dfivwx]*r[dfirvwx]*|-r(?:ec?|ecur?|ecurse?)|--recursive|(?:/[a-z])*/s(?:/[a-z])*){_END}"),
    ("git_force_push", rf"{_GIT}push\b{_REST}\s(?:-[a-zA-Z]*f[a-zA-Z]*{_END}|--force|--mirror|\+\S)"),
    ("git_discard", rf"{_GIT}(?:reset\s{_REST}--hard|clean\s{_REST}(?<=\s)(?:-[a-zA-Z]*f|--force)|branch\s{_REST}(?<=\s)-[a-zA-Z]*D)"),
    # Only the index: --staged is an unquoted word before any "--", and no word asks for the working tree.
    ("git_discard", rf"{_GIT}restore\s++(?!(?=(?:(?!--\s|#)[^\s;|&\"'\\]+[ \t]+)*?(?:--staged{_END}|-[^\W_s]*S))"
                    rf"(?!{_REST}(?<=[\s\"'\\])(?:--w|-[^\W_s]*W)))"),
    ("git_discard", rf"{_GIT}(?:checkout|switch)\s{_REST}(?<=\s)(?:-[a-zA-Z]*f|--force|--discard-changes){_END}"),
    ("git_discard", rf"{_GIT}checkout\s(?!{_REST}(?<=\s)(?:-b|-B|--orphan)\s){_REST}"
                    rf"(?<=\s)(?:--{_END}|\.\.?{_END}|\.{{0,2}}/|:|\S*\*|[^\s;|&-]\S*[ \t]+(?!\d?>)[^\s;|&#-])"),
    ("pipe_to_shell", r"(?<![\w-])(?:curl|wget)\s[^\n;]*(?:\\\n[^\n;]*)*(?<!\|)\|(?!\|)&?\s*(?:(?:env|command|nohup|time|\w+=\S*)\s+)*(?:\S*/)?(?:ba|z|da|fi)?sh\b"),
    ("recursive_permissions", rf"(?<![\w-])(?:chmod|chown|chgrp)\s{_REST}(?<=\s)(?:-[a-zA-Z]*R|--recursive)"),
    ("disk", rf"(?i)(?<![\w-])(?:dd\s{_REST}\bof=/dev/|diskutil\s+(?:erase|zero|partition|secureErase)|mkfs|newfs|format-volume|clear-disk"
             rf"|format(?:\.com|\.exe)?\s{_REST}(?<=\s)[a-z]:{_END})"),
    ("unparsable", rf"(?i)(?<![\w-])(?:(?:powershell|pwsh)(?:\.exe)?\s{_REST}(?<=\s)(?:[-/]e(?:c|nc\w*)?\s|[-/]c\w*\s+\"[^'\"]*'[^'\"]*\")"
                   r"|(?:eval|iex|invoke-expression)\s)"),
))
# What else may not be taken back or reaches others: too common to mark on a card, so only looked at twice.
_VERBS = ("delete|remove|destroy|drop|purge|prune|trash|truncate|shred|unlink|send|post|publish|submit|upload|push|deploy|release|reply"
          "|pay|buy|purchase|order|transfer|subscribe|unsubscribe|revoke")
_WRAPPERS = r"(?:(?:\w+=\S*|env|command|nohup|time|timeout[ \t]+\S+|xargs)[ \t]+(?:-\S+[ \t]+)*)*"
_PROGRAM = rf"(?:^|[\n;|&(`]|\s-\w*c\s+[\"']|-exec(?:dir)?\s)[ \t]*{_WRAPPERS}(?:[^\s;|&]*/)?"
_WORD = r"(?!-)[^\s;|&]+[ \t]+"
# A verb counts as the program, or as its subcommand right behind a plain word: `kubectl -n a delete`, not `swift build -c release`.
_GRAVE_COMMAND = re.compile(
    rf"{_PROGRAM}(?:(?:{_VERBS})(?:\.\w+)?(?=[\s\"');|&]|$)|(?:mailx?|mutt|sendmail|osascript|scp|sftp|dropdb)\s|(?i:(?:remove|send|publish)-[a-z])"
    rf"|(?!(?:cat|cd|ls|rg|[ef]?grep|sed|awk|echo|printf|find|fd|head|tail|less|mkdir|touch|cp|mv|git|dir|type)\s)"
    rf"{_WORD}(?:(?:[^\s;|&]+[ \t]+){{0,3}}{_WORD})?(?:[\w-]+:)*(?:{_VERBS})(?:-\w+)*(?=[\s\"');|&]|$))"
    rf"|{_DELETERS}|{_GIT}(?:push|send-email|stash\s+(?:drop|clear))\b|(?<![\w-])(?:"
    rf"gh\s+(?:\w+\s+(?:create|comment|close|edit|merge|review)|api\s{_REST}(?<=\s)(?:-[XfF]|--(?:method|field|raw-field|input)))\b"
    rf"|security\s+(?:find|dump|export)|rsync\s{_REST}(?<=\s)[\w.@-]+:"
    rf"|curl\s{_REST}(?<=\s)(?:-[a-zA-Z]*(?:[dFT]|X(?!\s*(?:GET|HEAD)\b))|--(?:data|json|form|upload-file|request))"
    rf"|wget\s{_REST}(?<=\s)--(?:post|body|method)|(?i:(?:invoke-(?:webrequest|restmethod)|iwr|irm)\s{_REST}(?<=\s)-(?:method\s+(?!get)|body|infile)))"
    r"|(?i:\b(?:drop\s+(?:table|database|schema|view|index)|delete\s+from|truncate\s+table)\b)"
    r"|\brmtree\s*\(|\.(?:remove|unlink|rmdir|rm|rmSync|unlinkSync|post|put|delete|sendmail|send_message)\(")
_GRAVE_NAME = re.compile(rf"(?i)(?<![a-z])(?:{_VERBS}|merge|erase|checkout|tweet)(?![a-z])")
# "mcp__server__tool" or "server tool", where the tool may lead with its server's name. A query may be SQL that deletes.
_READ_NAME = re.compile(r"(?i)(?:mcp__)?+(.+?)(?:__| )(?:\1_)?(?:list|get|search|read|fetch|find|lookup|describe|show|view|count)(?![a-z])(?!.*_(?:and|or)_)")
_SECRET = re.compile(
    r"(?i)(?:^|[\s\"'=/\\])(?:\.ssh|\.gnupg|\.aws|\.kube|\.azure|\.docker|\.config[/\\]gcloud|keychains|launchagents|launchdaemons"
    r"|\.env|\.(?:zsh|bash)rc|\.zprofile|\.zshenv|\.(?:bash_)?profile|\.netrc|\.npmrc|\.pypirc|\.git-credentials|\.?credentials|secrets|id_(?:rsa|dsa|ecdsa|ed25519)|authorized_keys)(?=[\s\"'./\\]|$)"
    r"|\.(?:pem|key|p12|pfx|jks|keystore|kdbx|ppk)(?=[\s\"']|$)")
SYSTEM_DIRS = ("/etc/", "/system/", "/usr/", "/bin/", "/sbin/", "/library/", "/private/etc/")  # casefolded
# a path without a drive is on the drive of the cwd, which may be the system one
_WIN_SYSTEM_DIRS_RE = re.compile(r"^(?:[a-z]:)?/(?:windows|program files|program files \(x86\)|programdata)/")
RC_FILES = {".zshrc", ".zprofile", ".zshenv", ".bashrc", ".bash_profile", ".profile"}
_HOME_SECRETS = (".ssh", ".gnupg", ".aws", ".kube", ".azure", ".docker", ".config/gcloud",
                 "library/keychains", "library/launchagents", "library/launchdaemons",
                 "appdata/roaming/gcloud", "appdata/roaming/gnupg")
_SYSTEM_SECRETS = ("/library/launchagents/", "/library/launchdaemons/", "/library/keychains/",
                   "/system/library/launchagents/", "/system/library/launchdaemons/", "/system/library/keychains/")
_HOME_ROOT_RE = re.compile(r"^(?:/users/[^/]+|/home/[^/]+|/root|[a-z]:/users/[^/]+)/")
_WIN_SYSTEM_RE = re.compile(r"^[a-z]:/programdata/ssh/")


def _norm(path):
    """/ separators, no repeated slashes or dot segments, casefolded as on the default macOS and Windows volumes."""
    return posixpath.normpath(re.sub(r"/+", "/", path.replace("\\", "/"))).casefold()


def secret_path(path):
    alias = name_alias(path)
    if alias is None:
        return True
    norm = _norm(os.path.expanduser(alias)) + "/"
    if norm.startswith(_SYSTEM_SECRETS) or _WIN_SYSTEM_RE.match(norm):
        return True
    other = _HOME_ROOT_RE.match(norm)
    return any(norm.startswith(f"{home}{entry}/") for home in (_norm(os.path.expanduser("~")) + "/", other and other[0])
               if home for entry in _HOME_SECRETS)


def classify(tool_name, summary, cwd=None):
    rule = None
    if isinstance(summary, str) and summary:
        if tool_name in COMMAND_TOOLS:
            rule = next((rule for rule, pattern in TABLE if pattern.search(summary)), None)
        elif tool_name in FILE_TOOLS:
            rule = _path(summary, cwd)
    return {"dangerous": rule is not None, "rule": rule}


def _words(name):
    return re.sub(r"(?<=[a-z])(?=[A-Z])", "_", name)


def secret(text):
    """Whether a text names a file or folder that may hold a secret."""
    return _SECRET.search(text) is not None


def grave_command(command):
    """Whether a command may delete, send, publish, pay or touch a secret."""
    return _GRAVE_COMMAND.search(command) is not None or secret(command)


def grave_name(name):
    """The same of a tool's name or title."""
    return _GRAVE_NAME.search(_words(name)) is not None or secret(name)


def grave_call(tool, texts):
    """The same of a coding session's call. texts: the paths of a file tool, else the command or what the card shows."""
    if tool in FILE_TOOLS or tool == "Read":
        return any(map(private, texts))
    return grave_name(tool or "") or any(map(grave_command, texts))


def reads(name):
    """Whether the name of an MCP server's tool says that it only reads."""
    return _READ_NAME.match(_words(name)) is not None


def private(path):
    """Whether a file may hold a secret, by its name or its place."""
    return secret_path(path) or secret(path)


def _path(path, cwd):
    alias = name_alias(path)
    if alias is None:
        return "sensitive_path"
    path = os.path.expanduser(alias).replace("\\", "/")
    # \\?\C:\x and \\.\C:\x are C:\x, and \\?\UNC\server\share is \\server\share
    path = re.sub(r"^//[?.]/(unc/)?", lambda m: "//" if m[1] else "", path, flags=re.I)
    if cwd and not path.startswith("/") and not re.match(r"[A-Za-z]:/", path):
        path = cwd.replace("\\", "/") + "/" + path
    path = _norm(path)
    if (path + "/").startswith(SYSTEM_DIRS) or _WIN_SYSTEM_DIRS_RE.match(path + "/") or secret_path(path) \
            or posixpath.basename(path) in RC_FILES or "/.git/hooks/" in path or path.endswith("/.git/config"):
        return "sensitive_path"
    return None
