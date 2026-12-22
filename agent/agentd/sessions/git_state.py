"""Read-only git state of a work segment's checkout, and whether a commit of it reached the main tree's branch.
Never fetches and never reads file contents."""
import functools
import os
import shutil
import subprocess
import threading

# A checkout's own config can name programs git runs; agentd's read-only calls turn those off.
HARDENED = ("-c", "core.fsmonitor=false", "-c", f"core.hooksPath={os.devnull}", "-c", "core.pager=cat",
            "-c", "log.showSignature=false")


@functools.cache
def _available():
    """/usr/bin/git without the Command Line Tools asks the user to install them on every call."""
    if shutil.which("git") != "/usr/bin/git":
        return shutil.which("git") is not None
    try:
        return subprocess.run(["xcode-select", "-p"], capture_output=True, timeout=5).returncode == 0
    except (OSError, subprocess.SubprocessError):
        return False


def run(cwd, args, timeout, **options):
    """The finished hardened git call in cwd, None when git is unavailable; raises what subprocess.run raises.
    The daemon's GIT_* variables are left out of its environment."""
    if not _available():
        return None
    env = {key: value for key, value in os.environ.items() if not key.upper().startswith("GIT_")}
    return subprocess.run(["git", "--no-optional-locks", *HARDENED, *args], cwd=cwd, env=env, stdin=subprocess.DEVNULL, capture_output=True, timeout=timeout,
                          **options)


def _git(cwd, *args):
    """(returncode, stdout) of git run in cwd, or None when it could not run."""
    try:
        done = run(cwd, args, 5, text=True, encoding="utf-8")
    except (OSError, subprocess.SubprocessError):
        return None
    return None if done is None else (done.returncode, done.stdout)


def snapshot(cwd):
    """{root: the main tree root, branch: None when detached, head: full sha, dirty: lines of status --porcelain,
    linked: cwd is a linked worktree, committed_at: HEAD's commit time}, or None when cwd is no directory, not in a
    repository with a commit, or git fails."""
    if not cwd or not os.path.isdir(cwd):
        return None
    dirs = _git(cwd, "rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir")
    status = _git(cwd, "status", "--porcelain=v2", "--branch")
    if dirs is None or status is None or dirs[0] != 0 or status[0] != 0 or len(dirs[1].splitlines()) != 2:
        return None
    git_dir, common = dirs[1].splitlines()
    if os.path.basename(common) != ".git":
        return None
    lines = status[1].splitlines()
    heads = dict(line[2:].split(" ", 1) for line in lines if line.startswith("# branch."))
    if heads["branch.oid"] == "(initial)":  # no commit yet
        return None
    committed = _git(cwd, "log", "-1", "--format=%ct", heads["branch.oid"])
    if committed is None or committed[0] != 0:
        return None
    return {"root": os.path.dirname(common),
            "branch": None if heads["branch.head"] == "(detached)" else heads["branch.head"],
            "head": heads["branch.oid"], "dirty": sum(not line.startswith("#") for line in lines),
            "linked": git_dir != common, "committed_at": int(committed[1].strip())}


def _landed(root, sha, head):
    """landed() against the commit head; None when git fails."""
    ancestor = _git(root, "merge-base", "--is-ancestor", sha, head)
    if ancestor is None or ancestor[0] not in (0, 1):
        return None
    if ancestor[0] == 0:
        return True
    cherry = _git(root, "cherry", head, sha)
    if cherry is None or cherry[0] != 0:
        return None
    lines = cherry[1].splitlines()
    return bool(lines) and all(line.startswith("-") for line in lines)


def landed(root, sha):
    """Whether sha is in the current branch of the main tree at root, as an ancestor or as patches applied by a
    rebase. False when git fails or sha is unknown; a squash merge is not recognized."""
    return _landed(root, sha, "HEAD") is True


class Landed:
    """landed(), each answer kept while the main tree's HEAD stays the same commit; a git failure is not kept."""

    def __init__(self):
        self.lock = threading.Lock()
        self.known = {}  # root -> (the main tree's HEAD, {sha: landed})

    def __call__(self, root, sha):
        head = _git(root, "rev-parse", "--verify", "HEAD")
        if head is None or head[0] != 0:
            return False
        head = head[1].strip()
        with self.lock:
            seen, answers = self.known.get(root, (None, {}))
            if seen == head and sha in answers:
                return answers[sha]
        answer = _landed(root, sha, head)
        if answer is None:
            return False
        with self.lock:
            seen, answers = self.known.get(root, (None, {}))
            answers = answers if seen == head else {}
            answers[sha] = answer
            self.known[root] = (head, answers)
        return answer
