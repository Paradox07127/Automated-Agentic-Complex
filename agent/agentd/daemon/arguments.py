"""The command line: --describe and --reset-local-data answer here, and the saved settings join the arguments."""
import argparse
import json
import os
from pathlib import Path
import sys

from api.handler import C6_CONTRACT
from brain import characters
from character_agent.harness.transport import PROTOCOL_VERSION as C8_PROTOCOL
from daemon.lifecycle import reset_local_data
from daemon.switches import SAVED_LIVE
from infra import config_file, paths, plugins
from infra.urls import api_url_problem
from observation.privacy import SPECS, saved_settings
from voice.voice_provider import SERVICES

DESCRIBE = {"component": "agentd", "c1_contract": "v2.6", "c6_contract": C6_CONTRACT, "c8_protocol": C8_PROTOCOL,
            "c9_contract": "v1"}

REMOTE = {"tts": "remote TTS service", "tts_api": "GPT-SoVITS /tts service",
          "tts_openai": "OpenAI-compatible speech service", "tts_breeze": "Breeze server",
          "motion": "motion generation service", "mocap": "video mocap service",
          "llm": "OpenAI-compatible model API"}


def carry_over_silence(args, db):
    """Earlier versions kept "she speaks only when asked" also as a companion switch and as a pace named quiet."""
    stored = db.execute("SELECT value FROM proactive_settings WHERE key = 'companion_mode'").fetchone()
    if args.privacy_config is None or args.settings_unread:
        args.proactive = args.proactive and stored != ("false",)
        return
    quiet = json.loads(Path(args.privacy_config).read_text(encoding="utf-8")).get("interaction_preset") == "quiet"
    if quiet or stored == ("false",):
        config_file.update(args.privacy_config, lambda body: body.update(
            proactive_speech=False, **({"interaction_preset": "balanced"} if quiet else {})))
        args.proactive = False
    with db:
        db.execute("DELETE FROM proactive_settings WHERE key = 'companion_mode'")


