"""Dangerous approvals:judged from the tool and its command or path, for the card's style
and the server's single-approval rule. Text inside quotes is an argument, except the string a shell runs with -c
or that eval runs, which is judged as a command."""
import os
import posixpath
import re
import shlex

from infra.platform import name_alias

COMMAND_TOOLS = {"Bash", "command", "commandExecution", "shell"}
FILE_TOOLS = {"Write", "Edit", "MultiEdit", "NotebookEdit", "fileChange"}
PUNCTUATION = "();<>|&\n"
SEPARATING = set(";|&()\n")  # a run of punctuation with one of these ends the command before it
WRAPPERS = {"command", "env", "nohup", "time", "exec", "xargs", "caffeinate", "timeout", "nice"}
# options of each wrapper that take the next word as their value; every wrapper's options are skipped
WRAPPER_VALUED = {"env": {"-u", "--unset", "-C", "--chdir", "-P", "-S", "--split-string"},
                  "timeout": {"-s", "--signal", "-k", "--kill-after"}, "nice": {"-n", "--adjustment"},
                  "caffeinate": {"-t", "-w"}, "exec": {"-a"},
                  "xargs": {"-a", "--arg-file", "-d", "--delimiter", "-E", "-I", "-J", "-L", "--max-lines", "-n",
                            "--max-args", "-P", "--max-procs", "-R", "-S", "-s", "--max-chars"}}
FIND_EXEC = {"-exec", "-execdir", "-ok", "-okdir"}
CHECKOUT_BRANCH = {"-b", "-B", "--orphan"}  # checkout options that create a branch rather than overwrite paths
SHELL_VALUED = {"-o", "+o", "-O", "+O"}  # shell options that take the next word as their value
ASSIGNMENT = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*=")
SHELLS = {"sh", "bash", "zsh", "dash", "fish"}
FETCHERS = {"curl", "wget"}
# git options before the subcommand that take the next word as their value
GIT_VALUED = {"-C", "-c", "--git-dir", "--work-tree", "--namespace", "--config-env", "--super-prefix"}
SYSTEM_DIRS = ("/etc/", "/system/", "/usr/", "/bin/", "/sbin/", "/library/", "/private/etc/")  # casefolded
# a path without a drive is on the drive of the cwd, which may be the system one
_WIN_SYSTEM_DIRS_RE = re.compile(r"^(?:[a-z]:)?/(?:windows|program files|program files \(x86\)|programdata)/")
# cmd's del/erase/rd/rmdir and PowerShell's Remove-Item with its aliases, which delete a tree with /s or -Recurse
WIN_DELETERS = {"del", "erase", "rd", "rmdir", "remove-item", "ri", "rm"}
OPAQUE = "opaque"  # a command string that cannot be read, such as PowerShell's -EncodedCommand
WIN_DISK = {"format-volume", "clear-disk"}
RC_FILES = {".zshrc", ".zprofile", ".zshenv", ".bashrc", ".bash_profile", ".profile"}
HEREDOC = "\x00"  # stands for a heredoc in the stripped command; its body is kept apart
_HOME_SECRETS = (".ssh", ".gnupg", ".aws", ".kube", ".azure", ".docker", ".config/gcloud",
                 "library/keychains", "library/launchagents", "library/launchdaemons",
                 "appdata/roaming/gcloud", "appdata/roaming/gnupg")
_SYSTEM_SECRETS = ("/library/launchagents/", "/library/launchdaemons/", "/library/keychains/",
                   "/system/library/launchagents/", "/system/library/launchdaemons/", "/system/library/keychains/")
_HOME_ROOT_RE = re.compile(r"^(?:/users/[^/]+|/home/[^/]+|/root|[a-z]:/users/[^/]+)/")
_WIN_SYSTEM_RE = re.compile(r"^[a-z]:/programdata/ssh/")


