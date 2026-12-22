"""Apply a motion-chain proposal (endfield-motion-chain-proposal/v1) in a character's overlay stage, as edit.py edits one.

An edit rewrites a clip's intent-motion-map next, exit or hold_seconds, or its blend-times blend_in_s. A chain is a
motion-graph chains key and the clips the graph shows from it (shown_chain); replace and insert at index i (>= 1) rewrite the next
of its clip i-1, a held loop's exit, and lead the placed clip on to what followed. restore, the only edit of its proposal, puts
every clip's next, exit and hold and every action row's required_clips and duration back as the package ships them, and an
imported clip's as its import wrote them (no link, one cycle); it is not checked. No change breaks a rule
the renderer loads the map by. No walk the edits change, from any clip, repeats a clip along next, else exit. Each chain the edits
change, from a clip nothing leads to, a pooled clip or an action row's clip, is checked as the builder checks its own: it comes
to rest in the stance it starts in; a new link keeps the stance; a pooled standing chain passes check_families; an action row's clip stays
a chains key. Any problem refuses the whole proposal. An action row whose clip's chain changes takes the new chain's required_clips
and duration, as build_original_agent_motion writes them.
"""
import copy
import math
from pathlib import Path

from character import pack_rows
from character_library import CHAIN_LINKS, MOTION_MAP, PackageError, need, read_json
from ..motion_families import chain_timing, check_families, pooled, walk_exits
from ..motion_graph import FILE as GRAPH, chain_of, pack_graph, policy_chain, write_graph
from ..pose_family import SCHEMA as POSE_FAMILIES
from .edit import EDIT_SCHEMA, write_document

SCHEMA = 'endfield-motion-chain-proposal/v1'
MAX_BLEND_S = 2.0
# The fields of each op besides 'op'; a set edit names at least one of SET_FIELDS, each the intent-motion-map field it writes.
FIELDS = dict(set={'clip'}, replace={'chain', 'index', 'clip'}, insert={'chain', 'index', 'clip'}, blend={'clip', 'seconds'})
SET_FIELDS = dict(next='next', exit='exit', hold='hold_seconds')
NO_CHANGES = dict(chains_added=[], chains_removed=[], chains_changed=[])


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


def apply(edit, entries, blends, clips, returns, keys, game_clips=()):
    """Applies one edit to the intent-motion-map clips and blend-times clips; raises PackageError with its reason. game_clips keep
    the game's hold and blend."""
    op = edit.get('op') if isinstance(edit, dict) else None
    need(op in FIELDS and FIELDS[op] <= set(edit) <= FIELDS[op] | {'op'} | (set(SET_FIELDS) if op == 'set' else set()), 'bad_edit')
    need(op != 'set' or set(edit) & set(SET_FIELDS), 'bad_edit')
    clip = edit['clip']; need(isinstance(clip, str), 'bad_edit'); need(clip in clips, 'unknown_clip:' + clip)
    if op == 'set':
        for key in ('next', 'exit'):
            if edit.get(key) is not None:
                need(isinstance(edit[key], str), 'bad_edit'); need(edit[key] in clips, 'unknown_clip:' + edit[key])
        need(edit.get('next') is None or clip not in returns, 'source_return:' + clip)
        need('hold' not in edit or clip not in game_clips, 'game_clip:' + clip)
        hold = edit.get('hold')
        need(hold is None or number(hold) and hold >= 0 and clips[clip]['loop'], 'bad_hold')
        entry = entries.setdefault(clip, {})
        for key, field in SET_FIELDS.items():
            if key in edit:
                if edit[key] is None: entry.pop(field, None)
                else: entry[field] = edit[key]
    elif op == 'blend':
        need(clip not in game_clips, 'game_clip:' + clip)
        need(number(edit['seconds']) and 0 <= edit['seconds'] <= MAX_BLEND_S, 'bad_blend')
        blends.setdefault(clip, {}).update(blend_in_s=edit['seconds'], source='motion chain edit')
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
        put_back(entries[clip], shipped.get(clip, {}), CHAIN_LINKS)
        # A row an edit made for a clip the package has none for.
        if not entries[clip] and clip not in shipped: del entries[clip]


def problems_of(mapping, before, metadata, families, actions, returns, clips, graphs):
    """The reasons the changed chains of mapping (its clips against before) break."""
    entries, found = mapping['clips'], []
    def add(reason):
        if reason not in found: found.append(reason)
    stance = lambda clip, key: (metadata.get(clip) or {}).get(key, 'stand')
    names = set(clips) | set(entries)
    old = {c: walk_exits(c, before, returns) for c in names}; new = {c: walk_exits(c, entries, returns) for c in names}
    reached = {x for c in names for x in [returns.get(c), (entries.get(c) or {}).get('next'), (entries.get(c) or {}).get('exit')] if x and x != c}
    drawn, rows = pooled(mapping), {c for row in actions for c in row.get('clips') or []}
    links = {pair for path, _ in old.values() for pair in zip(path, path[1:])}
    changed = sorted(c for c in names if new[c] != old[c])
    # Every clip of a cycle is reached from another, so the cycle check cannot wait for the chains' starts.
    for start in changed:
        if new[start][1]: add('cycle:' + start)
    for start in (c for c in changed if not new[c][1] and (c not in reached or c in drawn or c in rows)):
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
        if b and b != (before.get(a) or {}).get('exit') and stance(a, 'stance_end') != stance(b, 'stance_start'):
            add('stance_breaks:%s>%s' % (a, b))
    # The renderer's motion_graph.cpp read refuses the whole map over one of these; a held loop that exits to itself is a cycle above.
    variants = {v: loop for loop, e in entries.items() for v in e.get('idle_variants') or []}
    for clip in sorted(entries):
        entry, was = entries[clip], before.get(clip) or {}
        following, leaving, hold = entry.get('next'), entry.get('exit'), entry.get('hold_seconds')
        relinked = (following, leaving) != (was.get('next'), was.get('exit'))
        if held(clip, entries):
            if relinked and following and following != leaving: add('held_exit:' + clip)
            path = chain_of(leaving, entries, {})
            if path != chain_of(was.get('exit'), before, {}) and any(held(c, entries) for c in path if c != clip): add('held_reentry:' + clip)
        if following != was.get('next') and following != variants.get(clip, following): add('variant_return:' + clip)
        if entry.get('complete_on_enter') and (following or hold is not None) and (following, hold) != (was.get('next'), was.get('hold_seconds')):
            add('resting_loop:' + clip)
    for clip in sorted(rows & set(graphs[0]['chains']) - set(graphs[1]['chains'])): add('chain_key_lost:' + clip)
    return found


