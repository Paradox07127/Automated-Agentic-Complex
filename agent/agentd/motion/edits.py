"""What the user changed of each character's motions, kept apart from her package:
<state directory>/motion-edits/<character>.json, {"switches": {action id: on}} of the actions that differ from her package."""
import logging
from pathlib import Path

from fsutil import atomic_write_json, read_json
from infra import config_file
from infra.set_aside import load_json

LOG = logging.getLogger(__name__)
RENDERER_SWITCHES = ("look_cursor", "drag_sway")  # config.json keeps these two settings beside a character's motions
POOL_ENTRIES = 64  # protocol/C6-agentd-api/schemas/behavior-motion-prefs-request.json


def _changed(switches, pack):
    default = {r["id"]: r.get("default_enabled") is not False for r in pack.actions}
    return {i: on for i, on in switches.items() if i in default and on != default[i]}


def _object(value):
    return value if isinstance(value, dict) else {}


class MotionEdits:
    def __init__(self, folder, config=None):
        self.folder, self.config = Path(folder), config

    def _load(self, character):
        """(her switches, whether her file is there unread and must stay as it is)."""
        saved, unread = load_json(self.folder / f"{character}.json", LOG)
        return _object(_object(saved).get("switches")), unread

    def _save(self, character, switches):
        self.folder.mkdir(exist_ok=True)
        atomic_write_json(self.folder / f"{character}.json", {"switches": switches}, 0o600, sort_keys=True)

    def apply(self, character, chooser):
        """Sets character's new chooser as the user left her switches; an action her package no longer has is forgotten."""
        try:
            self._take_over(character, chooser.pack)
        except (OSError, ValueError, config_file.ConfigUnreadable) as error:
            LOG.warning("motion switches of %s stay in config.json: %r", character, error)
        saved, unread = self._load(character)
        switches = _changed(saved, chooser.pack)
        if switches != saved and not unread:
            self._save(character, switches)
        chooser.set_action_switches(switches)

    def put(self, character, spatial, changes):
        """Keeps changes, {action id: on}, and puts them in effect; the refused ones as [{"id", "reason"}]."""
        saved, unread = self._load(character)
        switches = {**saved, **changes}
        refused = spatial.set_action_switches(switches)
        if not unread:
            out = {a["id"] for a in refused}
            self._save(character, _changed({i: on for i, on in switches.items() if i not in out}, spatial.chooser.pack))
        return refused

    def _take_over(self, character, pack):
        """Moves what config.json held of her motion switches here, once: her action switches, and each chain switched off
        as the action whose clips hold it, else out of the pools that draw it."""
        def held(body):
            return _object(_object(body.get("action_switches")).get(character)), \
                _object(_object(body.get("motion_overrides")).get(character))

        def move(body):
            table, overrides = held(body)
            switches = {i: on for i, on in table.items() if type(on) is bool}
            for start in [c for c, on in _object(overrides.pop("chains", None)).items() if on is False]:
                owners = [r["id"] for r in pack.actions if start in (r.get("clips") or ())]
                switches.update(dict.fromkeys(owners, False))
                if not owners:
                    self._leave_pools(pack, _object(overrides.setdefault("pools", {})), start)
            saved, unread = self._load(character)
            if unread:
                raise ValueError("motion edits unread")
            self._save(character, _changed({**switches, **saved}, pack))
            for name, left in (("action_switches", {i: table[i] for i in RENDERER_SWITCHES if i in table}),
                               ("motion_overrides", overrides if any(overrides.values()) else {})):
                kept = _object(body.get(name))
                kept.pop(character, None)
                if left:
                    kept[character] = left

        if self.config is None or not Path(self.config).is_file():
            return
        table, overrides = held(read_json(self.config))
        if table.keys() - set(RENDERER_SWITCHES) or "chains" in overrides:
            config_file.update(self.config, move)

    @staticmethod
    def _leave_pools(pack, pools, start):
        for key in [*pack.pack_events, *pack.contexts, *("idle.t%d" % (i + 1) for i in range(len(pack.tiers)))]:
            rows = pools.get(key) or [{"clip": c, "weight": w} for c, w in pack.base_pool(key) if w >= 1]
            left = [r for r in rows if r["clip"] != start]
            if len(left) == len(rows):
                continue
            if 0 < len(left) <= POOL_ENTRIES:
                pools[key] = left
            else:
                LOG.warning("%s stays in %s: a list the user changes holds 1 to %d motions", start, key, POOL_ENTRIES)
