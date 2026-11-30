"""Rebuild a character package without the clips nothing plays, as edit.py rebuilds one; the source package keeps them all.

A clip stays when a pool draws it (a reviewed motion_library row's contexts, an event, idle tier, activity, fidget, speech
gesture or click reaction list, an intent, point_clip), when an action row that is neither default_enabled false (unless
required) nor unavailable names it, or the first available row of a section with no other such row, when a document outside ENTRIES names it (bases, references, bridges, bindings, seats, pose scenes,
composite entities, walks, turns, interactions, the bundle's default clip), or when a clip that stays names it (next, exit,
prepare_clips, idle_variants, auto_return_clip, family, source_clip_name, its visibility alias, any field of its entry). A
default-off or unavailable action row with a clip that stays keeps every clip it names; one whose clips all go is removed.
RECORDS name clips as provenance only. prune() does this on documents in memory, which the chain's prune stage builds with.
"""
from functools import partial
from pathlib import Path

from character import pack_rows
from character_library import Package, need, read_json, relative, write_json
import native_bundle
from ..common import canonical_json, reference as ref, sha256_bytes
from ..motion_graph import FILE as GRAPH, pack_graph, text
from ..package_copy import bump_patch, bundle_files, cloned_ref, finish, new_output, staged
from .edit import EDIT_SCHEMA, write_document

ARCHIVE = 'actor/manifest.json'
MAP = 'animation/intent-motion-map.json'
ACTIONS = ('animation/actions.json', 'interaction/actions.json')
# Where a document holds one entry per clip: (path to the container, '*' any key or index; then None for a dict keyed by
# clip, '=' for a list of clip names, or the field of each list row that names its clip). An entry goes with its clip.
ENTRIES = {
    ARCHIVE: [('clips', 'name'), ('derived_interactions', 'target_clip')],
    MAP: [('clips', None), ('motion_library', None), ('idle_tiers', '*', 'min_gap_s', None)],
    'animation/palette-contract.json': [('clips', 'name'), ('meshes', '*', 'visible_with_clips', '=')],
    'animation/supplemental-clips.json': [('clips', 'name')],
    'animation/clip-catalog.json': [('clips', 'name')],
    'animation/pose-families.json': [('clips', None)],
    'interaction/blend-times.json': [('clips', None)],
    'interaction/motion-metadata.json': [('clips', None)],
    'interaction/source-animator-parameters.json': [('clips', 'name')],
    'interaction/weapon-visibility-events.json': [('clips', 'name'), ('provenance', 'binding_proofs', 'native_clip')],
    'interaction/shared-interactions.json': [('visibility_aliases', None)],
    'interaction/composites.json': [('bindings', 'ownerClip')],
    'interaction/animated-shader-properties.json': [('tracks', 'clip'), ('controller_defaults', 'clips', 'clip'),
                                                    ('additional_controller_defaults', '*', 'clips', 'clip')],
}
# Documents no runtime reader opens: what they name records where a clip came from. They are left as they are.
RECORDS = frozenset({'interaction/source-motion-index.json', 'interaction/source-ui-migration-receipt.json',
                     'interaction/original-ui-motion-material.json', 'interaction/finite-step-provenance.json',
                     'interaction/source-motion-provenance.json', 'interaction/source-state-transitions.json',
                     'interaction/social-motion-families.json'})
# Action row labels, which may equal a clip name.
LABELS = {('id',), ('name',)}


def _entries(value, path, kind, at=()):
    """(position, clip) of each entry under value along path."""
    if path:
        head, rest = path[0], path[1:]
        if head == '*':
            items = value.items() if isinstance(value, dict) else enumerate(value) if isinstance(value, list) else ()
            for k, v in items: yield from _entries(v, rest, kind, at + (k,))
        elif isinstance(value, dict) and head in value:
            yield from _entries(value[head], rest, kind, at + (head,))
    elif kind is None and isinstance(value, dict):
        yield from ((at + (k,), k) for k in value)
    elif isinstance(value, list):
        for i, v in enumerate(value):
            name = v if kind == '=' else v.get(kind) if isinstance(v, dict) else None
            if isinstance(name, str): yield at + (i,), name


def _strings(value, at=()):
    """(position, string) of every dict key and string value under value."""
    if isinstance(value, dict):
        for k, v in value.items():
            yield at + (k,), k
            yield from _strings(v, at + (k,))
    elif isinstance(value, list):
        for i, v in enumerate(value): yield from _strings(v, at + (i,))
    elif isinstance(value, str):
        yield at, value


def _owner(entries, at):
    """The clip whose entry holds position at, else None."""
    for i in range(len(at), 0, -1):
        if at[:i] in entries: return entries[at[:i]]
    return None