def secret_path(path):
    """Whether a path names or lies under an anchored home or system secret directory, in any case, or names an NTFS
    stream or attribute."""
    alias = name_alias(path)
    if alias is None:
        return True
    norm = posixpath.normpath(re.sub(r"/+", "/", os.path.expanduser(alias).replace("\\", "/"))).casefold()
    norm_slash = "/" if norm == "/" else norm + "/"
    if norm_slash.startswith(_SYSTEM_SECRETS) or _WIN_SYSTEM_RE.match(norm_slash):
        return True
    home = posixpath.normpath(re.sub(r"/+", "/", os.path.expanduser("~").replace("\\", "/"))).casefold()
    if home and home != "/" and norm_slash.startswith(home + "/"):
        rel = norm_slash[len(home) + 1:]
        if any(rel.startswith(entry + "/") for entry in _HOME_SECRETS):
            return True
    match = _HOME_ROOT_RE.match(norm_slash)
    if match:
        rel = norm_slash[match.end():]
        if any(rel.startswith(entry + "/") for entry in _HOME_SECRETS):
            return True
    return False


def classify(tool_name, summary, cwd=None):
    """{"dangerous", "rule"}; rule names the first rule that matched, None when none did.
    cwd: where the tool runs; a relative file path is judged there."""
    rule = None
    if isinstance(summary, str) and summary:
        if tool_name in COMMAND_TOOLS:
            rule = _command(summary)
        elif tool_name in FILE_TOOLS:
            rule = _path(summary, cwd)
    return {"dangerous": rule is not None, "rule": rule}


def _parse_heredoc_delim(command, pos):
    """Parse <<[-] [spaces] delim starting after '<<'; return (delim, strip_tabs, end_pos) or None."""
    n = len(command)
    strip_tabs = False
    if pos < n and command[pos] == "-":
        strip_tabs = True
        pos += 1
    while pos < n and command[pos] in " \t":
        pos += 1
    if pos >= n or command[pos] in "\r\n();<>|&":
        return None
    delim, quote = [], None
    while pos < n:
        ch = command[pos]
        if quote is not None:
            if ch == quote:
                quote = None
            elif quote == '"' and ch == "\\" and pos + 1 < n:
                pos += 1
                delim.append(command[pos])
            else:
                delim.append(ch)
        elif ch in ("'", '"'):
            quote = ch
        elif ch == "\\" and pos + 1 < n:
            pos += 1
            delim.append(command[pos])
        elif ch in " \t\r\n();<>|&":
            break
        else:
            delim.append(ch)
        pos += 1
    if quote is not None or not delim:
        return None
    return "".join(delim), strip_tabs, pos


def _strip_comments_and_heredocs(command):
    """(command without shell comments (# at word start), each heredoc outside quotes as HEREDOC; the heredoc bodies
    in order); None on an unclosed heredoc or a NUL."""
    if HEREDOC in command:
        return None
    out, bodies = [], []
    i, n = 0, len(command)
    quote = None
    escape = False
    at_word_start = True
    heredocs = []
    while i < n:
        ch = command[i]
        if quote == "'":
            out.append(ch)
            if ch == "'":
                quote = None
            at_word_start = False
            i += 1
        elif quote == '"':
            out.append(ch)
            if escape:
                escape = False
            elif ch == "\\":
                escape = True
            elif ch == '"':
                quote = None
            at_word_start = False
            i += 1
        elif escape:
            out.append(ch)
            escape = False
            at_word_start = False
            i += 1
        elif ch == "\\":
            out.append(ch)
            escape = True
            at_word_start = False
            i += 1
        elif ch in ("'", '"'):
            out.append(ch)
            quote = ch
            at_word_start = False
            i += 1
        elif ch == "#" and at_word_start:
            while i < n and command[i] != "\n":
                i += 1
        elif command.startswith("<<<", i):
            out.append("<<<")
            i += 3
            at_word_start = True
        elif ch == "<" and i + 1 < n and command[i + 1] == "<":
            parsed = _parse_heredoc_delim(command, i + 2)
            if parsed is not None:
                delim, strip_tabs, end_pos = parsed
                heredocs.append((delim, strip_tabs))
                out.append("<<" + HEREDOC)
                i = end_pos
                at_word_start = False
            else:
                out.append(ch)
                i += 1
                at_word_start = True
        elif ch == "\n":
            out.append(ch)
            i += 1
            at_word_start = True
            if heredocs:
                for delim, strip_tabs in heredocs:
                    closed, body = False, []
                    while i < n:
                        nl = command.find("\n", i)
                        line_end = n if nl == -1 else nl
                        line = command[i:line_end].rstrip("\r")
                        if strip_tabs:
                            line = line.lstrip("\t")
                        i = n if nl == -1 else nl + 1
                        if line == delim:
                            closed = True
                            break
                        body.append(line)
                    if not closed:
                        return None
                    bodies.append("\n".join(body))
                heredocs.clear()
        else:
            out.append(ch)
            at_word_start = ch in " \t\r" or ch in PUNCTUATION
            i += 1
    if heredocs:
        return None
    return "".join(out), bodies


