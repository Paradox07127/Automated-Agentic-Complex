#!/usr/bin/env python3
"""Prints one key of the system's credential store, for a program that asks a command for it. argv: agentd's state directory, the key's name."""
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from infra.platform import secret_store

key = secret_store(Path(sys.argv[1])).get(sys.argv[2])
if key is None:
    raise SystemExit("this key is no longer saved")
sys.stdout.write(key.decode())
