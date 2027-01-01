"""What the user changed of each character's motions, kept apart from her package and laid over it: <state directory>/motion-edits/
<character>.json, {"switches", "clips", "lists", "blend", "links"}, each only what differs from her package. switches: {id: on}, an id an
action's, or the first clip of a chain that no action holds. clips: {id of switches: the clips it switched}. lists: {pool: {clip: weight}},
a clip the package's pool lacks being added, 0 taking one out. blend: {clip: seconds into it}. links: {clip: {"next", "exit",
"hold_seconds"}}, None for none."""
import logging
from pathlib import Path

from character_library import read_json
from fsutil import atomic_write_json
from infra.set_aside import load_json

LOG = logging.getLogger(__name__)
KEYS = ("switches", "clips", "lists", "blend", "links")


def _object(value):
    return value if isinstance(value, dict) else {}


def _whole(saved):
    return {key: _object(saved.get(key)) for key in KEYS}


def default_enabled(action):
    return action.get("default_enabled") is not False


def in_effect(links, names):
    """links without those of or to a clip that is not among names, her package's: they wait for it."""
    kept = {clip: {f: v for f, v in fields.items() if v is None or f == "hold_seconds" or v in names}
            for clip, fields in links.items() if clip in names}
    return {clip: fields for clip, fields in kept.items() if fields}


def laid(motion_map, links, names):
    """The intent-motion map with the links in effect over its clips. Links that lead a clip back to itself, or a held loop into another,
    in a new version of her package are left out: the renderers refuse every change of hers over one of them."""
    own, links = motion_map["clips"], in_effect(links, names)
    while True:
        clips = dict(own)
        for clip, fields in links.items():
            clips[clip] = {f: v for f, v in {**own.get(clip, {}), **fields}.items() if v is not None or f not in fields}
        looping = _looping(clips) & links.keys() if links else set()
        if not looping:
            return {**motion_map, "clips": clips}
        links = {clip: fields for clip, fields in links.items() if clip not in looping}


def _looping(clips):
    """The clips of the walks that never come to rest."""
    held = {clip for clip, row in clips.items() if row.get("hold_policy") == "while_requested"}
    found = set()
    for start in clips:
        walk, at = [start], clips[start].get("exit" if start in held else "next")
        while at is not None and at not in walk and not (start in held and at in held):
            walk.append(at)
            at = clips.get(at, {}).get("exit" if at in held else "next")
        if at is not None:
            found.update(walk)
    return found


def motion_graph(package, links):
    """package's motion graph under links."""
    if not links:
        return read_json(package.root / "animation/motion-graph.json")
    from motion_tool import content_module
    return content_module("motion_import.chain_edit").graph(package, links)


def changed_links(package, links, edits):
    """links after the page's edits, one or more; a PackageError with its problems when the chains they make do not play."""
    from motion_tool import content_module
    return content_module("motion_import.chain_edit").change(package, links, edits)


def edits_taken(package, links, edits):
    """Whether changed_links takes each of the page's edits, one at a time."""
    from motion_tool import content_module
    return content_module("motion_import.chain_edit").taken(package, links, edits)


def _base(pack, key):
    return dict(pack.base_pool(key)) if pack.pool_posture(key) is not None else {}


def _differs(pack, pools, saved):
    """lists of the whole pools {key: [{"clip", "weight"}]}; what saved, the lists before, takes out of a pool that lacks it in pack stays out."""
    lists = {}
    for key, rows in pools.items():
        base, now = _base(pack, key), {r["clip"]: r["weight"] for r in rows}
        out = {c for c, w in saved.get(key, {}).items() if not w}
        changed = {**{c: 0 for c in {*base, *out} - now.keys()}, **{c: w for c, w in now.items() if base.get(c) != w}}
        if changed:
            lists[key] = changed
    return lists


def _held(pack):
    """{action id: its clips}."""
    return {r["id"]: r.get("clips") or [] for r in pack.actions}


