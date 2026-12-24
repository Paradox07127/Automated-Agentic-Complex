"""Apply a motion-chain proposal (endfield-motion-chain-proposal/v1) in a character's overlay stage, as edit.py edits one.

An edit rewrites a clip's intent-motion-map next, exit or hold_seconds. A chain is a motion-graph
chains key and the clips the graph shows from it (shown_chain); replace and insert at index i (>= 1) rewrite the next
of its clip i-1, a held loop's exit, and lead the placed clip on to what followed. restore, only as the first edit, puts
every clip's next, exit and hold and every action row's required_clips and duration back as the package ships them, and an
imported clip's as its import wrote them (no link, one cycle). The set edits right after it are
Package.chain_edits of a state the package was in, whose chains are not checked again: edits that were fine one after the other
can be refused together. No change breaks a rule the renderer loads the map by. No walk the edits change, from any clip, repeats a clip along next, else exit. Each chain the edits
change, from a clip nothing leads to, a pooled clip or an action row's clip, is checked as the builder checks its own: it comes
to rest in the stance it starts in; a new link keeps the stance; a pooled standing chain passes check_families; an action row's clip stays
a chains key. Any problem refuses the whole proposal. An action row whose clip's chain changes takes the new chain's required_clips
and duration, as build_original_agent_motion writes them.
"""
import copy
from itertools import takewhile
import math
from pathlib import Path

from character import pack_rows
from character_library import CHAIN_LINKS, MOTION_MAP, PackageError, need, read_json
from ..motion_families import chain_timing, check_families, pooled, walk_exits
from ..motion_graph import FILE as GRAPH, chain_of, pack_graph, policy_chain, write_graph
from ..pose_family import SCHEMA as POSE_FAMILIES
from .edit import EDIT_SCHEMA, write_document

SCHEMA = 'endfield-motion-chain-proposal/v1'
# The fields of each op besides 'op'; a set edit names at least one of CHAIN_LINKS' keys, None for none.
FIELDS = dict(set={'clip'}, replace={'chain', 'index', 'clip'}, insert={'chain', 'index', 'clip'})


class Refused(PackageError):
    """problems: [{edit: index into the proposal's edits or None, reason}]."""
    def __init__(self, problems):
        super().__init__('chain_refused')
        self.problems = problems


def number(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)


def held(clip, entries):
    return (entries.get(clip) or {}).get('hold_policy') == 'while_requested'


def shown_chain(clip, entries, returns):
    """The clips motion_graph's chain_with_exits shows from clip: chain_of, going on from a held loop's exit."""
    return policy_chain(clip, lambda c: returns.get(c) or (entries.get(c) or {}).get('next') or held(c, entries) and entries[c].get('exit'))


def lead_on(clip, following, entries):
    entry = entries.setdefault(clip, {})
    if not held(clip, entries): entry['next'] = following
    else:
        entry['exit'] = following
        if entry.get('next'): entry['next'] = following


def apply(edit, entries, clips, returns, keys, game_clips):
    """Applies one edit to the intent-motion-map clips; raises PackageError with its reason. game_clips keep the game's hold."""
    op = edit.get('op') if isinstance(edit, dict) else None
    need(op in FIELDS and FIELDS[op] <= set(edit) <= FIELDS[op] | {'op'} | (set(CHAIN_LINKS) if op == 'set' else set()), 'bad_edit')
    need(op != 'set' or set(edit) & set(CHAIN_LINKS), 'bad_edit')
    clip = edit['clip']; need(isinstance(clip, str), 'bad_edit'); need(clip in clips, 'unknown_clip:' + clip)
    if op == 'set':
        for key in ('next', 'exit'):
            if edit.get(key) is not None:
                need(isinstance(edit[key], str), 'bad_edit'); need(edit[key] in clips, 'unknown_clip:' + edit[key])
        need(edit.get('next') in (None, returns.get(clip, edit.get('next'))), 'source_return:' + clip)
        need('hold' not in edit or clip not in game_clips, 'game_clip:' + clip)
        hold = edit.get('hold')
        need(hold is None or number(hold) and hold >= 0 and clips[clip]['loop'], 'bad_hold')
        entry = entries.setdefault(clip, {})
        for key, field in CHAIN_LINKS.items():
            if key in edit:
                if edit[key] is None: entry.pop(field, None)
                else: entry[field] = edit[key]
    else:
        chain, index = edit['chain'], edit['index']
        need(isinstance(chain, str) and isinstance(index, int) and not isinstance(index, bool), 'bad_edit')
        need(chain in keys, 'unknown_chain:' + chain)
        segments = shown_chain(chain, entries, returns)
        after = index + (op == 'replace')
        need(1 <= index < len(segments) + (op == 'insert'), 'bad_index')
        need(clip not in segments[:index] + segments[after:], 'cycle:' + clip)
        before, following = segments[index - 1], segments[after] if after < len(segments) else None
        need(before not in returns, 'source_return:' + before)
        need(returns.get(clip, following) == following, 'source_return:' + clip)
        lead_on(before, clip, entries)
        if following: lead_on(clip, following, entries)
        elif not held(clip, entries): entries.setdefault(clip, {}).pop('next', None)


