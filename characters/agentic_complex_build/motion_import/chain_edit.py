"""Check the user's edits of a character's motion chains and draw the graph they make.

An edit changes a clip's intent-motion-map next, exit or hold_seconds; what the edits leave changed are her links (agentd's
motion.edits), laid over the package's rows wherever they are read. A chain is a motion-graph chains key and the clips the graph shows
from it (shown_chain); replace and insert at index i (>= 1) rewrite the next of its clip i-1, a held loop's exit, and lead the placed
clip on to what followed. No change breaks a rule the renderer loads the map by. No
walk the edits change, from any clip, repeats a clip along next, else exit. Each chain the edits change, from a clip nothing leads to, a
pooled clip or an action row's clip, is checked as the builder checks its own: it comes to rest in the stance it starts in; a new link
keeps the stance; a pooled standing chain passes check_families; an action row's clip stays a chains key. Any problem refuses all.
"""
import copy
from dataclasses import replace

from character import pack_rows
from character_library import CHAIN_LINKS, MOTION_MAP, PackageError, need, read_json
from motion.chooser import Entry, Pack
from motion.edits import laid
from ..motion_families import check_families, pooled, walk_exits
from ..motion_graph import FILE as GRAPH, chain_starts, pack_graph
from ..pose_family import SCHEMA as POSE_FAMILIES


class Refused(PackageError):
    """problems: [{edit: index into the proposal's edits or None, reason}]."""
    def __init__(self, problems):
        super().__init__('chain_refused')
        self.problems = problems


def policy_chain(start, next_clip):
    """`start`, then next_clip of each clip, until none or a repeat."""
    out, c = [], start
    while c and c not in out:
        out.append(c)
        c = next_clip(c)
    return out


def held(clip, entries):
    return (entries.get(clip) or {}).get('hold_policy') == 'while_requested'


def shown_chain(clip, entries, returns):
    """The clips motion_graph's chain_with_exits shows from clip: next or auto-return, going on from a held loop's exit."""
    return policy_chain(clip, lambda c: returns.get(c) or (entries.get(c) or {}).get('next') or held(c, entries) and entries[c].get('exit'))


def lead_on(clip, following, entries):
    entry = entries.setdefault(clip, {})
    if not held(clip, entries): entry['next'] = following
    else:
        entry['exit'] = following
        if entry.get('next'): entry['next'] = following


def apply(edit, entries, clips, returns, keys, game_clips):
    """Applies one edit to the intent-motion-map clips; raises PackageError with its reason. game_clips keep the game's hold."""
    clip = edit['clip']; need(clip in clips, 'unknown_clip:' + clip)
    if edit['op'] == 'set':
        need(clip not in game_clips, 'game_clip:' + clip)
        need(edit['hold'] is None or clips[clip]['loop'], 'bad_hold')
        entry = entries.setdefault(clip, {})
        entry.pop('hold_seconds', None)
        if edit['hold'] is not None: entry['hold_seconds'] = edit['hold']
    else:
        chain, index = edit['chain'], edit['index']
        need(chain in keys, 'unknown_chain:' + chain)
        segments = shown_chain(chain, entries, returns)
        after = index + (edit['op'] == 'replace')
        need(1 <= index < len(segments) + (edit['op'] == 'insert'), 'bad_index')
        need(clip not in segments[:index] + segments[after:], 'cycle:' + clip)
        before, following = segments[index - 1], segments[after] if after < len(segments) else None
        need(before not in returns, 'source_return:' + before)
        need(returns.get(clip, following) == following, 'source_return:' + clip)
        lead_on(before, clip, entries)
        if following: lead_on(clip, following, entries)
        elif not held(clip, entries): entries.setdefault(clip, {}).pop('next', None)


