"""The daemon's Python copy and the shell's TypeScript copy of the settings table: each config.json setting's key, control,
default and what a change restarts, and for the shell and the pages the row fields of TYPES. The plug-in switches are in
protocol/plugins."""
import json
from pathlib import Path
import pprint
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))

from emit import ROOT, TEXT, TEXTS, repeated, run, strict, table  # noqa: E402

TABLE = "protocol/settings/settings.json"
NUMBER = {"type": "number"}
FIELDS = {"toggle": {"default": {"type": "boolean"}}, "choice": {"options": TEXTS, "default": TEXT},
          "dropdown": {"options": TEXTS, "default": TEXT}, "hotkey": {"default": TEXT}, "text": {"default": TEXT},
          "slider": {"min": NUMBER, "max": NUMBER, "step": {"type": "number", "exclusiveMinimum": 0},
                     "format": {"enum": ["percent", "points", "degrees"]}, "default": NUMBER}}
ROW = {"id": TEXT}
ROW_OPTIONAL = {"page": TEXT, "title": TEXT, "windowsTitle": {"const": True}, "windowsDefault": TEXT,
                "live": {"enum": ["appearance", "agentd", "renderer"]}, "revoke": TEXT, "arg": TEXT, "keep": {"const": True}}


def setting(kind, fields):
    shape = strict(key=TEXT, kind={"const": kind}, restart={"enum": ["none", "backend", "avatar"]}, **fields, **ROW)
    shape["properties"].update(ROW_OPTIONAL)
    return shape


SHAPE = {"type": "array", "items": {"anyOf": [setting(kind, fields) for kind, fields in FIELDS.items()]}}
TYPES = """
/** One config.json setting and its row; the table's order is the shell schema's. */
export type Setting = {
  key: string;
  /** The row's id in the pages. */
  id: string;
  /** `<group>/<section>` where the pages show it; absent for a row that another one's control writes. */
  page?: string;
  /** i18n key of the pages' name for it, where that is not settingsItems `items.<key>`. */
  title?: string;
  /** Its Windows name is settingsItems `itemsWindows.<key>`. */
  windowsTitle?: true;
  windowsDefault?: string;
  restart: 'none' | 'backend' | 'avatar';
  /** What takes a change at once: the main window, the running agentd, or the running renderer in a `set_render`. */
  live?: 'appearance' | 'agentd' | 'renderer';
  /** agentd's `POST /context/privacy/sync` revoke kind: turned off, it deletes what was stored under it. */
  revoke?: string;
  /** The renderer's launch argument, after `--agentic-complex-`, that sets how she is drawn. */
  arg?: string;
  /** 恢复默认设置 leaves it as it is. */
  keep?: true;
} & (
  | { kind: 'toggle'; default: boolean }
  | { kind: 'choice' | 'dropdown'; options: readonly string[]; default: string }
  | { kind: 'slider'; min: number; max: number; step: number; /** `percent` is ×100 with %, `points` as is with %. */ format: 'percent' | 'points' | 'degrees'; default: number }
  | { kind: 'hotkey' | 'text'; default: string });

const TABLE = """

TABLE_END = """ as const satisfies readonly Setting[];

export const SETTINGS: readonly Setting[] = TABLE;
/** The options of the setting `K`. */
export type SettingOption<K extends string> = Extract<typeof TABLE[number], { key: K; options: readonly string[] }>['options'][number];
"""

# The settings she can propose to change from the chat, each with the i18n key of its row's name and, of a choice, its options'.
PROPOSED = {"mute": ("settings:rows.mute", None), "proactive_speech": ("settingsItems:items.proactive_speech", None),
            "quiet_enabled": ("settings:rows.quiet_hours", None),
            "voice_provider": ("settings:feature.rows.voiceProvider", ("settingsItems:options.voice_provider",)),
            "reply_language": ("settings:rows.replyLang", ("settingsItems:options.ui_language", "settings:fields.replyLanguage"))}


def text(language, key):
    file, path = key.split(":")
    value = json.loads((ROOT / f"protocol/i18n/{language}/{file}.json").read_text(encoding="utf-8"))
    for part in filter(None, path.split(".")):
        value = value[part]
    return value


def names(language):
    ta = text(language, "appCommon:pronoun.unknown")
    return {
        "on": text(language, "shell:palette.plugin.on"), "off": text(language, "shell:palette.plugin.off"),
        "separator": text(language, "shell:listSep"),
        "rows": {**{f"plugins.{plugin}": name for plugin, name in text(language, "plugins:").items()},
                 **{key: text(language, name).replace("{{ta}}", ta) for key, (name, _) in PROPOSED.items()}},
        "options": {key: {option: label for table in tables for option, label in text(language, table).items()}
                    for key, (_, tables) in PROPOSED.items() if tables},
    }


def problems(entries):
    out = [f"{name} {value}: repeated" for name in ("key", "id") for value in repeated(entry[name] for entry in entries)]
    for entry in entries:
        if "options" in entry and entry["default"] not in entry["options"]:
            out.append(f"{entry['key']}: default: not among its options")
        if entry["kind"] == "slider" and not entry["min"] <= entry["default"] <= entry["max"]:
            out.append(f"{entry['key']}: default: outside min..max")
    return out


def outputs():
    entries = table(TABLE, SHAPE, problems)
    notice = f"Generated by protocol/tools/gen_settings.py from {TABLE}; do not edit."
    daemon = [{k: v for k, v in entry.items() if k not in ROW | ROW_OPTIONAL} for entry in entries]
    return {
        "agent/agentd/infra/settings_generated.py":
            f"# {notice}\nSETTINGS = " + pprint.pformat(daemon, sort_dicts=False, width=110) + "\n",
        "agent/agentd/infra/setting_names_generated.py":
            "# Generated by protocol/tools/gen_settings.py from protocol/i18n; do not edit.\nNAMES = "
            + pprint.pformat({language: names(language) for language in ("zh-Hans", "en", "ja")}, sort_dicts=False, width=110) + "\n",
        "protocol/settings/settings.generated.mts":
            f"// {notice}\n{TYPES.strip()} " + json.dumps(entries, indent=2, ensure_ascii=False) + TABLE_END,
    }


if __name__ == "__main__":
    run(outputs)