def put_back(row, shipped, fields):
    for field in fields:
        row.pop(field, None)
        if field in shipped: row[field] = shipped[field]


def restore_links(entries, shipped):
    """entries, shipped: the intent-motion-map clips now and in the package file."""
    for clip in list(entries):
        put_back(entries[clip], shipped.get(clip, {}), CHAIN_LINKS.values())
        # A row an edit made for a clip the package has none for.
        if not entries[clip] and clip not in shipped: del entries[clip]


def problems_of(mapping, loaded, before, metadata, families, actions, returns, clips, graphs):
    """The reasons mapping breaks: its clips' rows against loaded's for the renderer's rules, its chains against before's for the rest."""
    entries, found = mapping['clips'], []
    def add(reason):
        if reason not in found: found.append(reason)
    stance = lambda clip, key: (metadata.get(clip) or {}).get(key, 'stand')
    names = set(clips) | set(entries)
    walks = lambda rows: {c: walk_exits(c, rows, returns) for c in names}
    old, new = walks(before), walks(entries)
    reached = {x for c in names for x in [returns.get(c), (entries.get(c) or {}).get('next'), (entries.get(c) or {}).get('exit')] if x and x != c}
    drawn, rows = pooled(mapping), {c for row in actions for c in row.get('clips') or []}
    links = {pair for path, _ in old.values() for pair in zip(path, path[1:])}
    # Every clip of a cycle is reached from another, so the cycle check cannot wait for the chains' starts.
    for start, walk in walks(loaded).items():
        if new[start][1] and new[start] != walk: add('cycle:' + start)
    for start in (c for c in sorted(names) if new[c] != old[c] and not new[c][1] and (c not in reached or c in drawn or c in rows)):
        path = new[start][0]
        for a, b in zip(path, path[1:]):
            if (a, b) not in links and stance(a, 'stance_end') != stance(b, 'stance_start'): add('stance_breaks:%s>%s' % (a, b))
        if stance(path[-1], 'stance_end') != stance(start, 'stance_start'):
            add('no_return:' + start)
        elif families and start in drawn and start in metadata:
            try: check_families(families, mapping, metadata, {start}, returns)
            except ValueError as error: add(str(error))
    # A clip with a next leaves by its exit only when interrupted, which the walks above do not take.
    for a in sorted(names):
        b = (entries.get(a) or {}).get('exit')
        if b and b != (loaded.get(a) or {}).get('exit') and stance(a, 'stance_end') != stance(b, 'stance_start'):
            add('stance_breaks:%s>%s' % (a, b))
    # The renderer's motion_graph.cpp read refuses the whole map over one of these; a held loop that exits to itself is a cycle above.
    variants = {v: loop for loop, e in entries.items() for v in e.get('idle_variants') or []}
    for clip in sorted(entries):
        entry, was = entries[clip], loaded.get(clip) or {}
        following, leaving, hold = entry.get('next'), entry.get('exit'), entry.get('hold_seconds')
        relinked = (following, leaving) != (was.get('next'), was.get('exit'))
        if held(clip, entries):
            if relinked and following and following != leaving: add('held_exit:' + clip)
            path = chain_of(leaving, entries, {})
            if path != chain_of(was.get('exit'), loaded, {}) and any(held(c, entries) for c in path if c != clip): add('held_reentry:' + clip)
        if following != was.get('next') and following != variants.get(clip, following): add('variant_return:' + clip)
        if entry.get('complete_on_enter') and (following or hold is not None) and (following, hold) != (was.get('next'), was.get('hold_seconds')):
            add('resting_loop:' + clip)
    for clip in sorted(rows & set(graphs[0]['chains']) - set(graphs[1]['chains'])): add('chain_key_lost:' + clip)
    return found