class Chains:
    """package's chains under the user's links, against which edits are checked."""
    def __init__(self, package, links):
        root = package.root
        self.shipped = read_json(root/MOTION_MAP)
        self.clips = clips_of(package); self.mapping = laid(self.shipped, links, self.clips.keys())
        pack = read_json(root/package.native_entry['presentation']['file'])
        self.metadata = read_json(root/'interaction/motion-metadata.json')['clips']
        actions = [row for name in ('animation/actions.json', 'interaction/actions.json') for row in read_json(root/name)['actions']]
        self.families = next((d for d in (read_json(pack_rows.resolve(root, x)) for x in pack_rows.names(pack, 'animation')) if d.get('schema') == POSE_FAMILIES), None)
        rules = {r['name']: r for r in read_json(pack_rows.resolve(root, pack_rows.single(pack, 'animation', 'palette_contract')))['clips']}
        if (root/'animation/supplemental-clips.json').is_file():
            rules.update({r['name']: r for r in read_json(root/'animation/supplemental-clips.json')['clips']})
        self.returns = {n: r['auto_return_clip'] for n, r in rules.items() if r.get('auto_return_clip')}
        old = graph(package, links) if links else read_json(root/'animation'/GRAPH)
        self.keys, self.game_clips = old['chains'], {c['name'] for c in old['clips'] if c['origin'] == 'game'}
        self.pack = Pack(root, links, dict(edges=[], clips=[]))
        self.drawn, self.rows = pooled(self.mapping), {c for row in actions for c in row.get('clips') or []}
        self.walks = {c: walk_exits(c, self.mapping['clips'], self.returns) for c in {*self.clips, *self.mapping['clips']}}

    def edited(self, edits):
        """(the intent-motion-map clips after edits, applied in order, the problems that refuse them)."""
        entries, problems = {c: dict(row) for c, row in self.mapping['clips'].items()}, []
        for i, edit in enumerate(edits):
            try: apply(edit, entries, self.clips, self.returns, self.keys, self.game_clips)
            except PackageError as error: problems.append(dict(edit=i, reason=str(error)))
        return entries, problems or [dict(edit=None, reason=r) for r in self.problems_of(entries)]

    def starts(self, entries):
        """The chains keys of the graph entries make. The hub's entry stays: Pack gives it no next."""
        pack, before = copy.copy(self.pack), {**self.mapping['clips'], self.pack.normal: entries.get(self.pack.normal)}
        pack.entries = {**pack.entries, **{c: replace(pack.entries.get(c, Entry()), next=row.get('next'), exit=row.get('exit'))
                                          for c, row in entries.items() if row != before.get(c)}}
        return chain_starts(pack, self.clips, self.metadata, self.drawn)

    def problems_of(self, entries):
        """The reasons the chains entries change break."""
        before, metadata, returns, families, found = self.mapping['clips'], self.metadata, self.returns, self.families, []
        def add(reason):
            if reason not in found: found.append(reason)
        stance = lambda clip, key: (metadata.get(clip) or {}).get(key, 'stand')
        old, edited = self.walks, {c for c, row in entries.items() if row != before.get(c)}
        # A walk that meets no edited clip is as it was.
        new = {c: walk_exits(c, entries, returns) if c not in old or not edited.isdisjoint(old[c][0]) else old[c] for c in {*old, *entries}}
        reached = {x for c in new for x in [returns.get(c), (entries.get(c) or {}).get('next'), (entries.get(c) or {}).get('exit')] if x and x != c}
        hub = families and families['bases'][families['hub']]  # agentd leads on from it to nothing and gives it no hold
        links = {pair for path, _ in old.values() for pair in zip(path, path[1:])}
        changed = sorted(c for c in new if new[c] != old.get(c))
        # Every clip of a cycle is reached from another, so the cycle check cannot wait for the chains' starts.
        for start in changed:
            if new[start][1]: add('cycle:' + start)
        for start in (c for c in changed if not new[c][1] and (c not in reached or c in self.drawn or c in self.rows)):
            path = new[start][0]
            for a, b in zip(path, path[1:]):
                if (a, b) not in links and stance(a, 'stance_end') != stance(b, 'stance_start'): add('stance_breaks:%s>%s' % (a, b))
            if stance(path[-1], 'stance_end') != stance(start, 'stance_start'):
                add('no_return:' + start)
            elif families and start in self.drawn and start in metadata:
                try: check_families(families, {**self.mapping, 'clips': entries}, metadata, {start}, returns)
                except ValueError as error: add(str(error))
        # A clip with a next leaves by its exit only when interrupted, which the walks above do not take.
        for a in sorted(new):
            b = (entries.get(a) or {}).get('exit')
            if b and b != (before.get(a) or {}).get('exit') and stance(a, 'stance_end') != stance(b, 'stance_start'):
                add('stance_breaks:%s>%s' % (a, b))
        # The renderer's motion_graph.cpp read refuses the whole map over one of these; a held loop that exits to itself is a cycle above.
        variants = {v: loop for loop, e in entries.items() for v in e.get('idle_variants') or []}
        for clip in sorted(entries):
            entry, was = entries[clip], before.get(clip) or {}
            following, hold = entry.get('next'), entry.get('hold_seconds')
            if held(clip, entries):
                path, left = (policy_chain(row.get('exit'), lambda c: (rows.get(c) or {}).get('next')) for row, rows in ((entry, entries), (was, before)))
                if path != left and any(held(c, entries) for c in path if c != clip): add('held_reentry:' + clip)
            if following != was.get('next') and following != variants.get(clip, following): add('variant_return:' + clip)
            if (entry.get('complete_on_enter') or clip == hub) and (following or hold is not None) and (following, hold) != (was.get('next'), was.get('hold_seconds')):
                add('resting_loop:' + clip)
        for clip in sorted(self.rows & set(self.keys) - set(self.starts(entries))): add('chain_key_lost:' + clip)
        return found


def clips_of(package):
    return {r['name']: r for r in read_json(package.resolve(package.native_entry['actor_archive']))['clips']}


def graph(package, links):
    """package's motion graph under the user's links."""
    return pack_graph(package.id, package.root, links, previous=read_json(package.root/'animation'/GRAPH))


def taken(package, links, edits):
    """Whether change takes each of edits, one at a time."""
    chains = Chains(package, links)
    return [not chains.edited([edit])[1] for edit in edits]


def change(package, links, edits):
    """links after edits, applied in order; Refused with the problems when the chains they make do not play. The chains links make
    are not checked again, and those that laid leaves out of package's stay, but for those that would take the edits' own out with them."""
    chains = Chains(package, links)
    entries, problems = chains.edited(edits)
    if problems: raise Refused(problems)
    shipped, before, changed = chains.shipped['clips'], chains.mapping['clips'], {}
    for clip, row in entries.items():
        was = shipped.get(clip, {})
        fields = {field: row.get(field) for field in CHAIN_LINKS if row.get(field) != was.get(field)}
        if fields: changed[clip] = fields
    def beside(waiting): return {clip: {**waiting.get(clip, {}), **changed.get(clip, {})} for clip in {**waiting, **changed}}
    def same(waiting): return laid(chains.shipped, beside(waiting), chains.clips.keys()) == played
    played, waiting = laid(chains.shipped, changed, chains.clips.keys()), {}
    for clip, fields in links.items():
        now, then = (rows.get(clip, {}) for rows in (before, entries))
        left = {f: v for f, v in fields.items() if (clip not in chains.clips or now.get(f) != v) and then.get(f) == now.get(f)}
        if left: waiting[clip] = left
    if not same(waiting):
        kept = {}
        for clip, left in waiting.items():
            if same({**kept, clip: left}): kept[clip] = left
        waiting = kept
    return beside(waiting)
