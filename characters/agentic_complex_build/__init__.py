"""Offline character build tools. Run one as `python3 -I characters/build.py <tool> [args...]`.

Importing the package puts the source roots of the tools' dependencies on sys.path; no module edits it again.
"""
from pathlib import Path
import sys


REPO = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(REPO/root) for root in ('agent/agentd', 'characters/packaging') if str(REPO/root) not in sys.path]
