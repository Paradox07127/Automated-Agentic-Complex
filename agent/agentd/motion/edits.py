"""What the user changed of each character's motions, kept apart from her package: <state directory>/motion-edits/<character>.json,
{"switches": {id: on}} of what differs from her package. An id is an action's, or the first clip of a chain that no action holds."""
import logging
from pathlib import Path

from fsutil import atomic_write_json, read_json
from infra import config_file
from infra.set_aside import load_json

LOG = logging.getLogger(__name__)


def _object(value):
    return value if isinstance(value, dict) else {}


class MotionEdits:
    def __init__(self, folder, config=None):
        self.folder, self.config = Path(folder), config

    def _load(self, character):
        """(her switches, whether her file is there unread and must stay as it is)."""
        saved, unread = load_json(self.folder / f"{character}.json", LOG)
        return _object(_object(saved).get("switches")), unread

    def _save(self, character, saved, changes, pack):
        """Changes over saved, without the package's own defaults. A saved id the package lacks stays: Library.install publishes
        a new package before it imports the user's motions into it again."""
        default = {r["id"]: r.get("default_enabled") is not False for r in pack.actions}
        self.folder.mkdir(exist_ok=True)
        atomic_write_json(self.folder / f"{character}.json", {"switches": {
            i: on for i, on in {**saved, **changes}.items() if on != default.get(i, True if i in changes else None)}},
            0o600, sort_keys=True)

    def apply(self, character, chooser):
        """Sets character's new chooser as the user left her switches."""
        try:
            self._take_over(character, chooser.pack)
        except (OSError, ValueError, config_file.ConfigUnreadable) as error:
            LOG.warning("motion switches of %s stay in config.json: %r", character, error)
        chooser.set_action_switches(self._load(character)[0])

    def put(self, character, spatial, changes):
        """Keeps changes, {id: on}, and puts them in effect; the refused ones as [{"id", "reason"}]. A motion she no longer has
        is forgotten when it is switched on."""
        saved, unread = self._load(character)
        refused = [a for a in spatial.set_action_switches({**saved, **changes}) if a["id"] in changes]
        if not unread:
            out = {a["id"] for a in refused}
            self._save(character, saved, {i: on for i, on in changes.items() if i not in out}, spatial.chooser.pack)
        return refused

    def _take_over(self, character, pack):
        """Moves what config.json held of her motion switches here, once: her action switches, and each chain switched off as
        the action whose clips hold it, else by itself."""
        def held(body):
            return _object(_object(body.get("action_switches")).get(character)), \
                _object(_object(body.get("motion_overrides")).get(character))

        def move(body):
            table, overrides = held(body)
            switches = {i: on for i, on in table.items() if type(on) is bool}
            for start in [c for c, on in _object(overrides.pop("chains", None)).items() if on is False]:
                switches.update(dict.fromkeys([r["id"] for r in pack.actions if start in (r.get("clips") or ())] or [start], False))
            saved, unread = self._load(character)
            if unread:
                raise ValueError("motion edits unread")
            self._save(character, {**switches, **saved}, {}, pack)
            _object(body.get("action_switches")).pop(character, None)
            if not any(overrides.values()):
                _object(body.get("motion_overrides")).pop(character, None)

        if self.config is None or not Path(self.config).is_file():
            return
        table, overrides = held(read_json(self.config))
        if table or "chains" in overrides:
            config_file.update(self.config, move)