def references(names, docs, clip_docs, default_clip):
    """(roots, {clip: clips its entries name}) of documents docs ({'<section>/<file>' or ARCHIVE: document}) and clip_docs
    ({clip: actor clip document}); names: the archive's clips. Action rows are left to rows()."""
    roots, edges = {default_clip} & names, {}
    for key, doc in docs.items():
        if key in RECORDS or key in ACTIONS or key == 'animation/' + GRAPH: continue
        entries = {at: clip for path in ENTRIES.get(key, []) for at, clip in _entries(doc, path[:-1], path[-1])}
        for at, s in _strings(doc):
            if s not in names: continue
            # An entry's own key or name field gives owner == s; a dict-keyed entry's string value shares the key's position.
            owner = _owner(entries, at)
            if owner is None: roots.add(s)
            elif owner != s: edges.setdefault(owner, set()).add(s)
    for clip, doc in clip_docs.items():
        edges.setdefault(clip, set()).update(s for _, s in _strings(doc) if s in names and s != clip)
    m = docs.get(MAP, {})
    roots |= {c for c, r in (m.get('motion_library') or {}).items() if r.get('reviewed') is True and r.get('contexts')} & names
    roots |= {c for c, r in (m.get('clips') or {}).items() if r.get('intents')} & names
    return roots, edges


def rows(names, docs):
    """[(row, clips it names)] of every action row."""
    return [(row, {s for at, s in _strings(row) if s in names and at not in LABELS})
            for key in ACTIONS for row in (docs.get(key) or {}).get('actions', [])]


def named(names, docs):
    """The clips of names that a runtime document of docs names anywhere."""
    out = {s for key, doc in docs.items() if key not in RECORDS and key not in ACTIONS and key != 'animation/' + GRAPH
           for _, s in _strings(doc) if s in names}
    return out.union(*(clips for _, clips in rows(names, docs)))


def default_on(row):
    """As agentd's chooser switches a row the user has not set: a required row is on whatever its default."""
    return row.get('required_reason') is not None or row.get('default_enabled') is not False


def off(row):
    """An unavailable or not default_on row that plays clips of its own; it goes when they all do."""
    return (row.get('unavailable_reason') is not None or not default_on(row)) and bool(row.get('clips'))


def kept_clips(names, docs, clip_docs, default_clip):
    """The clips of names that stay (see the module docstring)."""
    roots, edges = references(names, docs, clip_docs, default_clip)
    actions = rows(names, docs)
    for row, named in actions:
        if not off(row): roots |= named
    # The chooser keeps the first available row of a section on when none is default_on.
    available = [(row, named) for row, named in actions if row.get('unavailable_reason') is None
                 and set(row.get('clips') or []) | set(row.get('required_clips') or []) <= names]
    for section in {row['section'] for row, _ in available}:
        own = [(row, named) for row, named in available if row['section'] == section]
        if not any(default_on(row) for row, _ in own): roots |= own[0][1]
    kept, todo = set(), list(roots)
    while True:
        while todo:
            c = todo.pop()
            if c not in kept: kept.add(c); todo.extend(edges.get(c, ()))
        todo = [c for row, named in actions if off(row) and kept & set(row['clips']) for c in named - kept]
        if not todo: return kept


def prune_documents(docs, pruned):
    """Removes every entry of a clip in pruned from docs and each off() action row whose clips are all in pruned.
    Returns (keys of the documents changed, ids of the rows removed)."""
    changed, removed = set(), []
    names = {c['name'] for c in docs[ARCHIVE]['clips']}
    for key, paths in ENTRIES.items():
        if key not in docs: continue
        for path in paths:
            # Deepest first: deleting a row shifts the indices after it.
            for at, clip in sorted(_entries(docs[key], path[:-1], path[-1]), key=lambda x: x[0], reverse=True):
                if clip not in pruned: continue
                parent = docs[key]
                for k in at[:-1]: parent = parent[k]
                del parent[at[-1]]; changed.add(key)
    for key in ACTIONS:
        if key not in docs: continue
        # A row may name a clip the archive lacks; only its archived clips decide.
        gone = [r for r in docs[key]['actions'] if off(r) and (own := set(r['clips']) & names) and own <= pruned]
        if gone:
            docs[key]['actions'] = [r for r in docs[key]['actions'] if r not in gone]
            removed += [r['id'] for r in gone]; changed.add(key)
    return changed, removed


def prune(docs, clip_docs, default_clip):
    """Removes from docs (as references() reads them, ARCHIVE among them) the clips kept_clips leaves out, with their entries
    and rows. Returns (kept, pruned, keys of the documents changed, ids of the rows removed)."""
    names = {c['name'] for c in docs[ARCHIVE]['clips']}
    kept = kept_clips(names, docs, clip_docs, default_clip); pruned = names - kept
    changed, removed = prune_documents(docs, pruned)
    # A runtime document still naming a removed clip would fail where it is read.
    need(not named(names, docs) & pruned, 'pruned_clip_still_named')
    return kept, pruned, changed, removed


