#!/usr/bin/env python3
"""Read-only one-screen report: where main, each worktree, the runner and the locks stand."""
import argparse
import json
import os
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor

GREEN_REFS = ("refs/endfield/green", "refs/endfield/green-mac")


def run(args, cwd, timeout=20):
    try:
        p = subprocess.run(args, cwd=cwd, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=timeout)
    except (OSError, subprocess.TimeoutExpired) as e:
        return 1, str(e)
    return p.returncode, p.stdout


def git(repo, *args):
    rc, out = run(["git", *args], repo)
    return out.strip() if rc == 0 else None


def count_lines(text):
    return len([l for l in (text or "").splitlines() if l.strip()])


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


RUNNER = {".claude/worktrees/gr", ".claude/worktrees/gm", ".claude/worktrees/pk"}


def main_section(repo):
    lines = [f"main: {git(repo, 'log', '-1', '--format=%h %s', 'main') or '?'}"]
    for ref in GREEN_REFS:
        sha = git(repo, "rev-parse", "--verify", "-q", ref)
        if not sha:
            lines.append(f"  {ref}: 无")
            continue
        n = git(repo, "rev-list", "--count", f"{sha}..main")
        lines.append(f"  {ref}: {sha[:12]}  main 领先 green {n} 个提交")
    return lines


def worktree_line(repo, wt):
    path = wt.get("worktree", "")
    branch = wt.get("branch", "").replace("refs/heads/", "") or "(detached)"
    lr = git(path, "rev-list", "--left-right", "--count", "main...HEAD")
    behind, ahead = (lr.split() + ["?", "?"])[:2] if lr else ("?", "?")
    on_main = run(["git", "-C", path, "merge-base", "--is-ancestor", "HEAD", "main"], path)[0] == 0
    dirty = count_lines(git(path, "--no-optional-locks", "status", "--porcelain"))
    parts = [os.path.relpath(path, repo), branch, f"领先{ahead}/落后{behind}",
             "已在main" if on_main else "未合入", f"未提交{dirty}"]
    priv = os.path.join(path, "private")
    priv_dirty = 0
    if os.path.isdir(priv) and not os.path.islink(priv):
        if os.path.exists(os.path.join(priv, ".git")):
            priv_dirty = count_lines(git(priv, "--no-optional-locks", "status", "--porcelain"))
            parts.append(f"自有private 未提交{priv_dirty}" + (" (不在任何提交里)" if priv_dirty else ""))
        else:
            parts.append("自有private(无git)")
    if on_main and dirty == 0 and priv_dirty == 0:
        parts.append("已合入无改动")
    return "  ".join(parts)


def tool_lines(repo, rel, limit=None):
    rc, out = run([sys.executable, "-I", os.path.join(repo, rel), "status"], repo)
    lines = out.splitlines()[:limit]
    return lines or ["(无输出)"]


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
    out = main_section(repo)
    if show_all:
        out.append(f"  主检出未提交文件: {count_lines(git(repo, 'status', '--porcelain'))}")
    out += ["", "工作树:"]
    with ThreadPoolExecutor(8) as pool:
        # gr, gm and pk are the gate runner's own checkouts, never a session's.
        mine = [w for w in worktrees(repo)[1:] if os.path.relpath(w.get("worktree", ""), repo) not in RUNNER]
        rows = list(pool.map(lambda w: worktree_line(repo, w), mine))
    clean = [r.split("  ")[0] for r in rows if r.endswith("已合入无改动")]
    out += ["  " + r for r in rows if not r.endswith("已合入无改动")] or ["  (无)"]
    if clean:
        out.append(f"  已合入无改动 {len(clean)} 个（可能仍有会话在用）: " + " ".join(os.path.basename(c) for c in clean))
    out += ["", "Runner:"] + ["  " + l for l in tool_lines(repo, "tools/qa/gate_daemon.py", 8)]
    out += ["", "锁:"] + ["  " + l for l in tool_lines(repo, "tools/platform/fifo_lock.py")]
    out += ["", "最近落地:"] + ["  " + l for l in landed_section(repo)]
    return "\n".join(out)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--all", action="store_true", help="also count the main checkout's dirty files")
    ap.add_argument("--repo", default=None, help="a checkout of the repo (default: cwd)")
    a = ap.parse_args()
    start = a.repo or os.getcwd()
    common = git(start, "rev-parse", "--path-format=absolute", "--git-common-dir")
    repo = os.path.dirname(common) if common else start
    print(report(repo, a.all))


if __name__ == "__main__":
    main()
