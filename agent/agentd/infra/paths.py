import os
from pathlib import Path

from infra.platform import user_app_dir

STATE_DIR_DEFAULT = "agentd-state"
APP_STATE_DIR = "~/Library/Application Support/AgenticComplex/agentd"
COMPANION_BUNDLE = "local.agenticcomplex.companion"
COMPANION_WINDOWS_APP_ID = "agentic complex.exe"
AGENTD_PORT = 48800  # codex_hook_forward.py, which runs on its own, repeats it
COMPANION_SUPPORT_DIR = Path.home() / "Library/Application Support/local.agenticcomplex.companion"

# Earlier versions' files, which only a reset deletes. The logs hold window titles.
OLD_LOGS = ("capture.jsonl", "capture-judge.jsonl", "proactive-judge.jsonl")
# Local service logs and temporary uploads belong to the state directory, outside the installed components.
MOTION_RUN = "motion-run"
MOCAP_RUN = "mocap-run"
OLD_MOTION_CACHES = ("motion-cache", "mocap-cache")
CHARACTER_AGENT = "character-agent"
RUNNER = "runner"
WORKSPACE_DB = "character-workspace.sqlite"

TOKEN_DIR = user_app_dir(COMPANION_SUPPORT_DIR, COMPANION_BUNDLE)

CLAUDE_SETTINGS = os.path.join(os.environ.get("CLAUDE_CONFIG_DIR") or "~/.claude", "settings.json")


def hook_token(state_dir): return Path(state_dir) / "hook.token"
def agentd_db(state_dir): return Path(state_dir) / "agentd.sqlite"
def daily_copy(state_dir): return Path(state_dir) / "agentd.backup.sqlite"
def before_update(state_dir): return Path(state_dir) / "agentd.before-update.sqlite"
def activity_db(state_dir): return Path(state_dir) / "activity.sqlite"
def attention_db(state_dir): return Path(state_dir) / "attention.sqlite"
def timeline_db(state_dir): return Path(state_dir) / "timeline.sqlite"
def blacklist(state_dir): return Path(state_dir) / "blacklist.json"
def revoked(state_dir): return Path(state_dir) / "revoked.json"
def ui_runtime(state_dir): return Path(state_dir) / "ui-runtime.json"
def events_runtime(state_dir): return Path(state_dir) / "events-runtime.json"
def integration_runtime(state_dir): return Path(state_dir) / "integration-runtime.json"
def pilots(state_dir): return Path(state_dir) / "pilots.json"
def bots(state_dir): return Path(state_dir) / "bots.json"
def model_settings(state_dir): return Path(state_dir) / "model-settings.json"
def character_runtime(state_dir): return Path(state_dir) / "character-runtime.json"
def focus(state_dir): return Path(state_dir) / "focus.json"
def spatial(state_dir): return Path(state_dir) / "spatial.json"
def motion_edits(state_dir): return Path(state_dir) / "motion-edits"
def dailies(state_dir): return Path(state_dir) / "dailies"
def rig_cache(state_dir): return Path(state_dir) / "rig-cache"  # secondary_fit's models, for generated and captured motions alike
def character_agent(state_dir): return Path(state_dir) / CHARACTER_AGENT
def runs_db(state_dir): return character_agent(state_dir) / "runs.sqlite"
def runner(state_dir): return character_agent(state_dir) / RUNNER
def character_files(state_dir): return character_agent(state_dir) / "files"


def local_support_dir(state_dir):
    return Path(state_dir).absolute().parent


def pasted(state_dir):
    """Where the shell copies the pictures pasted into the chat: its support directory, which holds the state directory
    except in the installed app."""
    support = TOKEN_DIR if Path(state_dir) == app_state_dir() else local_support_dir(state_dir)
    return support / "pasted"


def recognizer_models_dir(state_dir):
    """Where the helper looks for SenseVoice's model: the shell names the same folder to it (supervisor.ts startChild)."""
    return local_support_dir(state_dir) / "voice-models"


def program_models_dir():
    """Where versions up to 0.3.0 kept that model: in the program's own default folder, which Setup replaces whole."""
    return user_app_dir("~/Library/Application Support/AgenticComplex/models", Path("AgenticComplex", "models"), local=True)


def app_state_dir():
    """Under %LOCALAPPDATA% on Windows: %APPDATA% roams with the user's profile."""
    return user_app_dir(APP_STATE_DIR, Path("Agentic Complex", "agentd"), local=True)
