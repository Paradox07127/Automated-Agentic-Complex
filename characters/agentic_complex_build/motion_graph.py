"""The motion graph of a presentation document (animation/motion-graph.json): every clip of its actor archive, where the runtime
plays it, every switch it makes between clips, and the chain it walks from each start (ActorMotionPolicy.chain).

A gap is pose_family.gap_cm between the pose a clip is left from (a loop's first frame, else its last) and the first frame
of the clip it enters."""
import json
import re
from collections import defaultdict
from itertools import permutations
from pathlib import Path

from character import pack_rows
from . import motion_families
from .mmd.rig_math import pack_humanoid
from .pose_family import Poses, gap_cm, nearest


def read(path): return json.loads(path.read_text(encoding='utf-8-sig'))


SCHEMA = 'endfield-motion-graph/v1'
FILE = 'motion-graph.json'
MAX_BYTES = 4 << 20  # of the written document
# Values the native runtime hard-codes, and where.
BLEND_CURVE = [[8.0, 0.25], [25.0, 0.6], [40.0, 0.9], [55.0, 0.9], [75.0, 1.2]]  # ActorPoseFamilies.blendCurve
EXCLUDED_FAMILIES = ['boss']  # agentd motion/chooser.py EXCLUDED_FAMILIES
LIFTED_POSTURES = ['air', 'boss']  # ActorMotionPolicy.liftedPostures
INTENTS = ['idle', 'listen', 'think', 'speak', 'greet', 'acknowledge', 'explain', 'offer', 'uncertain', 'reassure', 'celebrate', 'apologize']  # ActorMotionController.intents
SEAT_BLEND_S = 0.25  # HostSeat blend
SEAT_RETURN_BLEND_S = 0.8  # HostSeat offLoopReturnBlend, over a gap
SEAT_DETOUR_HOLD_S = [8.0, 20.0]  # HostSeat hold
SESSION_GROUPS = ['session.thinking', 'session.tool', 'session.subagent', 'session.approval', 'session.input', 'session.done', 'session.error']
GROUPS = [
    ('base', '基础站姿与桥接'), ('session.thinking', '思考'), ('session.tool', '用工具'), ('session.subagent', '子 agent'),
    ('session.approval', '等你批准'), ('session.input', '等你输入'), ('session.done', '完成'), ('session.error', '出错'),
    ('click', '点击与进场'), ('idle', '空闲各档'), ('speech', '说话手势'), ('seat', '坐下与座位'), ('rest', '休息'),
    ('unwired', '包里有但没接到任何地方的片段'),
]
# What a clip's use says to its readers (web graph.ts GraphUse), and the uses they read.
USE_FIELDS = ('type', 'key', 'group', 'active', 'name', 'weight', 'posture', 'stance', 'hub', 'after_s', 'interval_s', 'no_repeat')
READ_USES = {'event', 'tier', 'activity', 'speech', 'intent', 'base', 'bridge', 'binding', 'action'}
# curve_provenance kinds of the clips import_vmd and motion_import write, and of the generated ones; every other kind is the game's.
IMPORTED_KINDS = {'external-vmd-retargeted-linear-samples', 'humanoid-retargeted-linear-samples'}
GENERATED_KINDS = {'generated-soma-retargeted-linear-samples', 'authored-weight-transfer'}
ACTIVITY_GROUP = {'relax': 'rest', 'sleep': 'rest', 'yawn': 'rest', 'fidget': 'idle', 'think': 'session.thinking',
                  'wait': 'speech', 'react': 'speech', 'welcome_back': 'click', 'seat': 'seat'}


def r3(x):
    return None if x is None else round(float(x), 3)


def r1(x):
    return None if x is None else round(float(x), 1)


def policy_chain(start, next_clip):
    """ActorMotionPolicy.chain: `start`, then next_clip of each clip, until none or a repeat."""
    out, c = [], start
    while c and c not in out:
        out.append(c)
        c = next_clip(c)
    return out