def _found(i, clips, pack):
    """{id: which of clips} of the motion switched as i in pack. Another version may give i to another motion, which then has none of the
    clips, or make several motions of it: each clip is looked for, the ones pack lacks last. Of actions that have one, the one that begins
    with it counts. A clip that is in no action goes with i, or is the id itself; one pack lacks goes with the first found."""
    held = _held(pack)
    holder = {clip: at for at, has in reversed(held.items()) for clip in has}
    holder.update({has[0]: at for at, has in held.items() if has})
    same = i in held and (holder.keys().isdisjoint(clips) or not set(clips).isdisjoint(held[i]))
    found = {i: []} if same else {}
    for clip in sorted(clips, key=lambda clip: clip not in pack.rules):
        at = next((at for at in found if clip in held.get(at, ())), None) or holder.get(clip)
        alone = clip in pack.rules and not same
        found.setdefault(at or (clip if alone else next(iter(found), clip)), []).append(clip)
    return found


class NotStored(ValueError):
    """Her file did not take a change, or cannot be read to make one on."""


class MotionEdits:
    def __init__(self, folder, config=None):
        self.folder, self.config = Path(folder), config

    def _file(self, character):
        """(what her file holds, whether it is there unread and must stay as it is)."""
        saved, unread = load_json(self.folder / f"{character}.json", LOG)
        return saved or {}, unread

    def _stored(self, character):
        saved, unread = self._file(character)
        if unread:
            raise NotStored("her file could not be read")
        return saved

    def kept(self, character):
        """Each of KEYS as her file holds it."""
        return _whole(self._stored(character))

    def _put(self, character, saved, **changes):
        """Her file after changes to saved, the _stored they were made on. A key it still lacks is one _take_over has yet to read from
        config.json."""
        after = {**saved, **changes}
        try:
            self.folder.mkdir(exist_ok=True)
            atomic_write_json(self.folder / f"{character}.json", after, 0o600, sort_keys=True)
        except OSError as error:
            raise NotStored(str(error)) from error
        return after

    def links(self, character):
        """The links she plays by: none while her file cannot be read."""
        return _whole(self._file(character)[0])["links"]

    def overrides(self, character, pack):
        """Her changed pools whole, and her blends, as the page shows them: {"pools", "blend_in"}."""
        return self._overrides(self.kept(character), pack)

    @staticmethod
    def _overrides(saved, pack):
        pools = {}
        for key, changed in saved["lists"].items():
            base = _base(pack, key)
            pools[key] = [{"clip": c, "weight": w} for c, w in {**base, **changed}.items() if w]
        return {"pools": pools, "blend_in": saved["blend"]}

    def apply(self, character, chooser):
        """Sets character's new chooser, made with her links, as the user left the rest."""
        pack, (saved, unread) = chooser.pack, self._file(character)
        if not unread:
            try:
                saved = self._take_over(character, saved, pack)
                switches, clips, held = _object(saved.get("switches")), _object(saved.get("clips")), _held(pack)
                unnoted = {i: held[i] for i in switches if i not in clips and held.get(i)}
                if unnoted:
                    saved = self._put(character, saved, clips={**clips, **unnoted})
            except (OSError, ValueError) as error:
                LOG.warning("motion edits of %s not read from config.json or not kept: %r", character, error)
        saved = _whole(saved)
        chooser.set_action_switches(self._table(self._switched(saved, pack), pack))
        chooser.set_motion_overrides(**self._overrides(saved, pack))

    @staticmethod
    def _switched(saved, pack):
        """{id: (on, the clips it switched)} of saved."""
        held = _held(pack)
        return {i: (on, saved["clips"].get(i, held.get(i, [i]))) for i, on in saved["switches"].items()}

    @staticmethod
    def _table(switched, pack):
        """{id or clip in pack: on}; of two switches of one motion, off counts."""
        table = {}
        for i, (on, clips) in switched.items():
            table.update((at, on and table.get(at, True)) for at in (*_found(i, clips, pack), *clips))
        return table

    def _after(self, switched, changes, pack):
        """switched after changes, {id: on}, each in place of what was kept of the same motion; what they leave of one goes on under the
        ids it has in pack. A motion pack lacks is forgotten when it is switched on, else its switch waits for it."""
        held, kept = _held(pack), {}

        def keep(i, on, clips):
            # The id may be another motion's in pack, whose switch is kept too: each clip then goes by itself.
            kept.update({i: (on, clips)} if i not in kept else {clip: (on, [clip]) for clip in clips if clip not in kept})
        for i, (on, clips) in switched.items():
            found = _found(i, clips, pack)
            if changes.keys().isdisjoint((i, *found, *clips)):
                keep(i, on, clips)
            elif i in held or i not in changes:
                for at, has in found.items():
                    if at not in changes:
                        keep(at, on, [c for c in has if c not in changes])
        return {**kept, **{i: (on, held.get(i, [i])) for i, on in self._changed(changes, pack).items()}}

    def put_switches(self, character, spatial, changes):
        """Keeps changes, {id: on}, and puts them in effect; the refused ones as [{"id", "reason"}]."""
        pack, before, saved = spatial.chooser.pack, spatial.chooser.switches, self._stored(character)
        switched = self._switched(_whole(saved), pack)
        after = self._after(switched, changes, pack)
        refused = [a for a in spatial.set_action_switches({**self._table(after, pack), **changes}) if a["id"] in changes]
        if refused:
            after = self._after(switched, {i: on for i, on in changes.items() if i not in {a["id"] for a in refused}}, pack)
            spatial.set_action_switches(self._table(after, pack))
        try:
            self._put(character, saved, switches={i: on for i, (on, _) in after.items()}, clips={i: clips for i, (_, clips) in after.items() if clips})
        except NotStored:
            spatial.set_action_switches(before)
            raise
        return refused

    @staticmethod
    def _changed(switches, pack):
        """switches without the package's own defaults."""
        default = {r["id"]: default_enabled(r) for r in pack.actions}
        return {i: on for i, on in switches.items() if on != default.get(i, True)}

    def put_overrides(self, character, spatial, overrides):
        """Keeps the whole {"pools", "blend_in"} and puts it in effect; what her package cannot take as [{"kind", "key", "reason"}]."""
        saved = self._stored(character)
        self._put(character, saved, lists=_differs(spatial.chooser.pack, overrides["pools"], _object(saved.get("lists"))), blend=overrides["blend_in"])
        return spatial.set_motion_overrides(overrides)

    def put_links(self, character, links):
        self._put(character, self._stored(character), links=links)

    def _take_over(self, character, saved, pack):
        """saved, her file, with what config.json held of her motions, copied once: her action switches and each chain switched off, as the
        action whose clips hold it, else by itself, while her file has no switches; her pools and blends while it has no lists."""
        if saved.keys() >= {"switches", "lists"} or self.config is None or not Path(self.config).is_file():
            return saved
        body = read_json(self.config)
        held = lambda key: _object(_object(body.get(key)).get(character))
        edits, old = {}, held("motion_overrides")
        if "switches" not in saved:
            switches = {i: on for i, on in held("action_switches").items() if type(on) is bool}
            for start in [c for c, on in _object(old.get("chains")).items() if on is False]:
                switches.update(dict.fromkeys([r["id"] for r in pack.actions if start in (r.get("clips") or ())] or [start], False))
            edits["switches"] = self._changed(switches, pack)
        if "lists" not in saved:
            number = lambda value: type(value) in (int, float)  # noqa: E731
            normal = old.get("normal")  # what an earlier version stored for the package's weight 1
            normal = normal if number(normal) and normal > 0 else 1
            pools = {key: [{**r, "weight": r["weight"] / normal} for r in rows] for key, rows in _object(old.get("pools")).items()
                     if isinstance(rows, list) and all(isinstance(r, dict) and isinstance(r.get("clip"), str) and number(r.get("weight"))
                                                       for r in rows)}
            edits.update(lists=_differs(pack, pools, {}), blend={c: s for c, s in _object(old.get("blend_in")).items() if number(s)})
        return self._put(character, saved, **edits) if any(edits.values()) else saved
