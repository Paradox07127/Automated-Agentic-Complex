#!/usr/bin/env python3
"""Run a command and kill it as soon as the parent Companion exits; exit with the command's status.

usage: parent_watch.py --agentd-dir D --parent-pid P -- <command...>
"""
import argparse
import os
import signal
import subprocess
import sys
import threading

# Seconds from TERM to KILL of the command's group; under the 4 s the supervisor gives this watcher before its SIGKILL.
GRACE = 2.0
# The first stderr line of a command that cannot start: the command's own exit 126 or 127 comes without it.
CANNOT_RUN = "parent_watch: cannot run"


def main():
    parser = argparse.ArgumentParser(usage=__doc__)
    parser.add_argument("--agentd-dir", required=True)
    parser.add_argument("--parent-pid", type=int, required=True)
    parser.add_argument("command", nargs="+")
    args = parser.parse_args()
    sys.path.insert(0, args.agentd_dir)
    from infra.platform import end_group, start_group, watch_parent
    child, ending, launch = None, False, threading.Lock()

    def end():
        if child is not None:
            end_group(child, GRACE)
        os._exit(0)

    def on_term(*_):
        # Takes no lock: it runs on the main thread, which may hold `launch`. Before the command exists it only latches.
        nonlocal ending
        ending = True
        if child is not None:
            end()

    def on_parent_exit():
        nonlocal ending
        with launch:
            ending = True
        end()

    signal.signal(signal.SIGTERM, on_term)
    watch_parent(args.parent_pid, on_parent_exit)
    with launch:
        if ending:
            os._exit(0)
        try:
            child = start_group(args.command, stdin=subprocess.DEVNULL)
        # As a shell does: 127 for a command not found, 126 for one not runnable.
        except (FileNotFoundError, PermissionError) as error:
            print(f"{CANNOT_RUN}: {error}", file=sys.stderr, flush=True)
            os._exit(127 if isinstance(error, FileNotFoundError) else 126)
    if ending:
        end()
    status = child.wait()
    if ending:
        # on_parent_exit is still ending the rest of the group, and exits this process when done.
        threading.Event().wait()
    sys.exit(status)


if __name__ == "__main__":
    main()
