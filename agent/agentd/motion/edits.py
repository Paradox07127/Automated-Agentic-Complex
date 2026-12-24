"""What the user changed of each character's motions, kept apart from her package and laid over it: <state directory>/motion-edits/
<character>.json, {"switches", "lists", "blend", "links"}, each only what differs from her package. switches: {id: on}, an id an action's,
or the first clip of a chain that no action holds. lists: {pool: {clip: weight}}, a clip the package's pool lacks being added, 0 taking one
out. blend: {clip: seconds into it}. links: {clip: {"next", "exit", "hold_seconds"}}, None for none."""
import logging
from pathlib import Path

from character_library import CHAIN_LINKS, MOTION_MAP, read_json
from fsutil import atomic_write_json
from infra.set_aside import load_json
from motion.catalog import DANCE_CLIP

LOG = logging.getLogger(__name__)
KEYS = ("switches", "lists", "blend", "links")


def _object(value):
    return value if isinstance(value, dict) else {}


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
    """package's motion graph under links, without the dances the renderers need in the package's file."""
    if links:
        from motion_tool import content_module
        graph = content_module("motion_import.chain_edit").graph(package, links)
    else:
        graph = read_json(package.root / "animation/motion-graph.json")
    hers = lambda clips: {clip: value for clip, value in clips.items() if not clip.startswith(DANCE_CLIP)}  # noqa: E731
    return {**graph, "clips": [clip for clip in graph["clips"] if not clip["name"].startswith(DANCE_CLIP)],
            "chains": hers(graph["chains"]), "poses": hers(graph["poses"])}


def changed_links(package, links, edits):
    """links after the page's edits, one or more; a PackageError with its problems when the chains they make do not play."""
    from motion_tool import content_module
    return content_module("motion_import.chain_edit").change(package, links, edits)


def _base(pack, key):
    return dict(pack.base_pool(key)) if pack.pool_posture(key) is not None else {}


def _differs(pack, pools):
    """lists of the whole pools {key: [{"clip", "weight"}]}."""
    lists = {}
    for key, rows in pools.items():
        base, now = _base(pack, key), {r["clip"]: r["weight"] for r in rows}
        changed = {**{c: 0 for c in base if c not in now}, **{c: w for c, w in now.items() if base.get(c) != w}}
        if changed:
            lists[key] = changed
    return lists


class NotStored(Exception):
    """A change her file did not take."""


