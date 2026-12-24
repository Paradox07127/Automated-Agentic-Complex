#!/usr/bin/env python3
"""agentd's entry point. With --parent-pid P it ends with process P, watched from before its imports, and on Windows also at the
end of a pipe on its stdin; a run by hand gives no pid and is not watched."""
import argparse
from pathlib import Path
import signal
import sys


def watch_parent():
    parser = argparse.ArgumentParser(add_help=False, allow_abbrev=False)
    parser.add_argument("--parent-pid", type=int)
    args, sys.argv[1:] = parser.parse_known_args()
    if args.parent_pid is not None:
        from infra.platform import watch_parent
        # agentd shuts down cleanly on SIGTERM, which on Windows only a raise inside the process delivers.
        watch_parent(args.parent_pid, lambda: signal.raise_signal(signal.SIGTERM))


if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parent))  # -I leaves it out
    watch_parent()
    from daemon.main import main
    main()