def parse_args(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, default=paths.AGENTD_PORT)
    parser.add_argument("--state-dir", default=paths.STATE_DIR_DEFAULT,
                        help="holds hook.token and ui-runtime.json (both 0600)")
    parser.add_argument("--bin-dir", help="the shell's <support>/bin; agentd removes MCP server entries that run its launcher "
                                          "only when given")
    parser.add_argument("--computer-control-socket", help="Companion native desktop JSONL socket; omitted disables MCP bridge")
    parser.add_argument("--privacy-config", help="Native config.json: the saved settings, read at start and on POST /settings/changed; the table defaults without it")
    parser.add_argument("--settings-defaulted", action="store_true",
                        help="the shell put its defaults in place of an unreadable config.json at this launch: no switch "
                             "in it is the user's, and startup deletes nothing")
    parser.add_argument("--hook-timeout", type=float, default=60.0,
                        help="PermissionRequest hook timeout configured in Claude/Codex")
    parser.add_argument("--margin", type=float, default=5.0,
                        help="approval deadline = hook timeout - margin")
    parser.add_argument("--character-catalog", type=Path,
                        help="verified CharacterLibrary/current.json; AGENTD_DEV_CATALOG when absent, else no library and no character")
    parser.add_argument("--character",
                        help="character id: card, lore, TTS voice; default: the catalog's default_character, "
                        "none for a library without characters")
    parser.add_argument("--harness-site", dest="harness_sites", action="append", default=[], metavar="ID=DIR",
                        help="component site directory for harness.pi (node/bin/node and pi-runtime/)")
    for service, name in REMOTE.items():
        parser.add_argument(f"--{service}-url", help=f"{name} base URL; off without it")
        parser.add_argument(f"--{service}-ssh-host",
                            help=f"ssh host of the {name} whenever --{service}-url is its tunnel")
        parser.add_argument(f"--{service}-ensure-host",
                            help=f"ssh host that runs --{service}-ensure-script to start the {name} on demand")
        parser.add_argument(f"--{service}-ensure-script",
                            help=f"script on that host whose `ensure` starts the {name} and answers ready or fail")
    for service in SERVICES.values():
        parser.add_argument(f"--{service}-token-file",
                            default=os.environ.get("AAC_TTS_TOKEN_FILE") if service == "tts" else None,
                            help=f"credential reference basename; default {service}-token in the app support directory")
    parser.add_argument("--voice-provider",
                        choices=SPECS["voice_provider"]["options"], default=SPECS["voice_provider"]["default"],
                        help="the TTS engine every character speaks through: breeze_cpp (default), the local Breeze "
                        "engine at --breeze-server on the current Breeze model; breeze_api, the Breeze server at "
                        "--tts_breeze-url; gsv_cpp, the local gsv.cpp engine; gsv_api, the GPT-SoVITS /tts service at --tts_api-url; openai_speech, the OpenAI-compatible "
                        "speech service at --tts_openai-url; or gsv_remote, the remote service at --tts-url")
    parser.add_argument("--gsv-server", help="gsv.cpp's gsv_server program; gsv_cpp is text only without it, "
                        "--gsv-sidecar-python and --gsv-sidecar-script")
    parser.add_argument("--breeze-server", help="Breeze-TTS-2.cpp's breeze-server program, the local Breeze engine")
    parser.add_argument("--gsv-sidecar-python", help="the Python that runs gsv.cpp's text sidecar")
    parser.add_argument("--gsv-sidecar-script", help="gsv.cpp's tools/text_sidecar.py")
    parser.add_argument("--gsv-variant", choices=SPECS["gsv_variant"]["options"],
                        default=SPECS["gsv_variant"]["default"],
                        help="the base model every gsv_cpp voice runs on: v5turbo, 4 steps; v5dev, 32 steps with cfg")
    parser.add_argument("--mocap-app", action="store_true",
                        help="use the mocap service installed as the component service.mocap, in place of --mocap-url")
    parser.add_argument("--plugin-on", action="append", choices=plugins.DEFAULTS, default=[], metavar="ID")
    parser.add_argument("--plugin-off", action="append", choices=plugins.DEFAULTS, default=[], metavar="ID")
    parser.add_argument("--ui-language", choices=("zh-Hans", "en", "ja"), default="zh-Hans",
                        help="the app's display language, which her replies follow while reply_language is auto")
    parser.add_argument("--ledger-root", default=paths.LEDGER_ROOT,
                        help="harness event ledger the day summaries read (read only)")
    parser.add_argument("--exit-with-parent", action=argparse.BooleanOptionalAction, default=True,
                        help="shut down cleanly when the process that started agentd exits; on by default")
    parser.add_argument("--component-index", help="URL of components-index.json; no component catalog "
                        "without it")
    parser.add_argument("--component-store", type=Path,
                        help="where downloaded components are installed; default: components in the local support dir")
    parser.add_argument("--describe", action="store_true",
                        help="print one JSON line with the contract versions and exit, touching no port or state dir")
    parser.add_argument("--reset-local-data", action="store_true",
                        help="POST /reset's deletion in --state-dir while no agentd runs; prints its JSON body as one "
                        "line and exits, 1 when it failed; the other arguments are not checked")
    args = parser.parse_args(argv)
    if args.reset_local_data:
        status, body = reset_local_data(Path(args.state_dir))
        print(json.dumps(body, sort_keys=True, separators=(",", ":")), flush=True)
        sys.exit(0 if status == 200 else 1)
    harness_sites = {}
    for pair in args.harness_sites:
        component, separator, directory = pair.partition("=")
        if not separator:
            parser.error("--harness-site: expected ID=DIR")
        if component != "harness.pi":
            parser.error(f"--harness-site: unknown harness component {component}")
        if component in harness_sites:
            parser.error(f"--harness-site: duplicate harness component {component}")
        if not Path(directory).is_absolute():
            parser.error("--harness-site: DIR must be an absolute directory")
        if not Path(directory).is_dir():
            parser.error(f"--harness-site: directory does not exist: {directory}")
        harness_sites[component] = directory
    args.harness_sites = harness_sites
    # Over http:// a bearer token, a voice service key or the index that pins every download's sha256 travels in the clear.
    for name in (*REMOTE, "component-index"):
        option = name if name == "component-index" else f"{name}-url"
        attribute = option.replace("-", "_")
        url = getattr(args, attribute)
        if url is None:
            continue
        problem = api_url_problem(url)
        if problem == "malformed":
            parser.error(f"--{option}: expected an http:// or https:// URL without user information")
        if problem == "insecure":
            parser.error(f"--{option}: http:// only to a local address; use https://")
        if name in ("motion", "mocap", "llm"):
            setattr(args, attribute, url.rstrip("/"))
    for service in REMOTE:
        host = getattr(args, f"{service}_ssh_host")
        if host is not None and (not host or any(c.isspace() for c in host) or getattr(args, f"{service}_url") is None):
            parser.error(f"--{service}-ssh-host: expected a host name, given with --{service}-url")
    args.settings_unread = args.settings_defaulted
    try:
        saved = saved_settings(args.privacy_config, SAVED_LIVE)
    except (OSError, ValueError):
        # no switch is known: this run shares nothing and startup_privacy deletes nothing
        args.settings_unread = True
        saved = saved_settings(None, SAVED_LIVE)
    for key, value in saved.items():
        setattr(args, {"proactive_speech": "proactive", "redact_sensitive": "redact"}.get(key, key), value)
    if args.describe:
        print(json.dumps(DESCRIBE, sort_keys=True, separators=(",", ":")))
        sys.exit(0)
    args.repository = characters.Repository(args.character_catalog)
    args.character = args.repository.startup(args.character)
    return args