def plan(package, proposal):
    """(documents: {section/file: rewritten document}, the rewritten motion graph or None); raises Refused."""
    refused = lambda reason: Refused([dict(edit=None, reason=reason)])
    if not (isinstance(proposal, dict) and set(proposal) == {'schema', 'character', 'package_key', 'edits'} and proposal['schema'] == SCHEMA
            and proposal['character'] == package.id and isinstance(proposal['edits'], list) and proposal['edits']):
        raise refused('bad_proposal')
    if proposal['package_key'] != package.key_text: raise refused('stale')
    root = package.root
    pack_path, archive_path = root/package.native_entry['presentation']['file'], root/package.native_entry['actor_archive']['file']
    pack = read_json(pack_path); animation, interaction = root/'animation', root/'interaction'
    mapping = read_json(animation/'intent-motion-map.json')
    metadata = read_json(interaction/'motion-metadata.json')['clips']
    acted = {name: read_json(root/name) for name in ['animation/actions.json', 'interaction/actions.json']}
    actions = [row for document in acted.values() for row in document['actions']]
    families = next((d for d in (read_json(pack_rows.resolve(root, x)) for x in pack_rows.names(pack, 'animation')) if d.get('schema') == POSE_FAMILIES), None)
    rules = {r['name']: r for r in read_json(pack_rows.resolve(root, pack_rows.single(pack, 'animation', 'palette_contract')))['clips']}
    if (animation/'supplemental-clips.json').exists():
        rules.update({r['name']: r for r in read_json(animation/'supplemental-clips.json')['clips']})
    returns = {n: r['auto_return_clip'] for n, r in rules.items() if r.get('auto_return_clip')}
    clips = {r['name']: r for r in read_json(archive_path)['clips']}
    previous = read_json(animation/GRAPH) if (animation/GRAPH).exists() else None
    graph_of = lambda m: pack_graph(package.id, pack_path, archive_path, {'intent-motion-map.json': m}, previous=previous)
    old = graph_of(mapping); edited = copy.deepcopy(mapping)
    game_clips = {c['name'] for c in old.get('clips', []) if c.get('origin') == 'game'}
    edits, state = proposal['edits'], 0
    restoring = edits[0] == dict(op='restore')
    if restoring:
        restore_links(edited['clips'], package.shipped(MOTION_MAP)['clips'])
        state = 1 + len(list(takewhile(lambda edit: isinstance(edit, dict) and edit.get('op') == 'set', edits[1:])))
    loaded = copy.deepcopy(edited['clips'])

    def run(first, last):
        problems = []
        for i, edit in enumerate(edits[first:last], first):
            try: apply(edit, edited['clips'], clips, returns, old['chains'], game_clips)
            except PackageError as error: problems.append(dict(edit=i, reason=str(error)))
        if problems: raise Refused(problems)
    run(int(restoring), state)
    before = copy.deepcopy(edited['clips'])
    if restoring: old = graph_of(edited)
    run(state, len(edits))
    new = graph_of(edited) if state < len(edits) else old
    if restoring and previous is not None:
        # pack_graph recomputes every edge's blend by today's rules, which need not be the ones the package was built with.
        shipped = package.shipped('animation/' + GRAPH)
        if (edited == package.shipped(MOTION_MAP) and read_json(interaction/'blend-times.json') == package.shipped('interaction/blend-times.json')
                and [c['name'] for c in new['clips']] == [c['name'] for c in shipped['clips']]): new = shipped
    problems = [dict(edit=None, reason=r) for r in problems_of(edited, loaded, before, metadata, families, actions, returns, clips, (old, new))]
    if problems: raise Refused(problems)
    retimed = copy.deepcopy(acted)
    if restoring:
        for name, document in retimed.items():
            shipped = {row['id']: row for row in package.shipped(name)['actions']}
            for row in document['actions']:
                put_back(row, shipped.get(row['id']) or dict(duration=clips[row['clips'][0]]['length']), ('required_clips', 'duration'))
    for row in [row for document in retimed.values() for row in document['actions'] if len(row.get('clips') or []) == 1]:
        chain = shown_chain(row['clips'][0], edited['clips'], returns)
        if chain != shown_chain(row['clips'][0], loaded, returns): row.update(chain_timing(chain, {c: clips[c]['length'] for c in chain}))
    current = {'animation/intent-motion-map.json': mapping, **acted}
    documents = {k: v for k, v in {'animation/intent-motion-map.json': edited, **retimed}.items() if v != current[k]}
    return documents, new if previous is not None else None


def chain_package(package, stage, proposal):
    """Write the documents the proposal changes into stage, the overlay package reads (package_copy.overlay_stage); returns the
    endfield-motion-edit/v1 report.

    Raises Refused with the proposal's problems, writing nothing."""
    documents, graph = plan(package, proposal)
    stage = Path(stage)
    for name, document in documents.items(): write_document(stage/name, document)
    if graph is not None:
        (stage/'animation').mkdir(parents=True, exist_ok=True)
        write_graph(stage, graph)
    return dict(schema=EDIT_SCHEMA, character=package.id, op='chain', edits=proposal['edits'], previous_version=package.version)
