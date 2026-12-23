"""Write or check every file generated from the protocol registries.

usage: python3 -I protocol/tools/gen_all.py --write | --check
"""
from importlib import import_module
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))

from emit import run  # noqa: E402

GENERATORS = ("gen_plugins", "gen_settings", "gen_routes", "gen_c12", "gen_event_pools", "gen_errors", "gen_voice_reasons",
              "gen_outfit_reasons", "gen_messages")

if __name__ == "__main__":
    run(*(import_module(name).outputs for name in GENERATORS))
