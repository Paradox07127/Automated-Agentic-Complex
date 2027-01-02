"""The command line: --describe and --reset-local-data answer here, and the saved settings join the arguments."""
import argparse
import json
import logging
from pathlib import Path
import sys
import time

from api.handler import C6_CONTRACT
from brain import characters
from character_agent.harness.pi_transport import PROTOCOL_VERSION as C8_PROTOCOL
from daemon.lifecycle import reset_local_data
from daemon.switches import SAVE_WAIT_S, SAVED_LIVE
from infra import paths, plugins
from infra.settings_generated import SERVICES as SERVICE_DEFAULTS
from infra.urls import api_url_problem
from observation.privacy import saved_settings, saved_table
from voice.voice_provider import SERVICES

DESCRIBE = {"component": "agentd", "c1_contract": "v2.6", "c6_contract": C6_CONTRACT, "c8_protocol": C8_PROTOCOL,
            "c9_contract": "v1"}

SETTINGS_WAIT = 3.0  # seconds a start waits for a config.json another program holds; past them it runs with every plug-in off

LOG = logging.getLogger(__name__)


def service(saved, default):
    """(mode, url) of one service in config.json's `services`: url None while it has no address to use, mode "app" for the
    one installed in the app."""
    record = saved.get(default["id"])
    texts = {k: v for k, v in record.items() if isinstance(v, str)} if isinstance(record, dict) else {}
    mode, url = texts.get("mode"), texts.get("url", default["url"])
    if mode not in ("off", "url", "local", "ssh", default["mode"]):
        mode = default["mode"]
    problem = api_url_problem(url) if mode not in ("off", "app") else None
    if problem is not None:  # over http:// a token or the words themselves would travel in the clear
        LOG.warning("service %s is off: its address in config.json is %s", default["id"], problem)
    return mode, None if problem or mode in ("off", "app") else url.rstrip("/")


def voice_url(saved, provider):
    """The address the voice engine provider speaks through; None without one and for an engine on this computer."""
    return next((service(saved, default)[1] for default in SERVICE_DEFAULTS if default["id"] == SERVICES.get(provider)), None)


def carried_silence(db):
    """Whether an earlier version kept "she speaks only when asked" as a companion switch in agentd's store."""
    return db.execute("SELECT value FROM proactive_settings WHERE key = 'companion_mode'").fetchone() == ("false",)


def carry_over_silence(server, db):
    while server.save_settings({"proactive_speech": False}) is not None:
        if server._stopped.wait(60):
            return
    with db.lock, db:
        db.execute("DELETE FROM proactive_settings WHERE key = 'companion_mode'")


def ask_for_restart(server, config):
    """After a start that could not read config.json: once it reads, the shell starts agentd again with what the user saved."""
    while True:
        try:
            saved = saved_table(config, "plugins")
            rows = [f"plugins.{key}" for key, default in plugins.DEFAULTS.items() if key not in plugins.LIVE and saved.get(key, default) is True]
            if server.shell.ask("settings_restart", {"rows": rows}, SAVE_WAIT_S) is not None:
                return
        except (OSError, ValueError):
            pass  # still held or damaged
        if server._stopped.wait(5):
            return


