"""Does nothing. The reference-transaction hook of an older gate_daemon.py ensure still runs this file, and without it git
refuses every move of main. Delete it once ensure has removed that hook and no worktree has the older ensure.
"""
