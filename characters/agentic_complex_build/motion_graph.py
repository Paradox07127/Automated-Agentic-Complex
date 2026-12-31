"""The motion graph of a character package (animation/motion-graph.json): every clip of its actor archive, every switch the runtime
makes between clips, and the chain it walks from each start. Which pool draws which clip is agentd's to say (Pack.pools).

A gap is pose_family.gap_cm between the pose a clip is left from (a loop's first frame, else its last) and the first frame
of the clip it enters."""
import json
from itertools import permutations
from pathlib import Path

from character import pack_rows
from character_library import MOTION_MAP
from motion.chooser import LIFTED, LOOP_S, Entry, Pack
from . import motion_families
from .mmd.rig_math import pack_humanoid
from .pose_family import Poses, gap_cm, nearest


def read(path): return json.loads(path.read_text(encoding='utf-8-sig'))


SCHEMA = 'endfield-motion-graph/v1'
FILE = 'motion-graph.json'
MAX_BYTES = 4 << 20  # of the written document
# Values the native runtime hard-codes, and where.
BLEND_CURVE = [[8.0, 0.25], [25.0, 0.6], [40.0, 0.9], [55.0, 0.9], [75.0, 1.2]]  # ActorPoseFamilies.blendCurve
SEAT_BLEND_S = 0.25  # HostSeat blend
SEAT_RETURN_BLEND_S = 0.8  # HostSeat offLoopReturnBlend, over a gap
# curve_provenance kinds of the clips import_vmd and motion_import write, and of the generated ones; every other kind is the game's.
IMPORTED_KINDS = {'external-vmd-retargeted-linear-samples', 'humanoid-retargeted-linear-samples', 'mocap-retargeted-v3'}
GENERATED_KINDS = {'generated-soma-retargeted-linear-samples', 'authored-weight-transfer'}


def r3(x):
    return None if x is None else round(float(x), 3)


def r1(x):
    return None if x is None else round(float(x), 1)


def chain_with_exits(pack, start):
    """The policy chain from `start`, then the chain from each held clip's exit."""
    out, todo = [], [start]
    while todo:
        for x in pack.chain(todo.pop(0)):
            if x not in out:
                out.append(x)
                e = pack.entries.get(x)
                if e and e.held and e.exit and e.exit not in out:
                    todo.append(e.exit)
    return out


def chain_starts(pack, clips, metadata, drawn):
    """The clips a chain of the graph starts from. drawn: motion_families.pooled of pack's motion map."""
    # What a pool, a seat, her bases or a held loop plays by itself starts a chain, though another clip leads to it too.
    starts = drawn | pack.fixed_clips | {pack.point_clip}
    starts |= {x for c, e in pack.entries.items() for x in [*e.idle_variants, *([c] if e.intents else ())]}
    starts |= {c for u in pack.uses for c in [u.get('enter'), u['loop'], u.get('exit'), *(v['clip'] for v in u.get('variants', ()))]}
    reached = set()
    for c in clips:
        e = pack.entries.get(c)
        # A directed handoff only runs from its named source, so its destination stays a start of its own.
        successor = None if metadata.get(c, {}).get('transition_from') else pack.next_clip(c)
        reached.update(x for x in [successor, *([e.exit, *e.idle_variants] if e else ())] if x != c)
    return [c for c in clips if c not in reached or c in starts and len(chain_with_exits(pack, c)) > 1]


