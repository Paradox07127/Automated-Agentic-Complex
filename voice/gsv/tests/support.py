"""What the engine and the frontend tests share: the base models and a free port."""
import json
import os
from pathlib import Path
import socket

REPO = Path(__file__).resolve().parents[3]
MANIFEST = json.loads((REPO / 'agent/agentd/voice/gsv_base_manifest.json').read_text(encoding='utf-8'))


def base_dir():
    """GSV_BASE_DIR, else the installed app's voice base for agentd's base manifest."""
    if os.environ.get('GSV_BASE_DIR'):
        return Path(os.environ['GSV_BASE_DIR']).resolve()
    state = json.loads((REPO / 'protocol/ids.json').read_text(encoding='utf-8'))['dirs']['agentd_state']
    return (Path.home() / state).parent / 'voice-base' / MANIFEST['version']


def free_port():
    with socket.socket() as s:
        s.bind(('127.0.0.1', 0))
        return s.getsockname()[1]