def parse_args(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, default=paths.AGENTD_PORT)
    parser.add_argument("--state-dir", default=paths.STATE_DIR_DEFAULT,
                        help="holds hook.token and ui-runtime.json (both 0600)")
    parser.add_argument("--computer-control-socket", help="Companion native desktop JSONL socket; omitted disables MCP bridge")
    parser.add_argument("--privacy-config", help="the shell's config.json: the saved settings, plug-in switches and services, read at start and, but for "
                        "the services other than the voice's, on POST /settings/changed; the defaults without it")
    parser.add_argument("--settings-defaulted", action="store_true",
                        help="the shell put its defaults in place of an unreadable config.json at this launch: no switch "
                             "in it is the user's, and startup deletes nothing")
    parser.add_argument("--character-catalog", type=Path,
                        help="verified CharacterLibrary/current.json; AGENTD_DEV_CATALOG when absent, else no library and no character")
    parser.add_argument("--shared-stickers", type=Path,
                        help="directory of shared official stickers (stickers.json and .webp files)")
    parser.add_argument("--character",
                        help="character id: card, lore, TTS voice; default: the catalog's default_character, "
                        "none for a library without characters")
    parser.add_argument("--harness-site", dest="harness_sites", action="append", default=[], metavar="ID=DIR",
                        help="component site directory for harness.pi (node/bin/node and pi-runtime/)")
    for voice in SERVICES.values():
        parser.add_argument(f"--{voice}-token-file",
                            help=f"credential reference basename; default {voice}-token in the app support directory")
    parser.add_argument("--gsv-server", help="gsv.cpp's gsv_server program; gsv_cpp is text only without it, "
                        "--gsv-sidecar-python and --gsv-sidecar-script")
    parser.add_argument("--breeze-server", help="Breeze-TTS-2.cpp's breeze-server program, the local Breeze engine")
    parser.add_argument("--gsv-sidecar-python", help="the Python that runs gsv.cpp's text sidecar")
    parser.add_argument("--gsv-sidecar-script", help="gsv.cpp's tools/text_sidecar.py")
    parser.add_argument("--plugin-on", action="append", choices=plugins.DEFAULTS, default=[], metavar="ID",
                        help="for a run by hand: over the switch in --privacy-config")
    parser.add_argument("--plugin-off", action="append", choices=plugins.DEFAULTS, default=[], metavar="ID")
    parser.add_argument("--ui-language", choices=("zh-Hans", "en", "ja"), default="zh-Hans",
                        help="the app's display language, which her replies follow while reply_language is auto")
    parser.add_argument("--component-index", help="URL of components-index.json; no component catalog "
                        "without it")
    parser.add_argument("--component-store", type=Path,
                        help="where downloaded components are installed; default: components in the local support dir")
    parser.add_argument("--describe", action="store_true",
                        help="print one JSON line with the contract versions and exit, touching no port or state dir")
    parser.add_argument("--reset-local-data", action="store_true",
                        help="deletes the user's data in --state-dir while no agentd runs; prints a JSON body as one "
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
    # Over http:// the index that pins every download's sha256 travels in the clear.
    if args.component_index is not None and (problem := api_url_problem(args.component_index)):
        parser.error(f"--component-index: {problem}: expected an https:// URL, or http:// to a local address, without user information")
    args.settings_missed, config = False, args.privacy_config
    saved, until = None, time.monotonic() + SETTINGS_WAIT
    while saved is None:
        try:
            known, services = saved_table(config, "plugins"), saved_table(config, "services")
            saved = saved_settings(config, SAVED_LIVE)
        except (OSError, ValueError) as error:
            if isinstance(error, PermissionError) and time.monotonic() < until:
                time.sleep(0.1)
                continue
            # no switch is known: this run shares nothing, runs no plug-in and startup_privacy deletes nothing
            args.settings_missed = True
            known, services = dict.fromkeys(plugins.DEFAULTS, False), {}
            saved = {**saved_settings(None, SAVED_LIVE), "web_access": "off"}
    args.settings_unread = args.settings_missed or args.settings_defaulted
    switches = {**known, **dict.fromkeys(args.plugin_on, True), **dict.fromkeys(args.plugin_off, False)}
    args.plugin_on, args.plugin_off = ({key for key, on in switches.items() if on is way} for way in (True, False))
    for default in SERVICE_DEFAULTS:
        if default["id"] not in SERVICES.values():
            mode, url = service(services, default)
            setattr(args, f"{default['id']}_url", url)
            setattr(args, f"{default['id']}_app", mode == "app")
    args.voice_url = voice_url(services, saved["voice_provider"])
    for key, value in saved.items():
        setattr(args, {"proactive_speech": "proactive", "redact_sensitive": "redact"}.get(key, key), value)
    if args.describe:
        print(json.dumps(DESCRIBE, sort_keys=True, separators=(",", ":")))
        sys.exit(0)
    args.repository = characters.Repository(args.character_catalog)
    args.not_loaded = args.repository.refusal(args.character)
    args.character = args.repository.startup(args.character)
    return args