def pack_graph(character, root, links=None, previous=None, frames=None):
    """The graph of the package at root, a Path or a character_library PackagePath, under the user's links (agentd's motion.edits).
    With `previous`, its graph before an edit that left every clip's frames as they were, clip poses come from it; a clip it lacks
    is unmeasured. Without it they come from frames(archive path, clip names, humanoid), the character build's
    charbuild.interaction_motion.archive_frames."""
    doc = lambda name: read(root/name)
    archive = doc('actor/manifest.json')
    clips = {r['name']: r for r in archive['clips']}
    humanoid = pack_humanoid(root/'presentation.json')
    if previous is None:
        ends, meta = frames(root/'actor/manifest.json', clips, humanoid)
    else:
        meta = {n: doc(r['file']) for n, r in clips.items()}

    pack = Pack(root, links, dict(edges=[], clips=[]))
    metadata, blend_in = (doc('interaction/'+n)['clips'] for n in ('motion-metadata.json', 'blend-times.json'))
    palette = read(pack_rows.resolve(root, pack_rows.single(doc('presentation.json'), 'animation', 'palette_contract')))
    rules = {r['name']: r for r in palette['clips'] + doc('animation/supplemental-clips.json')['clips']}
    crossfade = float(doc(MOTION_MAP)['crossfade_seconds'])

    def blend_seconds(gap):
        if gap <= BLEND_CURVE[0][0]:
            return BLEND_CURVE[0][1]
        for (ac, asec), (bc, bsec) in zip(BLEND_CURVE, BLEND_CURVE[1:]):
            if gap <= bc:
                return asec + (bsec - asec) * (gap - ac) / (bc - ac)
        return BLEND_CURVE[-1][1]

    # ---- poses and families ----
    if previous is None:
        poses = Poses(read(root/archive['rig']['file']), humanoid) if ends else None
        pose_ends = {n: poses.endpoints(*v) for n, v in ends.items()}
    else:
        # Its poses are to the hundredth of a cm, so its clips' measured families are taken as they are below.
        pose_ends = {n: tuple((None, [[x / 100 for x in p] for p in e[k]]) for k in ['start', 'end'])
                     for n, e in previous['poses'].items() if n in clips}
        previous_families = {c['name']: c['family'] for c in previous['clips'] if c.get('family', {}).get('measured_here')}
    families = doc('animation/pose-families.json')
    fam_bases, bridges, file_rows = families['bases'], families['bridges'], families['clips']
    base_clip_family = {c: f for f, c in fam_bases.items()}
    row_of = lambda c: file_rows.get(c) or {}
    fam_rows = {n: file_rows[n] for n in clips if n in file_rows}
    named = {**fam_bases, **families['references']}
    if set(named.values()) <= set(pose_ends):
        first = {f: pose_ends[c][0] for f, c in named.items()}
        for n in clips:
            if n in file_rows or n not in pose_ends:
                continue
            if previous is None:
                fam_rows[n] = dict({k: nearest(x, first)[0] for k, x in zip(('start', 'end'), pose_ends[n])}, measured_here=True)
            elif n in previous_families:
                fam_rows[n] = previous_families[n]

    # ---- runtime model ----
    rule_of, entry_of = (lambda c: rules.get(c) or {}), (lambda c: pack.entries.get(c) or Entry())
    posture, held = pack.posture, lambda c: entry_of(c).held
    loops = lambda c: bool(rule_of(c).get('loop', clips[c].get('loop')))

    def eff_blend(c, fallback):
        return float(blend_in[c]['blend_in_s']) if c in blend_in else fallback

    def return_blend(c):
        """The seconds of c's auto-return blend, None without one."""
        r = rule_of(c)
        if r.get('auto_return_blend') is None:
            return None
        return r['auto_return_blend'] * (1 if r.get('auto_return_fixed_seconds') else pack.lengths[c])

    fam_of, start_fam = pack.families.family, pack.families.start_family

    def runtime_gap(frm, to):
        a, b = fam_of(frm), start_fam(to)
        if a is None or b is None:
            return None
        end = 0 if frm in base_clip_family else row_of(frm).get('end_cm', 0)
        start = 0 if to in base_clip_family else row_of(to).get('start_cm', 0)
        if a == b:
            return end + start if a in fam_bases else None
        for x, y in ((a, b), (b, a)):
            if (g := (families['family_gaps_cm'].get(x) or {}).get(y)) is not None:
                return g
        return max((cm for cm, f in ((end, a), (start, b)) if f not in fam_bases), default=None)

    def redraw_gap(loop, clip):
        return max((g for g in [runtime_gap(loop, clip), runtime_gap(clip, loop)] if g is not None), default=None)

    def measured_gap(frm, to):
        if frm not in pose_ends or to not in pose_ends:
            return None
        return round(gap_cm(pose_ends[frm][0 if loops(frm) else 1][1], pose_ends[to][0][1]), 1)

    idle_bases = [pack.normal, pack.relax]

    seat_loops = {}  # posture -> {loop: whether it is a seat's}; another surface only holds its loop
    for u in pack.uses:
        if u['surface'] == 'seat':
            seat_loops.setdefault(posture(u['loop']), {})[u['loop']] = True
    for c in pack.entries:
        if held(c) and posture(c) != 'stand':
            seat_loops.setdefault(posture(c), {}).setdefault(c, False)

    # ---- edges ----
    edges = {}

    def edge(frm, to, kind, blend):
        if frm is None or to is None or frm == to:
            return
        e = edges.setdefault((frm, to), dict(kinds=[], blend_s=r3(blend)))
        if kind not in e['kinds']:
            e['kinds'].append(kind)
        if e['blend_s'] is None:
            e['blend_s'] = r3(blend)

    def stretched(gap, blend, least=BLEND_CURVE[0][0]):
        """blend, or the runtime's blend over a gap of more than least cm where that takes longer."""
        return max(blend, blend_seconds(gap)) if gap is not None and gap > least else blend

    def to_base(frm, target, duration, sourced, kind):
        """transition(target) where target is a base: the bridge between the families, else a blend over their gap."""
        a, b = fam_of(frm), start_fam(target)
        via = bridges.get(f'{a}>{b}') if a != b else None
        if via:
            edge(frm, via, kind, eff_blend(via, duration))
            bridge_out(via)
            return
        edge(frm, target, kind, stretched(runtime_gap(frm, target), duration if sourced else eff_blend(target, duration)))

    bridged = set()

    def bridge_out(via):
        if via in bridged:
            return
        bridged.add(via)
        for k, c in bridges.items():
            if c == via:
                d = return_blend(via)
                to_base(via, fam_bases[k.partition('>')[2]], crossfade if d is None else d, d is not None, 'bridge')

    def entry(clip):
        """A drawn chain start: she first moves to its start family's base, then blends into it."""
        base = fam_bases.get(row_of(clip).get('start'))
        base = None if base == clip else base
        for idle in idle_bases if base else ():
            if idle != base:
                to_base(idle, base, crossfade, False, 'base')
        for frm in [base] if base else idle_bases:
            edge(frm, clip, 'start', stretched(runtime_gap(frm, clip), eff_blend(clip, crossfade)))

    walked = set()

    def walk(start):
        """Edges along a chain: next/auto-return, exits, idle variants, and from where it rests back to the bases."""
        todo = [start]
        while todo:
            c = todo.pop(0)
            if c in walked:
                continue
            walked.add(c)
            e = entry_of(c)
            r = rule_of(c)
            if r.get('auto_return_clip'):
                n = r['auto_return_clip']
                d = return_blend(c) or 0
                if n in base_clip_family:
                    to_base(c, n, d, True, 'auto_return')
                else:
                    edge(c, n, 'auto_return', d)
                todo.append(n)
            elif e.next:
                n = e.next
                kind = 'exit' if e.held and e.exit == n else 'next'
                if n in base_clip_family:
                    to_base(c, n, crossfade, False, kind)
                else:
                    edge(c, n, kind, eff_blend(n, crossfade))
                todo.append(n)
            if e.exit and e.exit != e.next:
                edge(c, e.exit, 'exit', eff_blend(e.exit, crossfade))
                todo.append(e.exit)
            for v in e.idle_variants:
                edge(c, v, 'variant', eff_blend(v, crossfade))
                todo.append(v)
            rests = not pack.next_clip(c) and not (e.exit and e.held) and not e.idle_variants and c not in base_clip_family
            # the runtime blends no other stance down to her bases: a resting air or boss clip goes back only along an exit
            if rests and posture(c) == 'stand':
                d = return_blend(c) if r.get('auto_return_exit_normalized') is not None else None
                for b in idle_bases:
                    to_base(c, b, crossfade if d is None else d, False, 'end')

    for a, b in permutations(idle_bases, 2):
        to_base(a, b, crossfade, False, 'base')

    # A seat's own clips first: a pool that draws one too is only a second kind of its edges.
    for use in pack.uses:
        loop = use['loop']
        if use.get('enter'):
            entry(use['enter'])
            edge(use['enter'], loop, 'seat', eff_blend(loop, SEAT_BLEND_S))
        else:
            for b in idle_bases:
                edge(b, loop, 'seat', eff_blend(loop, SEAT_BLEND_S))
        if use.get('exit'):
            edge(loop, use['exit'], 'seat', eff_blend(use['exit'], SEAT_BLEND_S))
            walk(use['exit'])
        elif not use.get('enter'):
            for b in idle_bases:
                edge(loop, b, 'seat', eff_blend(b, SEAT_BLEND_S))
        for v in use.get('variants', ()) if use['surface'] == 'seat' else ():
            vc = v['clip']
            g_in, g_out = (g if (g := row_of(vc).get(k)) is not None and g > BLEND_CURVE[0][0] else None for k in ('start_cm', 'end_cm'))
            edge(loop, vc, 'seat_variant', eff_blend(vc, SEAT_BLEND_S) if g_in is None else blend_seconds(g_in))
            edge(vc, loop, 'seat_variant', eff_blend(loop, SEAT_BLEND_S) if g_out is None else max(SEAT_RETURN_BLEND_S, blend_seconds(g_out)))
    pools = pack.pools()
    seated = {c for pool in pools if pool['posture'] != 'stand' for c in pool['clips']}
    for pool in [*pools, dict(kind='point', posture='stand', clips=[c for c in [pack.point_clip] if c])]:
        # With the motions switched off that she keeps an activity with, she draws from its others.
        others = {c for mood in (*pack.activities.get(pool['key'], ()), None)
                  for c in pack.activity_pool(pool['key'], mood, lambda c: c not in pack.excluded)[0]} if pool['kind'] == 'activity' else ()
        for c in (c for c in pack.lengths if c in pool['clips'] or c in others):
            if pool['posture'] == 'stand':
                entry(c)
                walk(c)
                continue
            for loop, seat in seat_loops.get(pool['posture'], {}).items():
                if seat or pool['kind'] == 'event' or pool['posture'] in LIFTED:
                    gap = redraw_gap(loop, c)
                    # The renderers stretch a detour's blend over any gap.
                    blend = stretched(gap, eff_blend(c, crossfade), -1)
                    edge(loop, c, 'detour', blend)
                    edge(c, loop, 'detour', stretched(gap, SEAT_RETURN_BLEND_S, -1) if seat else blend)

    # ---- chains for the timelines ----
    def hold_range(c):
        """(low, high) seconds of a loop segment; None when nothing times it."""
        e = entry_of(c)
        if e.held and e.idle_variants:
            return e.idle_interval_s
        if not e.held and not loops(c):
            return None
        if not e.held and e.hold_seconds is not None:
            return [e.hold_seconds] * 2
        timed = next((v['hold_s'] for u in pack.uses for v in u.get('variants', ()) if v['clip'] == c and 'hold_s' in v), None)
        return timed or ([LOOP_S] * 2 if c in seated and not e.held else None)

    def chain_doc(start):
        segs, prev = [], None
        for c in chain_with_exits(pack, start):
            hold = hold_range(c)
            seg = dict(clip=c, length_s=r3(pack.lengths[c]), loop=loops(c), hold_range_s=[r3(x) for x in hold] if hold else None)
            if prev is not None:
                e = edges.get((prev, c))
                sourced = return_blend(prev) if pack.returns.get(prev) == c else None
                seg['blend_in_s'] = e['blend_s'] if e else r3(eff_blend(c, crossfade) if sourced is None else sourced)
            segs.append({k: v for k, v in seg.items() if v is not None})
            prev = c
        return segs

    chains = {s: chain_doc(s) for s in chain_starts(pack, clips, metadata, motion_families.pooled(doc(MOTION_MAP)))}

    # ---- clips ----
    media = root/'animation/motion-media.json'
    media_clips = {t['clip'] for t in read(media)['tracks']} if media.is_file() else set()

    def origin(c):
        """game, imported or generated."""
        m = meta.get(c) or {}
        if m.get('source_clip_name'):
            return origin(m['source_clip_name'])
        kind = (m.get('curve_provenance') or {}).get('kind')
        if kind in GENERATED_KINDS:
            return 'generated'
        return 'imported' if kind in IMPORTED_KINDS or c in media_clips else 'game'

    out_clips = []
    for c in clips:
        st = pack.stances.get(c)
        row = dict(
            name=c, length_s=r3(pack.lengths[c]), loop=loops(c), hold_s=r3(entry_of(c).hold_seconds),
            origin=origin(c), blend_in_s=r3(blend_in[c]['blend_in_s']) if c in blend_in else None,
            # measured_here: not in pose-families.json, so a later build with this graph as previous takes it from here.
            family={k: fam_rows[c][k] for k in ('start', 'end', 'measured_here') if k in fam_rows[c]} if c in fam_rows else None,
            stance=dict(start=st[0], end=st[1]) if st else None,
        )
        out_clips.append({k: v for k, v in row.items() if v is not None})
    # kinds only where there are several.
    out_edges = [{'from': frm, 'to': to, 'kind': e['kinds'][0], **({'kinds': e['kinds']} if len(e['kinds']) > 1 else {}), 'blend_s': e['blend_s'],
                  'gap': measured_gap(frm, to), 'runtime_gap_cm': r1(runtime_gap(frm, to))} for (frm, to), e in edges.items()]
    result = dict(
        schema=SCHEMA, character=character, crossfade_s=crossfade,
        clips=out_clips, edges=out_edges, chains=chains,
        # Aligned key-bone points in cm to 2 decimals: at 1, rounding alone moves a re-measured gap by up to 0.17 cm.
        poses={n: dict(start=[[round(float(x) * 100, 2) for x in p] for p in a[1]], end=[[round(float(x) * 100, 2) for x in p] for p in b[1]])
               for n, (a, b) in pose_ends.items()},
    )
    size = len(text(result).encode())
    if size > MAX_BYTES:
        raise ValueError(f'motion_graph_too_large:{size}')
    return result


def text(document):
    """The document as its file is written."""
    return json.dumps(document, ensure_ascii=False, separators=(',', ':')) + '\n'


def write_graph(stage, document):
    """Write `document` as stage's animation/motion-graph.json, the same bytes on every platform."""
    (Path(stage)/'animation'/FILE).write_text(text(document), encoding='utf-8', newline='\n')
