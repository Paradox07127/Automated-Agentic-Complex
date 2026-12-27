"""Reads the built codex-bundle.json as the app does, which takes none of its notices when it refuses one; the error names that one."""
from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "agent/agentd"))
from brain.release_mail import read_notices  # noqa: E402

print(f"DOCS-NOTICES ok {len(read_notices((ROOT / 'web/dist-docs/codex-bundle.json').read_bytes()))}")
