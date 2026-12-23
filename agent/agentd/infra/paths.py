"""codex_hook_forward.py runs inside user hooks on its own and keeps its own copies of these names."""
import os
from pathlib import Path

from infra.platform import user_app_dir

STATE_DIR_DEFAULT = "agentd-state"  # relative to the working directory
APP_STATE_DIR = "~/Library/Application Support/AgenticComplex/agentd"
COMPANION_BUNDLE = "local.agenticcomplex.companion"
COMPANION_WINDOWS_APP_ID = "agentic complex.exe"  # the Windows helper's app_id of the packaged exe
AGENTD_PORT = 48800
COMPANION_SUPPORT_DIR = Path.home() / "Library/Application Support" / COMPANION_BUNDLE

CAPTURE_LOG = "capture.jsonl"
CAPTURE_JUDGE_LOG = "capture-judge.jsonl"
PROACTIVE_JUDGE_LOG = "proactive-judge.jsonl"
TTS_TOKEN = "tts-token"
CHARACTER_AGENT = "character-agent"
RUNNER = "runner"
WORKSPACE_DB = "character-workspace.sqlite"

TTS_TOKEN_FILE = user_app_dir(COMPANION_SUPPORT_DIR, COMPANION_BUNDLE) / TTS_TOKEN

LEDGER_ROOT = os.path.expanduser("~/.claude/harness/events")
CLAUDE_SETTINGS = os.path.join(os.environ.get("CLAUDE_CONFIG_DIR") or "~/.claude", "settings.json")


def hook_token(state_dir): return Path(state_dir) / "hook.token"
def agentd_db(state_dir): return Path(state_dir) / "agentd.sqlite"
def attention_db(state_dir): return Path(state_dir) / "attention.sqlite"
def timeline_db(state_dir): return Path(state_dir) / "timeline.sqlite"
def blacklist(state_dir): return Path(state_dir) / "blacklist.json"
def capture_log(state_dir): return Path(state_dir) / CAPTURE_LOG
def capture_judge_log(state_dir): return Path(state_dir) / CAPTURE_JUDGE_LOG
def proactive_judge_log(state_dir): return Path(state_dir) / PROACTIVE_JUDGE_LOG
def ui_runtime(state_dir): return Path(state_dir) / "ui-runtime.json"
def events_runtime(state_dir): return Path(state_dir) / "events-runtime.json"
def integration_runtime(state_dir): return Path(state_dir) / "integration-runtime.json"
def model_settings(state_dir): return Path(state_dir) / "model-settings.json"
def character_runtime(state_dir): return Path(state_dir) / "character-runtime.json"
def focus(state_dir): return Path(state_dir) / "focus.json"
def spatial(state_dir): return Path(state_dir) / "spatial.json"
def character_agent(state_dir): return Path(state_dir) / CHARACTER_AGENT
def runs_db(state_dir): return character_agent(state_dir) / "runs.sqlite"
def runner(state_dir): return character_agent(state_dir) / RUNNER
def character_files(state_dir): return character_agent(state_dir) / "files"


def local_support_dir(state_dir):
    """The folder of state_dir, so an agentd on its own state dir downloads nothing into the app's."""
    return Path(state_dir).absolute().parent


def app_state_dir():
    """Under %LOCALAPPDATA% on Windows: %APPDATA% roams with the user's profile."""
    return user_app_dir(APP_STATE_DIR, Path("Agentic Complex", "agentd"), local=True)