def chain_of(clip, entries, returns):
    """policy_chain along intent-motion-map entries and {clip: its source auto-return clip}, which goes first."""
    return policy_chain(clip, lambda c: returns.get(c) or (entries.get(c) or {}).get('next'))


def pack_graph(character, pack, archive_path, animation=None, interaction=None, added=None, previous=None):
    """The graph of the presentation document at `pack` and its actor archive; `animation` and `interaction`
    ({file: document}) replace the pack's files, `added` ({clip: row with length and loop}) are clips the archive
    does not hold yet. With `previous`, the pack's graph before an edit that left every clip's frames as they were,
    clip poses come from it; a clip it lacks is unmeasured. pack and archive_path are files or
    Traversables (a character_library PackagePath) at the package root, whose `file` references name entries from it."""
    pack, archive_path = (Path(p) if isinstance(p, str) else p for p in (pack, archive_path))
    root = pack.parent
    planned = dict(animation=animation or {}, interaction=interaction or {})

    def doc(key, empty=None):
        section, name = key.split('/')
        path = root/section/name
        return planned[section].get(name) or (read(path) if path.is_file() else None) or empty

    archive = read(archive_path)
    clips = {r['name']: r for r in archive['clips']}
    humanoid = pack_humanoid(pack)
    if previous is None:
        ends, meta = archive_frames(archive_path, clips, humanoid)
    else:
        ends = {}
        meta = {n: read(root/r['file']) for n, r in clips.items()}
    clips.update({n: r for n, r in (added or {}).items() if n not in clips})

    im = doc('animation/intent-motion-map.json')
    bindings = doc('animation/motion-bindings.json')
    pf = doc('animation/pose-families.json')
    metadata = doc('interaction/motion-metadata.json', {'clips': {}})['clips']
    blend_in = doc('interaction/blend-times.json', {'clips': {}})['clips']
    affordance = doc('interaction/affordance-uses.json', {'uses': []})['uses']
    actions = doc('animation/actions.json', {'actions': []})['actions'] + doc('interaction/actions.json', {'actions': []})['actions']
    supplemental = doc('animation/supplemental-clips.json', {'clips': []})['clips']
    palette = read(pack_rows.resolve(root, pack_rows.single(read(pack), 'animation', 'palette_contract')))
    rules = {r['name']: r for r in palette['clips'] + supplemental}
    entries = im['clips']
    # The runtime refuses a map without crossfade_seconds; a partial plan's map gets native_pack's .25.
    crossfade = float(im.get('crossfade_seconds', .25))
    entry_of, rule_of, stance_of = (lambda c, rows=rows: rows.get(c) or {} for rows in (entries, rules, metadata))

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
    families = pf or {}
    fam_bases, bridges, references, family_gaps, file_rows = (
        families.get(k) or {} for k in ('bases', 'bridges', 'references', 'family_gaps_cm', 'clips'))
    base_clip_family = {c: f for f, c in fam_bases.items()}
    hub = families.get('hub')
    row_of = lambda c: file_rows.get(c) or {}
    fam_rows = {n: file_rows[n] for n in clips if n in file_rows}
    named = dict(fam_bases, **references)
    if pf and set(named.values()) <= set(pose_ends):
        first = {f: pose_ends[c][0] for f, c in named.items()}
        for n in clips:
            if n in file_rows or n not in pose_ends:
                continue
            if previous is None:
                fam_rows[n] = dict({k: nearest(x, first)[0] for k, x in zip(('start', 'end'), pose_ends[n])}, measured_here=True)
            elif n in previous_families:
                fam_rows[n] = previous_families[n]

    # ---- runtime model ----
    def loops(c):
        return bool(rule_of(c).get('loop', clips.get(c, {}).get('loop')))

    def length(c):
        return float(clips[c]['length']) if c in clips else None

    def eff_blend(c, fallback):
        return float(blend_in[c]['blend_in_s']) if c in blend_in else fallback

    returns = {n: r['auto_return_clip'] for n, r in rules.items() if r.get('auto_return_clip')}

    def next_clip(c):
        return returns.get(c) or entry_of(c).get('next')

    def chain(start):
        return chain_of(start, entries, returns)

    def held(c):
        return entry_of(c).get('hold_policy') == 'while_requested'

    def return_blend(c):
        """The seconds of c's auto-return blend, None without one."""
        r = rule_of(c)
        if r.get('auto_return_blend') is None:
            return None
        return r['auto_return_blend'] * (1 if r.get('auto_return_fixed_seconds') else (length(c) or 0))

    def requested_loop(start):
        return next((c for c in chain(start) if held(c)), None)

    postures = {'stand', 'sit', 'floor', 'lie', *LIFTED_POSTURES}

    def posture(c):
        s = stance_of(c).get('stance_end', 'stand')
        return s if s in postures else 'stand'

    def stance_start(c):
        return stance_of(c).get('stance_start', 'stand')

    # ActorPoseFamilies' view: only what the pack's pose-families.json says.
    def fam_of(c):
        return base_clip_family.get(c) or row_of(c).get('end')

    def start_fam(c):
        return base_clip_family.get(c) or row_of(c).get('start')

    def runtime_gap(frm, to):
        a, b = fam_of(frm), start_fam(to)
        if a is None or b is None:
            return None
        end = 0 if frm in base_clip_family else row_of(frm).get('end_cm', 0)
        start = 0 if to in base_clip_family else row_of(to).get('start_cm', 0)
        if a == b:
            return end + start if a in fam_bases else None
        for x, y in ((a, b), (b, a)):
            if (g := (family_gaps.get(x) or {}).get(y)) is not None:
                return g
        return max((cm for cm, f in ((end, a), (start, b)) if f not in fam_bases), default=None)

    def redraw_gap(loop, clip):
        return max((g for g in [runtime_gap(loop, clip), runtime_gap(clip, loop)] if g is not None), default=None)

    def measured_gap(frm, to):
        if frm not in pose_ends or to not in pose_ends:
            return None
        return round(gap_cm(pose_ends[frm][0 if loops(frm) else 1][1], pose_ends[to][0][1]), 1)

    hub_clip = fam_bases.get(hub) if hub else (bindings or {}).get('overview')
    relax_clip = (bindings or {}).get('relax') or fam_bases.get('relax')
    idle_bases = [c for c in dict.fromkeys([hub_clip, relax_clip]) if c]

    ml = im.get('motion_library') or {}
    contexts = defaultdict(list)
    for c, e in ml.items():
        if e.get('reviewed'):
            for ctx in dict.fromkeys(e.get('contexts') or []):
                contexts[ctx].append(c)

    def weight(c, ctx):
        e = ml.get(c) or {}
        w = (e.get('context_weights') or {}).get(ctx)
        return w if w is not None else e.get('weight', 1)

    events = im.get('events') or {}
    tiers = im.get('idle_tiers') or []
    activities = im.get('activities') or {}
    speech = im.get('speech_gestures') or {}
    fidget = im.get('idle_fidget') or {}

    # Standing and lifted pool clips the runtime never draws: start or chain rest in an excluded family, with no unbridged reason.
    excluded = set()
    for c in sorted(motion_families.pooled(im)):
        if stance_start(c) in postures - {'stand', *LIFTED_POSTURES} or (ml.get(c) or {}).get('unbridged') or row_of(c).get('start') is None:
            continue
        path, repeat = motion_families.walk_exits(c, entries, returns)
        if {row_of(c)['start'], row_of(repeat or path[-1]).get('end')} & set(EXCLUDED_FAMILIES):
            excluded.add(c)

    tier_postures = []
    for t in tiers:
        hs = {x for p in t['pool'] for x in (stance_start(p['clip']), posture(p['clip']))}
        tier_postures.append(t.get('stance') or (hs.pop() if len(hs) == 1 and hs <= postures else 'stand'))

    # ---- uses ----
    uses = defaultdict(list)

    def add(clip, **u):
        u = {'active': True, **{k: v for k, v in u.items() if v is not None}}
        if u not in uses[clip]:
            uses[clip].append(u)

    def group_of_event(name):
        if name.startswith('session.'):
            return name if name in SESSION_GROUPS else 'session.thinking'
        if name.startswith(('click.', 'drag.', 'character.', 'point')):
            return 'click'
        if name.startswith('rest.'):
            return 'rest'
        return 'idle'

    seat_loops = defaultdict(list)  # posture -> [(loop, 'host'|'held', seat use id)]
    # HostSeat (surface 'seat') draws posture pools at its loop's boundaries; HostWindowSeat only holds its loop.
    for u in affordance:
        if u.get('surface') == 'seat':
            seat_loops[posture(u['loop'])].append((u['loop'], 'host', u['id']))
    for c, e in entries.items():
        if held(c) and posture(c) != 'stand' and c in clips and not any(c == l for v in seat_loops.values() for l, _, _ in v):
            seat_loops[posture(c)].append((c, 'held', None))

    def drawn(kind, key, group, pool, library, pst, can_draw, **fields):
        """Uses of the clips a pool draws: its motion_library rows, which replace its own, else its own. can_draw(loop kind, clip):
        whether a loop of posture pst draws the clip; fields: each use's other fields."""
        for p in pool if library else ():
            if p['clip'] not in library:
                add(p['clip'], type=kind, key=key, group=group, active=False)
        for c, w in [(c, weight(c, key)) for c in library] if library else [(p['clip'], p.get('weight', 1)) for p in pool]:
            u = dict(type=kind, key=key, group=group, weight=w, **fields)
            if not w or c in excluded:
                u['active'] = False
            elif pst != 'stand':
                u['loops'] = [(loop, use_id) for loop, host, use_id in seat_loops.get(pst, []) if can_draw(host, c)]
                u['active'] = bool(u['loops'])
            add(c, **u)

    for key, e in events.items():
        name, _, pst = key.partition('@')
        pst = pst or 'stand'
        library = contexts.get(key) or []
        # ActorMotionController.playClickReaction reads click.single and the region pools from events; click.repeat goes through playEvent.
        if name.startswith('click.') and name != 'click.repeat':
            for c in library:
                add(c, type='event', key=key, group=group_of_event(name), active=False)
            library = []
        drawn('event', key, group_of_event(name), e['pool'], library, pst, lambda _, c: requested_loop(c) is None,
              no_repeat=e.get('no_repeat'), posture=pst if pst != 'stand' else None)
    for ctx, cs in contexts.items():
        if ctx.startswith(('session.', 'click.', 'drag.', 'character.', 'rest.')) and ctx not in events:
            for c in cs:
                add(c, type='event', key=ctx, group=group_of_event(ctx.partition('@')[0]), active=False)

    for i, t in enumerate(tiers):
        ctx = f'idle.t{i + 1}'
        pst = tier_postures[i]
        # HostSeat draws a seated tier at its seat loop; a held air or boss loop draws its own posture's tier.
        drawn('tier', ctx, 'idle', t['pool'], contexts.get(ctx), pst,
              lambda kind, c: (kind == 'host' or pst in LIFTED_POSTURES) and requested_loop(c) is None and stance_start(c) == pst and posture(c) == pst,
              after_s=t.get('after_s'), interval_s=t.get('interval_s') or t.get('after_s'), no_repeat=t.get('no_repeat'), stance=pst)
    for ctx in contexts:
        m = re.fullmatch(r'idle\.t(\d+)', ctx)
        if m and int(m.group(1)) > len(tiers):
            for c in contexts[ctx]:
                add(c, type='tier', key=ctx, group='idle', active=False)

    for name, lists in activities.items():
        ctx = 'activity.' + name
        grp = ACTIVITY_GROUP.get(name, 'idle')
        lib_ctx = contexts.get(ctx, [])
        listed = [c for cs in lists.values() for c in cs]
        for c in listed:
            add(c, type='activity', key=name, group=grp, active=bool(requested_loop(c)) or not lib_ctx)
        explicit_held = any(requested_loop(c) for c in listed)
        for c in lib_ctx:
            add(c, type='activity', key=name, group=grp, weight=weight(c, ctx), active=not (requested_loop(c) and explicit_held))
    for ctx, cs in contexts.items():
        name = ctx.removeprefix('activity.')
        if name != ctx and name not in activities:
            for c in cs:
                add(c, type='activity', key=name, group=ACTIVITY_GROUP.get(name, 'idle'), active=False)

    gestures = contexts.get('speech.gesture') or []
    for c in gestures:
        add(c, type='speech', key='speech.gesture', group='speech', weight=weight(c, 'speech.gesture'), interval_s=speech.get('interval_seconds'))
    for c in speech.get('clips') or []:
        if c not in gestures:
            add(c, type='speech', key='speech_gestures', group='speech', interval_s=speech.get('interval_seconds'), active=not gestures)

    primary = {}
    for c in entries:
        for it in entry_of(c).get('intents') or []:
            add(c, type='intent', key=it, group='speech',
                active=c == primary.setdefault(it, c) and bool(requested_loop(c) or not contexts.get('intent.' + it)))
    for ctx, cs in contexts.items():
        it = ctx.removeprefix('intent.')
        for c in cs if it != ctx else ():
            add(c, type='intent', key=it, group='speech', weight=weight(c, ctx),
                active=it in INTENTS and not (it in primary and requested_loop(primary[it])))

    for c in fidget.get('clips') or []:
        add(c, type='fidget', key='idle_fidget', group='idle', active=not tiers)
    for c in im.get('click_reactions') or []:
        add(c, type='click_reaction', key='click_reactions', group='click', active='click.single' not in events)
    if im.get('point_clip'):
        add(im['point_clip'], type='point', key='point_clip', group='click')

    for c, e in entries.items():
        for v in e.get('idle_variants') or []:
            add(v, type='idle_variant', key=c, group='rest')

    for u in affordance:
        for role in ('enter', 'loop', 'exit'):
            if u.get(role):
                add(u[role], type='seat', key=u['id'], group='seat')
        for v in u.get('variants') or []:
            # A seat of another surface plays its loop alone.
            add(v['clip'], type='seat', key=u['id'], group='seat', active=u.get('surface') == 'seat')

    for role in ('overview', 'relax', 'from_overview'):
        if (bindings or {}).get(role):
            add(bindings[role], type='binding', key=role, group='base')
    for c in (bindings or {}).get('idle_bases') or []:
        add(c, type='binding', key='idle_base', group='base')
    for f, c in fam_bases.items():
        add(c, type='base', key=f, group='base', hub=(f == hub) or None)
    for k, c in bridges.items():
        add(c, type='bridge', key=k, group='base')

    for row in actions:
        for c in [*(row.get('clips') or []), *(row.get('required_clips') or [])]:
            add(c, type='action', key=row['id'], name=row.get('name'), active=False)

    # A held loop's idle variants play only when something reaches that loop.
    reachable = set()
    for c, us in uses.items():
        if any(u['active'] and u['type'] != 'idle_variant' for u in us):
            todo = [c]
            while todo:
                x = todo.pop()
                for y in chain(x):
                    if y not in reachable:
                        reachable.add(y)
                        ex = (entries.get(y) or {}).get('exit')
                        if ex:
                            todo.append(ex)
    for c, us in uses.items():
        for u in us:
            if u['type'] == 'idle_variant' and u['key'] not in reachable:
                u['active'] = False

    # ---- groups ----
    order = [g for g, _ in GROUPS]

    def group_of(c):
        """c's group; one the runtime plays goes before one only a pool or seat it skips names. None without either."""
        us = [u for u in uses.get(c, []) if u.get('group')]
        return min([u['group'] for u in us if u['active']] or [u['group'] for u in us], key=order.index, default=None)

    direct_group = {c: g for c in uses if (g := group_of(c))}

    def chain_with_exits(start):
        """The policy chain from `start`, then the chain from each held clip's exit."""
        out, todo = [], [start]
        while todo:
            for x in chain(todo.pop(0)):
                if x not in out:
                    out.append(x)
                    ex = entry_of(x).get('exit')
                    if ex and held(x) and ex not in out:
                        todo.append(ex)
        return out

    # chain members inherit their start's group
    member_of = defaultdict(list)
    for s in direct_group:
        for x in chain_with_exits(s)[1:]:
            if s not in member_of[x]:
                member_of[x].append(s)
    for x, ss in member_of.items():
        for s in ss:
            live = any(u['active'] for u in uses[s] if u['type'] != 'chain')
            add(x, type='chain', key=s, group=direct_group[s], active=live)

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
            elif e.get('next'):
                n = e['next']
                kind = 'exit' if held(c) and e.get('exit') == n else 'next'
                if n in base_clip_family:
                    to_base(c, n, crossfade, False, kind)
                else:
                    edge(c, n, kind, eff_blend(n, crossfade))
                todo.append(n)
            if e.get('exit') and e['exit'] != e.get('next'):
                edge(c, e['exit'], 'exit', eff_blend(e['exit'], crossfade))
                todo.append(e['exit'])
            for v in e.get('idle_variants') or []:
                edge(c, v, 'variant', eff_blend(v, crossfade))
                todo.append(v)
            rests = not next_clip(c) and not (e.get('exit') and held(c)) and not e.get('idle_variants') and c not in base_clip_family
            # the runtime blends no other stance down to her bases: a resting air or boss clip goes back only along an exit
            if rests and posture(c) == 'stand':
                d = return_blend(c) if r.get('auto_return_exit_normalized') is not None else None
                for b in idle_bases:
                    to_base(c, b, crossfade if d is None else d, False, 'end')

    for a, b in permutations(idle_bases, 2):
        to_base(a, b, crossfade, False, 'base')

    seat_handled = set()
    for c, us in uses.items():
        for u in us:
            if not u['active']:
                continue
            t = u['type']
            if u.get('loops'):
                for loop, seat in u['loops']:
                    gap = redraw_gap(loop, c)
                    # agentd chooser.py _detour_blend stretches over any gap.
                    blend = stretched(gap, eff_blend(c, crossfade), -1)
                    edge(loop, c, 'detour', blend)
                    edge(c, loop, 'detour', blend if seat is None else stretched(gap, SEAT_RETURN_BLEND_S, -1))
            elif t in ('event', 'tier', 'activity', 'speech', 'intent', 'point', 'click_reaction', 'fidget'):
                entry(c)
                walk(c)
            elif t == 'seat' and u['key'] not in seat_handled:
                seat_handled.add(u['key'])
                use = next(x for x in affordance if x['id'] == u['key'])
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
                for v in (use.get('variants') or []) if use.get('surface') == 'seat' else ():
                    vc = v['clip']
                    g_in, g_out = (g if (g := row_of(vc).get(k)) is not None and g > BLEND_CURVE[0][0] else None for k in ('start_cm', 'end_cm'))
                    edge(loop, vc, 'seat_variant', eff_blend(vc, SEAT_BLEND_S) if g_in is None else blend_seconds(g_in))
                    edge(vc, loop, 'seat_variant', eff_blend(loop, SEAT_BLEND_S) if g_out is None else max(SEAT_RETURN_BLEND_S, blend_seconds(g_out)))

    # ---- chains for the timelines ----
    def hold_range(c):
        """(low, high) seconds of a loop segment; None when nothing times it."""
        e = entry_of(c)
        if held(c) and e.get('idle_variants'):
            return e.get('idle_interval_s')
        if not held(c) and not loops(c):
            return None
        if not held(c) and e.get('hold_seconds') is not None:
            return [float(e['hold_seconds'])] * 2
        for u in affordance:
            if held(c) and u['loop'] == c:
                return None
            for v in u.get('variants') or []:
                if v['clip'] == c and v.get('hold_s'):
                    return v['hold_s']
        if not held(c) and any(u['type'] in ('event', 'tier') and (u.get('posture') or u.get('stance', 'stand')) != 'stand' for u in uses.get(c, [])):
            return SEAT_DETOUR_HOLD_S

    def chain_doc(start):
        segs, prev = [], None
        for c in chain_with_exits(start):
            hold = hold_range(c)
            seg = dict(clip=c, length_s=r3(length(c)), loop=loops(c), hold_range_s=[r3(x) for x in hold] if hold else None)
            if prev is not None:
                e = edges.get((prev, c))
                sourced = return_blend(prev) if returns.get(prev) == c else None
                seg['blend_in_s'] = e['blend_s'] if e else r3(eff_blend(c, crossfade) if sourced is None else sourced)
            segs.append({k: v for k, v in seg.items() if v is not None})
            prev = c
        return segs

    chains = {}
    reached = set()
    for c in clips:
        e = entry_of(c)
        # A directed handoff only runs from its named source, so its destination stays a start of its own.
        successor = None if stance_of(c).get('transition_from') else next_clip(c)
        reached.update(x for x in [successor, e.get('exit')] + list(e.get('idle_variants') or []) if x and x != c)
    roots = [c for c in direct_group if c in clips] + [c for c in clips if c not in reached and c not in direct_group]
    for s in roots:
        segs = chain_doc(s)
        if len(segs) == 1 and s in reached:
            continue
        chains[s] = segs

    # ---- clips ----
    media_clips = {t['clip'] for t in doc('animation/motion-media.json', {'tracks': []})['tracks']}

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
        st = stance_of(c)
        row = dict(
            name=c, group=group_of(c) or 'unwired', length_s=r3(length(c)), loop=loops(c), hold_s=r3(entry_of(c).get('hold_seconds')),
            origin=origin(c), blend_in_s=r3(blend_in[c]['blend_in_s']) if c in blend_in else None,
            # measured_here: not in pose-families.json, so a later build with this graph as previous takes it from here.
            family={k: fam_rows[c][k] for k in ('start', 'end', 'measured_here') if k in fam_rows[c]} if c in fam_rows else None,
            stance=dict(start=st.get('stance_start'), end=st.get('stance_end')) if st else None,
            uses=[{k: u[k] for k in USE_FIELDS if k in u} for u in uses.get(c, []) if u['type'] in READ_USES and (u['active'] or u['type'] == 'action')],
        )
        out_clips.append({k: v for k, v in row.items() if v is not None})
    # kinds only where there are several.
    out_edges = [{'from': frm, 'to': to, 'kind': e['kinds'][0], **({'kinds': e['kinds']} if len(e['kinds']) > 1 else {}), 'blend_s': e['blend_s'],
                  'gap': measured_gap(frm, to), 'runtime_gap_cm': r1(runtime_gap(frm, to))} for (frm, to), e in edges.items()]
    result = dict(
        schema=SCHEMA, character=character, crossfade_s=crossfade,
        groups=[dict(id=g, title=t) for g, t in GROUPS],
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


def archive_frames(archive_path, names, humanoid):
    """({clip: (rotations, positions, scales) of its first and last frame}, {clip: clip document}), of the clips that can be read."""
    # interaction_motion is not in the shipped content (source_fingerprint.CONTENT_SOURCES), which always has a previous graph.
    from .interaction_motion import MotionArchive
    ends, meta = {}, {}
    archive = MotionArchive(archive_path, humanoid)
    for name in names:
        try:
            meta[name], _, pose = archive.sample(name, [0, -1])
            ends[name] = tuple(pose[k] for k in ['rotations', 'positions', 'scales'])
        except (OSError, ValueError, KeyError, IndexError):
            continue
    return ends, meta