def _segments(command):
    """(separator before it, words, the heredoc and here-string bodies it reads) for each simple command; None when
    shlex cannot split it."""
    stripped = _strip_comments_and_heredocs(command)
    if stripped is None:
        return None
    cleaned, bodies = stripped
    bodies = iter(bodies)
    try:
        lexer = shlex.shlex(cleaned, posix=True, punctuation_chars=PUNCTUATION)
        lexer.whitespace = " \t\r"  # an unquoted newline ends a command, like ;
        lexer.whitespace_split = True
        lexer.commenters = ""
        tokens = list(lexer)
    except ValueError:  # unbalanced quotes
        return None
    segments, words, stdin, before = [], [], [], None
    for token in tokens:
        if set(token) <= set(PUNCTUATION) and set(token) & SEPARATING:
            if before is not None and not words:  # `| \n` is one separator, as bash reads it
                before += token
                continue
            segments.append((before, words, stdin))
            words, stdin, before = [], [], token
        elif token == HEREDOC:
            stdin.append(next(bodies))
        elif words[-1:] == ["<<<"]:
            words.pop()
            stdin.append(token)
        else:
            words.append(token)
    segments.append((before, words, stdin))
    return [segment for segment in segments if segment[1]]


def _command(command):
    segments = _segments(command)
    if segments is None:
        return "unparsable"
    fetched = False  # a fetcher ran earlier in this pipeline
    for separator, words, stdin in segments:
        piped = separator is not None and separator.replace("\n", "") in ("|", "|&")
        fetched = fetched and piped
        words = _unwrap(words)
        if not words:
            continue
        program = os.path.basename(words[0])
        inner = _inner(program, words[1:])
        if inner is None and program in SHELLS and stdin:
            inner = ["\n".join(stdin)]  # a shell without -c runs what it reads
        rule = "sudo" if program in ("sudo", "doas") else "unparsable" if inner is OPAQUE \
            else next(filter(None, map(_command, inner)), None) if inner is not None \
            else _program(program, words[1:])
        if rule is None and piped and program in SHELLS and fetched:
            rule = "pipe_to_shell"
        if rule is not None:
            return rule
        fetched = fetched or program in FETCHERS
    return None


def _unwrap(words):
    while words and (ASSIGNMENT.match(words[0]) or words[0] in WRAPPERS):
        wrapper, words = words[0], words[1:]
        if wrapper in WRAPPERS:
            while words and words[0].startswith("-"):
                words = words[2:] if words[0] in WRAPPER_VALUED.get(wrapper, ()) else words[1:]
            if wrapper == "timeout":
                words = words[1:]  # the duration
    return words


def _inner(program, args):
    """The command strings a shell runs with -c, eval, cmd with /c, /k or /r, or PowerShell runs; any of them
    dangerous makes the command dangerous. OPAQUE when it cannot be read, None when there is none."""
    if program == "eval":
        return [" ".join(args)]
    if program in SHELLS:
        options, flags = 0, []
        while options < len(args) and (args[options].startswith("-") or args[options] in SHELL_VALUED):
            if args[options] in SHELL_VALUED:
                options += 2
                continue
            flags.append(args[options])
            options += 1
        if "c" in _short_flags(flags) and options < len(args):
            return [args[options]]
    name = posixpath.basename(program.replace("\\", "/")).casefold().removesuffix(".exe")
    if name == "cmd":
        for i, arg in enumerate(args):
            if arg.casefold() in ("/c", "/k", "/r"):
                return [" ".join(args[i + 1:])]
            if not arg.startswith("/"):
                break
    elif name in ("powershell", "pwsh"):
        # without -Command the script is a positional word, which is hard to tell from an option's value,
        # so each word on is judged as the start of the script
        candidates = []
        for i, arg in enumerate(args):
            option = re.sub(r"^(?:--?|/)", "", arg.casefold()) if arg[:1] in "-/" else None
            if not option:
                candidates.append(" ".join(args[i:]))
            elif option in ("c", "cwa") or option.startswith("com"):
                return candidates + [" ".join(args[i + 1:])]
            elif option in ("e", "ec") or option.startswith("enc"):
                return OPAQUE
            elif "file".startswith(option):
                return None
        return candidates or None
    return None