class MotionEdits:
    def __init__(self, folder, config=None):
        self.folder, self.config = Path(folder), config

    def _file(self, character):
        """(what her file holds, whether it is there unread and must stay as it is)."""
        saved, unread = load_json(self.folder / f"{character}.json", LOG)
        return saved or {}, unread

    def _load(self, character):
        saved = self._file(character)[0]
        return {key: _object(saved.get(key)) for key in KEYS}

    def _put(self, character, **changes):
        """A key her file still lacks after it is one _take_over has yet to read from config.json."""
        saved, unread = self._file(character)
        if unread:
            raise NotStored("her file could not be read")
        try:
            self.folder.mkdir(exist_ok=True)
            atomic_write_json(self.folder / f"{character}.json", {**saved, **changes}, 0o600, sort_keys=True)
        except OSError as error:
            raise NotStored(str(error)) from error

    def links(self, character):
        return self._load(character)["links"]

    def overrides(self, character, pack):
        """Her changed pools whole, and her blends, as the page shows them: {"pools", "blend_in"}."""
        saved = self._load(character)
        pools = {}
        for key, changed in saved["lists"].items():
            base = _base(pack, key)
            pools[key] = [{"clip": c, "weight": w} for c, w in {**base, **changed}.items() if w]
        return {"pools": pools, "blend_in": saved["blend"]}

    def apply(self, character, chooser):
        """Sets character's new chooser, made with her links, as the user left the rest."""
        try:
            self._take_over(character, chooser.pack)
        except (OSError, ValueError, NotStored) as error:
            LOG.warning("motion edits of %s not read from config.json: %r", character, error)
        chooser.set_action_switches(self._load(character)["switches"])
        chooser.set_motion_overrides(**self.overrides(character, chooser.pack))

    def put_switches(self, character, spatial, changes):
        """Keeps changes, {id: on}, and puts them in effect; the refused ones as [{"id", "reason"}]. A motion she no longer has
        is forgotten when it is switched on, and one she lacks for a while keeps its switch."""
        saved, before = self._load(character)["switches"], spatial.chooser.switches
        refused = [a for a in spatial.set_action_switches({**saved, **changes}) if a["id"] in changes]
        out = {a["id"] for a in refused}
        try:
            self._put(character, switches=self._switches(saved, {i: on for i, on in changes.items() if i not in out},
                                                         spatial.chooser.pack))
        except NotStored:
            spatial.set_action_switches(before)
            raise
        return refused

    @staticmethod
    def _switches(saved, changes, pack):
        """Changes over saved, without the package's own defaults. A saved id the package lacks stays: Library.install publishes a
        new package before it imports the user's motions into it again."""
        default = {r["id"]: r.get("default_enabled") is not False for r in pack.actions}
        return {i: on for i, on in {**saved, **changes}.items() if on != default.get(i, True if i in changes else None)}

    def put_overrides(self, character, spatial, overrides):
        """Keeps the whole {"pools", "blend_in"} and puts it in effect; what her package cannot take as [{"kind", "key", "reason"}]."""
        self._put(character, lists=_differs(spatial.chooser.pack, overrides["pools"]), blend=overrides["blend_in"])
        return spatial.set_motion_overrides(overrides)

    def put_links(self, character, links):
        self._put(character, links=links)

    def _take_over(self, character, pack):
        """Copies once what config.json held of her motions: her action switches and each chain switched off, as the action whose
        clips hold it, else by itself, while her file has no switches; her pools and blends while it has no lists."""
        saved, unread = self._file(character)
        if unread or saved.keys() >= {"switches", "lists"} or self.config is None or not Path(self.config).is_file():
            return
        body = read_json(self.config)
        held = lambda key: _object(_object(body.get(key)).get(character))
        edits, old = {}, held("motion_overrides")
        if "switches" not in saved:
            switches = {i: on for i, on in held("action_switches").items() if type(on) is bool}
            for start in [c for c, on in _object(old.get("chains")).items() if on is False]:
                switches.update(dict.fromkeys([r["id"] for r in pack.actions if start in (r.get("clips") or ())] or [start], False))
            edits["switches"] = self._switches(switches, {}, pack)
        if "lists" not in saved:
            number = lambda value: type(value) in (int, float)  # noqa: E731
            normal = old.get("normal")  # what an earlier version stored for the package's weight 1
            normal = normal if number(normal) and normal > 0 else 1
            pools = {key: [{**r, "weight": r["weight"] / normal} for r in rows] for key, rows in _object(old.get("pools")).items()
                     if isinstance(rows, list) and all(isinstance(r, dict) and isinstance(r.get("clip"), str) and number(r.get("weight"))
                                                       for r in rows)}
            edits.update(lists=_differs(pack, pools), blend={c: s for c, s in _object(old.get("blend_in")).items() if number(s)})
        if any(edits.values()):
            self._put(character, **edits)

    def take_links(self, library, packages):
        """Moves the chain edits an earlier version kept in installed packages of library and in their import records into her links."""
        for package in packages:
            try:
                self._take_links(library, package)
            except Exception:  # one package's edits must not keep agentd from starting
                LOG.exception("motion chains of %s not taken over", package.id)

    def _take_links(self, library, package):
        from motion_tool import drop_chains
        links, edits = {}, library.read_imports(package.id, "motion").get("chain_edits", ())
        if edits:
            names = {row["name"] for row in read_json(package.resolve(package.native_entry["actor_archive"]))["clips"]}
            rows = read_json(package.root / MOTION_MAP)["clips"]
        for clip, field, value in edits:
            # One that waits for a clip she lacks is kept; one her map lacks though its clips are there was refused.
            waits = clip not in names or field != "hold_seconds" and value is not None and value not in names
            if waits or rows.get(clip, {}).get(field) == value:
                links.setdefault(clip, {})[field] = value
        rewrote = False
        if package.root.joinpath(MOTION_MAP)._file() is not None:
            shipped = package.shipped(MOTION_MAP)["clips"]
            for clip, row in read_json(package.root / MOTION_MAP)["clips"].items():
                own = shipped.get(clip, {})
                if fields := {f: row.get(f) for f in CHAIN_LINKS if row.get(f) != own.get(f)}:
                    rewrote = True
                    links[clip] = {**links.get(clip, {}), **fields}
        if links:
            self.put_links(package.id, {**links, **self.links(package.id)})
            drop_chains(library, package, rewrote)