def doomed_files(clip_docs, kept, pruned):
    """The files under the archive's folder of the clips in pruned that no clip in kept shares (a derived clip reads its
    source's keys)."""
    def files(doc):
        return {doc[k]['file'] for k in ('keys', 'oracle') if k in doc} | {doc['base'][k]['file'] for k in ('keys', 'bones') if 'base' in doc}
    shared = set().union(*(files(clip_docs[c]) for c in kept if c in clip_docs))
    return set().union(*(files(clip_docs[c]) for c in pruned)) - shared


def prune_package(package_root, output):
    """Clone the package to the NEW directory output without the clips kept_clips leaves out, the version's patch bumped;
    it is not published. Returns the provenance/edit-<16hex>.json document, which names each removed clip and action row."""
    package = Package(package_root, deep=False); output = new_output(package, output)
    with staged(package, output, '.prune-') as stage:
        reference = partial(cloned_ref, package, stage)
        definition = read_json(stage/'character.json'); runtime = stage/Path(package.native_ref['file']).parent
        native_path = stage/package.native_ref['file']; native = read_json(native_path); entry = native['characters'][0]
        archive_path = runtime/relative(entry['actor_archive']['file']); base = archive_path.parent
        pack_path = runtime/relative(entry['presentation']['file']); pack = read_json(pack_path); presentation_dir = pack_path.parent
        palette = pack_rows.single(pack, 'animation', 'palette_contract')
        paths = {f'{s}/{n}': pack_rows.resolve(presentation_dir/s, n) for s in ('animation', 'interaction') for n in pack_rows.names(pack, s)}
        # ENTRIES knows the palette contract by this key whatever its file name.
        paths['animation/palette-contract.json'] = pack_rows.resolve(presentation_dir/'animation', palette); paths[ARCHIVE] = archive_path
        docs = {k: read_json(p) for k, p in paths.items()}
        archive = docs[ARCHIVE]; files = {c['name']: c['file'] for c in archive['clips']}
        clip_docs = {c['name']: read_json(base/relative(c['file'])) for c in archive['clips']}
        kept, pruned, changed, removed = prune(docs, clip_docs, entry['default_clip'])
        need(pruned, 'nothing_to_prune')
        # The Windows frame table names clip keys and oracles of its own; they stay until it is built again without them.
        framed = set()
        if native_bundle.VULKAN[0] in entry:
            frame = entry[native_bundle.VULKAN[0]]['file']; folder = (runtime/relative(frame)).parent.parent
            framed = {(folder/n).relative_to(base).as_posix() for n, _, _ in native_bundle.vulkan_blobs((runtime/relative(frame)).read_bytes())
                      if (folder/n).is_relative_to(base)}
        doomed = [base/relative(f) for f in (doomed_files(clip_docs, kept, pruned) - framed) | {files[c] for c in pruned}]
        # A release package ships without oracle files.
        for p in doomed: p.unlink(missing_ok=True)
        for key in changed: write_document(paths[key], docs[key])
        if 'animation/palette-contract.json' in changed and 'animation/supplemental-clips.json' in docs:
            # It hashes the palette contract this rewrote.
            supplemental = docs['animation/supplemental-clips.json']
            if supplemental.pop('base_contract_sha256', None) is not None: write_json(paths['animation/supplemental-clips.json'], supplemental)
        if 'animation/' + GRAPH in paths:
            graph = paths['animation/' + GRAPH]
            graph.write_text(text(pack_graph(package.id, pack_path, archive_path, previous=read_json(graph))), encoding='utf-8')
        for section in ['animation', 'interaction']: pack[section]['data'] = [dict(file=x) for x in pack_rows.names(pack, section)]
        pack['animation']['palette_contract'] = dict(file=palette)
        write_json(pack_path, pack); entry['presentation'] = ref(pack_path, runtime); entry['actor_archive'] = ref(archive_path, runtime)
        native_bundle.prune(runtime, native)
        rows_by_file = {x['file']: x for x in native['files']}
        native['files'] = [dict(rows_by_file[r['file']], **r) for r in bundle_files(runtime, native_path, reference)]
        write_json(native_path, native); native_bundle.verify(runtime)
        definition['components']['render']['native_bundle'] = ref(native_path, stage)
        definition['version'] = bump_patch(definition['version'])
        report = dict(schema=EDIT_SCHEMA, character=package.id, op='prune', previous_version=package.version,
                      previous_package_sha256=package.sha256, clips=sorted(pruned), actions_removed=removed)
        write_json(stage/'provenance'/('edit-'+sha256_bytes(canonical_json(report))[:16]+'.json'), report)
        finish(stage, definition, output, reference)
        return report
