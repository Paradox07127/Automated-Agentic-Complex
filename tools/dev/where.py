#!/usr/bin/env python3
"""Read-only one-screen report: where main, each worktree, the runner and the locks stand."""
import argparse
import ctypes
import json
import os
import struct
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor


def run(args, cwd, timeout=20):
    try:
        p = subprocess.run(args, cwd=cwd, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=timeout)
    except (OSError, subprocess.TimeoutExpired) as e:
        return 1, str(e)
    return p.returncode, p.stdout or p.stderr


def git(repo, *args):
    rc, out = run(["git", *args], repo)
    return out.strip() if rc == 0 else None


def count_lines(text):
    return "?" if text is None else len([l for l in text.splitlines() if l.strip()])


def worktrees(repo):
    out = git(repo, "worktree", "list", "--porcelain") or ""
    items, cur = [], {}
    for line in out.splitlines() + [""]:
        if not line:
            if cur:
                items.append(cur)
            cur = {}
            continue
        key, _, val = line.partition(" ")
        cur[key] = val
    return items


RUNNER = {os.path.join(".claude", "worktrees", name) for name in ("gr", "gw", "pk")}


def worktree_line(repo, wt):
    """(path from repo, the line of the report, whether it is on main with nothing uncommitted)"""
    path = wt.get("worktree", "")
    branch = wt.get("branch", "").replace("refs/heads/", "") or "(detached)"
    lr = git(path, "rev-list", "--left-right", "--count", "main...HEAD")
    behind, ahead = (lr.split() + ["?", "?"])[:2] if lr else ("?", "?")
    on_main = ahead == "0"
    dirty = count_lines(git(path, "--no-optional-locks", "status", "--porcelain"))
    name = os.path.relpath(path, repo)
    return name, "  ".join([name, branch, f"领先{ahead}/落后{behind}",
                            "已在main" if on_main else "未合入", f"未提交{dirty}"]), on_main and dirty == 0


def landed_section(repo):
    try:
        with open(os.path.join(repo, ".local/gate-daemon/landed.jsonl"), encoding="utf-8") as f:
            rows = f.read().splitlines()[-5:]
    except OSError:
        return ["(无记录)"]
    lines = []
    for row in rows:
        try:
            r = json.loads(row)
        except ValueError:
            continue
        lines.append(f"{(r.get('tip') or '')[:12]}  {(r.get('session') or '?')[:8]}  {r.get('at', '?')}")
    return lines or ["(无记录)"]


def report(repo, show_all=False):
    out = [f"main: {git(repo, 'log', '-1', '--format=%h %s', 'main') or '?'}"]
    if show_all:
        out.append(f"  主检出未提交文件: {count_lines(git(repo, 'status', '--porcelain'))}")
    out += ["", "工作树:"]
    with ThreadPoolExecutor(8) as pool:
        # gr, gw and pk are the gate runner's own checkouts, never a session's.
        mine = [w for w in worktrees(repo)[1:] if os.path.relpath(w.get("worktree", ""), repo) not in RUNNER]
        rows = list(pool.map(lambda w: worktree_line(repo, w), mine))
    clean = [name for name, _, done in rows if done]
    out += ["  " + line for _, line, done in rows if not done] or ["  (无)"]
    if clean:
        out.append(f"  已合入无改动 {len(clean)} 个（可能仍有会话在用）: " + " ".join(os.path.basename(c) for c in clean))
    rc, status = run([sys.executable, "-I", os.path.join(repo, "tools/qa/gate_daemon.py"), "status"], repo)
    lines = status.splitlines()
    out += ["", "Runner:"] + ["  " + line for line in (lines[-1:] if rc else lines)]
    out += ["", "最近落地:"] + ["  " + l for l in landed_section(repo)]
    return "\n".join(out)


def freed(root):
    """Bytes that deleting root gives back. du also counts blocks shared with a clone or a hard link elsewhere."""
    libc = ctypes.CDLL(None)
    # struct attrlist: ATTR_CMNEXT_PRIVATESIZE alone; options FSOPT_NOFOLLOW | FSOPT_ATTR_CMN_EXTENDED.
    wanted, answer = struct.pack("HHIIIII", 5, 0, 0, 0, 0, 0, 0x8), ctypes.create_string_buffer(12)
    total, folders = 0, [root]
    while folders:
        try:
            entries = list(os.scandir(folders.pop()))
        except OSError:  # deleted meanwhile, or not ours to read
            continue
        for e in entries:
            if e.is_dir(follow_symlinks=False):
                folders.append(e.path)
            elif e.is_file(follow_symlinks=False) and e.stat(follow_symlinks=False).st_nlink == 1:
                if not libc.getattrlist(os.fsencode(e.path), wanted, answer, 12, 0x21):
                    total += struct.unpack_from("q", answer, 4)[0]
    return total


def space(repo):
    local = os.path.join(repo, ".local")
    paths = [w["worktree"] for w in worktrees(repo)[1:]]
    for folder in (local, os.path.join(local, "output"), os.path.join(local, "inputs"), os.path.join(local, "cache")):
        paths += [e.path for e in os.scandir(folder) if e.is_dir(follow_symlinks=False)]
    paths = [p for p in paths if p not in {os.path.join(local, name) for name in ("output", "inputs", "cache")}]
    with ThreadPoolExecutor(8) as pool:
        rows = sorted(zip(pool.map(freed, paths), paths), reverse=True)
    return "\n".join(["删掉能释放的空间（GB，不含和别处共享的克隆）:"]
                     + [f"  {size / 2**30:6.2f}  {os.path.relpath(path, repo)}" for size, path in rows if size > 2**28])


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--all", action="store_true", help="also count the main checkout's dirty files")
    if sys.platform == "darwin":
        ap.add_argument("--space", action="store_true", help="only print what deleting each worktree and .local folder frees")
    a = ap.parse_args()
    start = os.getcwd()
    common = git(start, "rev-parse", "--path-format=absolute", "--git-common-dir")
    repo = os.path.dirname(common) if common else start
    print(space(repo) if getattr(a, "space", False) else report(repo, a.all))


if __name__ == "__main__":
    if sys.platform == "win32":
        sys.stdout.reconfigure(encoding="utf-8")
    main()