def _short_flags(args):
    return {c for a in args if a.startswith("-") and not a.startswith("--") for c in a[1:]}


def _program(program, args):
    flags, long = _short_flags(args), {a for a in args if a.startswith("--")}
    if program == "rm" and (flags & {"r", "R"} or "--recursive" in long) and ("f" in flags or "--force" in long):
        return "rm_recursive"
    if program == "git":
        while args and args[0].startswith("-"):
            args = args[2:] if args[0] in GIT_VALUED else args[1:]
        if args:
            return _git(args[0], args[1:])
    if program in ("chmod", "chown", "chgrp") and ("R" in flags or "--recursive" in long):
        return "recursive_permissions"
    if program == "dd" and any(a.startswith("of=/dev/") for a in args):
        return "disk"
    if program == "diskutil" and args and re.match(r"(?i)^(erase|zero|partition|secureErase)", args[0]):
        return "disk"
    if program.startswith("mkfs") or program == "newfs":
        return "disk"
    if program == "find" and ("-delete" in args or any(
            a in FIND_EXEC and os.path.basename(b) == "rm" for a, b in zip(args, args[1:]))):
        return "find_delete"
    # Windows command and parameter names in any case; PowerShell accepts -r, -rec ... for -Recurse
    name = program.casefold().removesuffix(".exe")
    folded = [a.casefold() for a in args]
    if name in WIN_DELETERS and any(re.fullmatch(r"(?:/[a-z])+", a) and "/s" in a
                                    or len(a) > 1 and "-recurse".startswith(a) for a in folded):
        return "rm_recursive"
    if name in WIN_DISK or name == "format" and any(re.fullmatch(r"[a-z]:", a) for a in folded):
        return "disk"
    return None


def _git(sub, args):
    flags, long = _short_flags(args), {a for a in args if a.startswith("--")}
    if sub == "push" and ("f" in flags or long & {"--force", "--mirror"}
                          or any(a.startswith(("--force-with-lease", "--force-if-includes")) for a in long)
                          or any(a.startswith("+") for a in args)):
        return "git_force_push"
    if sub == "reset" and "--hard" in long or sub == "clean" and ("f" in flags or "--force" in long):
        return "git_discard"
    pre = args[:args.index("--")] if "--" in args else args
    pre_flags, pre_long = _short_flags(pre), {a for a in pre if a.startswith("--")}
    if sub == "restore" and ("S" in pre_flags or "--staged" in pre_long) \
            and not ("W" in pre_flags or "--worktree" in pre_long):
        return None
    if sub in ("checkout", "restore") and "--" in args or sub == "branch" and "D" in flags:
        return "git_discard"
    operands = [a for a in args if not a.startswith("-")]
    if sub == "restore" and operands:
        return "git_discard"
    # checkout overwrites paths when it names two operands (tree, path) or a path-looking one
    if sub == "checkout" and not CHECKOUT_BRANCH & set(args) and (len(operands) > 1 or any(
            a in (".", "..") or a.startswith(("./", "../", "/", ":")) or "*" in a for a in operands)):
        return "git_discard"
    return None


def _path(path, cwd):
    alias = name_alias(path)
    if alias is None:
        return "sensitive_path"
    path = os.path.expanduser(alias).replace("\\", "/")
    # \\?\C:\x and \\.\C:\x are C:\x, and \\?\UNC\server\share is \\server\share
    path = re.sub(r"^//[?.]/(unc/)?", lambda m: "//" if m[1] else "", path, flags=re.I)
    if cwd and not path.startswith("/") and not re.match(r"[A-Za-z]:/", path):
        path = cwd.replace("\\", "/") + "/" + path
    # both separators, no repeated slashes or dot segments, casefolded as on the default macOS and Windows volumes
    path = posixpath.normpath(re.sub(r"/+", "/", path)).casefold()
    if (path + "/").startswith(SYSTEM_DIRS) or _WIN_SYSTEM_DIRS_RE.match(path + "/") or secret_path(path) \
            or posixpath.basename(path) in RC_FILES or "/.git/hooks/" in path or path.endswith("/.git/config"):
        return "sensitive_path"
    return None