def plan(package, proposal):
    """{problems, graph_changes, documents: {section/file: rewritten document}, graph: the rewritten motion graph or None}."""
    refused = lambda reason: dict(problems=[dict(edit=None, reason=reason)], graph_changes=NO_CHANGES, documents={}, graph=None)
    if not (isinstance(proposal, dict) and set(proposal) == {'schema', 'character', 'package_key', 'edits'} and proposal['schema'] == SCHEMA
            and proposal['character'] == package.id and isinstance(proposal['edits'], list) and proposal['edits']):
        return refused('bad_proposal')
    if proposal['package_key'] != package.key_text: return refused('stale')
    root = package.root
    pack_path, archive_path = root/package.native_entry['presentation']['file'], root/package.native_entry['actor_archive']['file']
    pack = read_json(pack_path); animation, interaction = root/'animation', root/'interaction'
    mapping, blending = read_json(animation/'intent-motion-map.json'), read_json(interaction/'blend-times.json')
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
    graph_of = lambda m, b: pack_graph(package.id, pack_path, archive_path, {'intent-motion-map.json': m}, {'blend-times.json': b}, previous=previous)
    old = graph_of(mapping, blending)
    edited, blends = copy.deepcopy(mapping), copy.deepcopy(blending)
    game_clips = {c['name'] for c in old.get('clips', []) if c.get('origin') == 'game'}
    problems = []
    restoring = proposal['edits'] == [dict(op='restore')]
    if restoring: restore_links(edited['clips'], package.shipped(MOTION_MAP)['clips'])
    for i, edit in enumerate([] if restoring else proposal['edits']):
        try: apply(edit, edited['clips'], blends['clips'], clips, returns, old['chains'], game_clips=game_clips)
        except PackageError as error: problems.append(dict(edit=i, reason=str(error)))
    if problems: return dict(problems=problems, graph_changes=NO_CHANGES, documents={}, graph=None)
    new = graph_of(edited, blends)
    if restoring and previous is not None:
        # pack_graph recomputes every edge's blend by today's rules, which need not be the ones the package was built with.
        shipped = package.shipped('animation/' + GRAPH)
        if (edited == package.shipped(MOTION_MAP) and blends == package.shipped('interaction/blend-times.json')
                and [c['name'] for c in new['clips']] == [c['name'] for c in shipped['clips']]): new = shipped
    problems = [] if restoring else [dict(edit=None, reason=r) for r in problems_of(edited, mapping['clips'], metadata, families, actions, returns, clips, (old, new))]
    before, after = old['chains'], new['chains']
    changes = dict(chains_added=sorted(set(after) - set(before)), chains_removed=sorted(set(before) - set(after)),
                   chains_changed=sorted(k for k in set(before) & set(after) if before[k] != after[k]))
    retimed = copy.deepcopy(acted)
    if restoring:
        for name, document in retimed.items():
            shipped = {row['id']: row for row in package.shipped(name)['actions']}
            for row in document['actions']:
                put_back(row, shipped.get(row['id']) or dict(duration=clips[row['clips'][0]]['length']), ('required_clips', 'duration'))
    else:
        for row in [row for document in retimed.values() for row in document['actions'] if len(row.get('clips') or []) == 1]:
            chain = shown_chain(row['clips'][0], edited['clips'], returns)
            if chain != shown_chain(row['clips'][0], mapping['clips'], returns): row.update(chain_timing(chain, {c: clips[c]['length'] for c in chain}))
    documents = {k: v for k, v, o in [('animation/intent-motion-map.json', edited, mapping), ('interaction/blend-times.json', blends, blending)]
                 + [(k, retimed[k], acted[k]) for k in acted] if v != o}
    return dict(problems=problems, graph_changes=changes, documents=documents, graph=new if previous is not None else None)


def check(package, proposal):
    """The proposal checked against package without writing: {ok, problems, graph_changes}."""
    result = plan(package, proposal)
    return dict(ok=not result['problems'], problems=result['problems'], graph_changes=result['graph_changes'])


def chain_package(package, stage, proposal):
    """Write the documents the proposal changes into stage, the overlay package reads (package_copy.overlay_stage); returns the
    endfield-motion-edit/v1 report.

    Raises Refused with the proposal's problems, writing nothing."""
    result = plan(package, proposal)
    if result['problems']: raise Refused(result['problems'])
    stage = Path(stage)
    for name, document in result['documents'].items(): write_document(stage/name, document)
    if result['graph'] is not None:
        (stage/'animation').mkdir(parents=True, exist_ok=True)
        write_graph(stage, result['graph'])
    return dict(schema=EDIT_SCHEMA, character=package.id, op='chain', edits=proposal['edits'], previous_version=package.version)
