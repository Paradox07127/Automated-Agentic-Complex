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
# Pack data files the graph reads; any may be absent.
DOCUMENTS = [('animation', n) for n in ['intent-motion-map.json', 'motion-bindings.json', 'pose-families.json', 'supplemental-clips.json',
                                         'actions.json', 'motion-media.json']] + \
            [('interaction', n) for n in ['motion-metadata.json', 'blend-times.json', 'affordance-uses.json', 'actions.json', 'locomotion.json',
                                           'directional-locomotion.json', 'pose-scenes.json', 'composites.json']]
# Values the native runtime hard-codes: {name: (value, where)}.
RUNTIME = dict(
    blend_curve=([[8.0, 0.25], [25.0, 0.6], [40.0, 0.9], [55.0, 0.9], [75.0, 1.2]], 'ActorPoseFamilies.blendCurve'),
    excluded_families=(['boss'], 'agentd motion/chooser.py EXCLUDED_FAMILIES'),
    lifted_postures=(['air', 'boss'], 'ActorMotionPolicy.liftedPostures'),
    intents=(['idle', 'listen', 'think', 'speak', 'greet', 'acknowledge', 'explain', 'offer', 'uncertain', 'reassure', 'celebrate', 'apologize'],
             'ActorMotionController.intents'),
    urgent_events=(['session.approval', 'session.input', 'session.error'], 'ActorMotionController.urgentEvents'),
    seat_blend_s=(0.25, 'HostSeat blend'),
    seat_off_loop_return_blend_s=(0.8, 'HostSeat offLoopReturnBlend'),
    seat_detour_hold_s=([8.0, 20.0], 'HostSeat hold'),
    window_seat_fade_s=(0.2, 'HostWindowSeat.fadeSeconds'),
)
SESSION_GROUPS = ['session.thinking', 'session.tool', 'session.subagent', 'session.approval', 'session.input', 'session.done', 'session.error']
GROUPS = [
    ('base', '基础站姿与桥接', None),
    ('session.thinking', '思考', 'session'), ('session.tool', '用工具', 'session'), ('session.subagent', '子 agent', 'session'),
    ('session.approval', '等你批准', 'session'), ('session.input', '等你输入', 'session'), ('session.done', '完成', 'session'),
    ('session.error', '出错', 'session'),
    ('click', '点击与进场', None), ('idle', '空闲各档', None), ('speech', '说话手势', None), ('seat', '坐下与座位', None),
    ('rest', '休息', None), ('unwired', '包里有但没接到任何地方的片段', None),
]
POOL_TYPES = {'event', 'tier', 'activity', 'speech', 'intent', 'fidget', 'click_reaction', 'point', 'idle_variant', 'seat', 'chain',
              'base', 'bridge', 'binding'}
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
        ends, meta, failed = archive_frames(archive_path, clips, humanoid)
    else:
        ends, failed = {}, [n for n in clips if n not in previous['poses']]
        meta = {n: read(root/r['file']) for n, r in clips.items()}
    clips.update({n: r for n, r in (added or {}).items() if n not in clips})
    unmapped = [f'{n}: pose not measurable' for n in failed + [n for n in added or {} if n not in ends]]

    def note(text):
        if text not in unmapped:
            unmapped.append(text)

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

    K = {k: dict(value=v, source=s) for k, (v, s) in RUNTIME.items()}
    for key, default, name in (('seat_redraw_cm', 55.0, 'defaultSeatRedrawCm'), ('seat_variant_hold_s', 20.0, 'defaultSeatVariantHoldS')):
        K[key] = dict(value=default, source='ActorMotionPolicy.'+name) if im.get(key) is None \
            else dict(value=im[key], source='intent-motion-map '+key)
    curve, excluded_set, lifted, intents_known, _, seat_blend, off_loop_blend, detour_hold, window_fade = (v for v, _ in RUNTIME.values())
    seamless = curve[0][0]

    def blend_seconds(gap):
        if gap <= curve[0][0]:
            return curve[0][1]
        for (ac, asec), (bc, bsec) in zip(curve, curve[1:]):
            if gap <= bc:
                return asec + (bsec - asec) * (gap - ac) / (bc - ac)
        return curve[-1][1]

    # ---- poses and families ----
    if previous is None:
        poses = Poses(read(root/archive['rig']['file']), humanoid) if ends else None
        pose_ends = {n: poses.endpoints(*v) for n, v in ends.items()}
    else:
        # A graph keeps no stances, so its clips' measured families are taken as they are below.
        pose_ends = {n: tuple((None, [[x / 100 for x in p] for p in e[k]]) for k in ['start', 'end'])
                     for n, e in previous['poses'].items() if n in clips}
        previous_families = {c['name']: c['family'] for c in previous['clips'] if c.get('family', {}).get('measured_here')}
    families = pf or {}
    fam_bases, bridges, references, family_gaps, file_rows = (
        families.get(k) or {} for k in ('bases', 'bridges', 'references', 'family_gaps_cm', 'clips'))
    base_clip_family = {c: f for f, c in fam_bases.items()}
    hub = families.get('hub')
    row_of = lambda c: file_rows.get(c) or {}
    fam_rows = {n: dict(file_rows[n], measured_here=False) for n in clips if n in file_rows}
    named = dict(fam_bases, **references)
    if pf and set(named.values()) <= set(pose_ends):
        first = {f: pose_ends[c][0] for f, c in named.items()}
        for n in clips:
            if n in file_rows or n not in pose_ends:
                continue
            if previous is None:
                (s, s_cm), (e, e_cm) = (nearest(x, first) for x in pose_ends[n])
                fam_rows[n] = dict(start=s, end=e, start_cm=s_cm, end_cm=e_cm, measured_here=True)
            elif n in previous_families:
                fam_rows[n] = previous_families[n]
    elif pf:
        note('pose-families bases not measurable; clips it lacks have no family')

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

    postures = {'stand', 'sit', 'floor', 'lie', *lifted}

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
            note(f'gap {frm} > {to} not measurable')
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
    excluded = {}
    for c in sorted(motion_families.pooled(im)):
        if stance_start(c) in postures - {'stand', *lifted} or (ml.get(c) or {}).get('unbridged') or row_of(c).get('start') is None:
            continue
        path, repeat = motion_families.walk_exits(c, entries, returns)
        fam = next((f for f in [row_of(c)['start'], row_of(repeat or path[-1]).get('end')] if f in excluded_set), None)
        if fam:
            excluded[c] = fam

    tier_postures = []
    for t in tiers:
        hs = {x for p in t['pool'] for x in (stance_start(p['clip']), posture(p['clip']))}
        tier_postures.append(t.get('stance') or (hs.pop() if len(hs) == 1 and hs <= postures else 'stand'))

    # ---- uses ----
    uses = defaultdict(list)

    def add(clip, **u):
        u.setdefault('active', True)
        u = {k: v for k, v in u.items() if v is not None}
        if 'mood' in u:
            mood = u.pop('mood')
            for x in uses[clip]:
                if {k: v for k, v in x.items() if k != 'moods'} == u:
                    x['moods'].append(mood)
                    return
            u['moods'] = [mood]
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

    def drawn(kind, key, group, pool, own, library, covered, pst, can_draw, no_loop, fields):
        """Uses of the clips a pool draws: its motion_library rows, which replace its own (covered says so), else its own.
        can_draw(loop kind, clip): whether a loop of posture pst draws the clip; fields: each use's other fields."""
        if library:
            for p in pool:
                if p['clip'] not in library:
                    add(p['clip'], type=kind, key=key, group=group, via=own, weight=p.get('weight', 1) if kind == 'event' else None,
                        active=False, reason=covered)
            rows = [(c, weight(c, key), 'motion_library') for c in library]
        else:
            rows = [(p['clip'], p.get('weight', 1), own) for p in pool]
        for c, w, via in rows:
            u = dict(type=kind, key=key, group=group, via=via, weight=w, **fields(c))
            if not w:
                u.update(active=False, reason='权重 0')
            elif c in excluded:
                u.update(active=False, reason=f'起始或收尾在 {excluded[c]} 族，运行时不会抽到')
            elif pst != 'stand':
                u['loops'] = [dict(loop=loop, drawn=can_draw(host, c), gap_cm=r1(redraw_gap(loop, c)), seat=use_id)
                              for loop, host, use_id in seat_loops.get(pst, [])]
                if not any(x['drawn'] for x in u['loops']):
                    u.update(active=False, reason=no_loop)
            add(c, **u)

    for key, e in events.items():
        name, _, pst = key.partition('@')
        pst = pst or 'stand'
        grp = group_of_event(name)
        library = contexts.get(key) or []
        # ActorMotionController.playClickReaction reads click.single and the region pools from events; click.repeat goes through playEvent.
        if name.startswith('click.') and name != 'click.repeat':
            for c in library:
                add(c, type='event', key=key, group=grp, via='motion_library', active=False,
                    reason=f'{name} 只从 events 池抽（playClickReaction）')
            library = []
        drawn('event', key, grp, e['pool'], 'events', library, f'motion_library 的 {key} 覆盖了 events 池', pst,
              lambda _, c: requested_loop(c) is None, f'没有能抽到它的 {pst} 循环',
              lambda _: dict(cooldown_s=e.get('cooldown_s'), interrupt=e.get('interrupt'), repick_gap_s=e.get('repick_gap_s'),
                             no_repeat=e.get('no_repeat'), posture=pst if pst != 'stand' else None))
    for ctx, cs in contexts.items():
        if ctx.startswith(('session.', 'click.', 'drag.', 'character.', 'rest.')) and ctx not in events:
            for c in cs:
                add(c, type='event', key=ctx, group=group_of_event(ctx.partition('@')[0]), via='motion_library', active=False,
                    reason=f'events 里没有 {ctx}')

    for i, t in enumerate(tiers):
        ctx = f'idle.t{i + 1}'
        pst = tier_postures[i]
        # HostSeat draws a seated tier at its seat loop; a held air or boss loop draws its own posture's tier.
        drawn('tier', ctx, 'idle', t['pool'], 'idle_tiers', contexts.get(ctx), f'motion_library 的 {ctx} 覆盖了档位池', pst,
              lambda kind, c: (kind == 'host' or pst in lifted) and requested_loop(c) is None and stance_start(c) == pst and posture(c) == pst,
              f'没有能抽到它的 {pst} 座位循环',
              lambda c: dict(after_s=t.get('after_s'), interval_s=t.get('interval_s') or t.get('after_s'), no_repeat=t.get('no_repeat'),
                             min_gap_s=(t.get('min_gap_s') or {}).get(c), stance=pst))
    for ctx in contexts:
        m = re.fullmatch(r'idle\.t(\d+)', ctx)
        if m and int(m.group(1)) > len(tiers):
            for c in contexts[ctx]:
                add(c, type='tier', key=ctx, group='idle', via='motion_library', active=False, reason=f'idle_tiers 没有第 {m.group(1)} 档')

    for name, lists in activities.items():
        ctx = 'activity.' + name
        grp = ACTIVITY_GROUP.get(name, 'idle')
        lib_ctx = contexts.get(ctx, [])
        for mood, cs in lists.items():
            for c in cs:
                active = bool(requested_loop(c)) or not lib_ctx
                add(c, type='activity', key=name, mood=mood, group=grp, via='activities', active=active,
                    held=bool(requested_loop(c)) or None,
                    reason=None if active else f'motion_library 的 {ctx} 覆盖了这个一次性列表')
        explicit_held = any(requested_loop(c) for cs in lists.values() for c in cs)
        for c in lib_ctx:
            active = not (requested_loop(c) and explicit_held)
            add(c, type='activity', key=name, group=grp, via='motion_library', weight=weight(c, ctx), active=active,
                reason=None if active else f'activities.{name} 自己的持续动作优先')
    for ctx, cs in contexts.items():
        name = ctx.removeprefix('activity.')
        if name != ctx and name not in activities:
            for c in cs:
                add(c, type='activity', key=name, group=ACTIVITY_GROUP.get(name, 'idle'), via='motion_library', active=False,
                    reason=f'intent-motion-map 没有 activities.{name}，运行时不读')

    gestures = contexts.get('speech.gesture') or []
    for c in gestures:
        add(c, type='speech', key='speech.gesture', group='speech', via='motion_library', weight=weight(c, 'speech.gesture'),
            interval_s=speech.get('interval_seconds'))
    for c in speech.get('clips') or []:
        if not gestures:
            add(c, type='speech', key='speech_gestures', group='speech', via='speech_gestures', interval_s=speech.get('interval_seconds'))
        elif c not in gestures:
            add(c, type='speech', key='speech_gestures', group='speech', via='speech_gestures', active=False,
                reason='motion_library 的 speech.gesture 覆盖了它')

    primary = {}
    for c in entries:
        for it in entry_of(c).get('intents') or []:
            u = dict(type='intent', key=it, group='speech', via='clips.intents')
            if c != primary.setdefault(it, c):
                add(c, **u, active=False, reason=f'{it} 的首个片段是 {primary[it]}')
            elif requested_loop(c):
                add(c, **u, held=True, stroke_s=entries[c].get('stroke_s'))
            elif contexts.get('intent.' + it):
                add(c, **u, active=False, reason=f'motion_library 的 intent.{it} 覆盖了它（clause gestures 打开时才用它）')
            else:
                add(c, **u, stroke_s=entries[c].get('stroke_s'))
    for ctx, cs in contexts.items():
        it = ctx.removeprefix('intent.')
        for c in cs if it != ctx else ():
            u = dict(type='intent', key=it, group='speech', via='motion_library')
            if it not in intents_known:
                add(c, **u, active=False, reason=f'运行时不认识意图 {it}')
            elif it in primary and requested_loop(primary[it]):
                add(c, **u, active=False, reason=f'{primary[it]} 是持续动作，优先')
            else:
                add(c, **u, weight=weight(c, ctx))

    for c in fidget.get('clips') or []:
        add(c, type='fidget', key='idle_fidget', group='idle', interval_s=fidget.get('interval_seconds'), active=not tiers,
            reason='有 idle_tiers 时运行时不用 idle_fidget' if tiers else None)
    for c in im.get('click_reactions') or []:
        add(c, type='click_reaction', key='click_reactions', group='click', active='click.single' not in events,
            reason='有 events.click.single 时运行时不用 click_reactions' if 'click.single' in events else None)
    if im.get('point_clip'):
        add(im['point_clip'], type='point', key='point_clip', group='click')

    for c, e in entries.items():
        for v in e.get('idle_variants') or []:
            add(v, type='idle_variant', key=c, group='rest', interval_s=e.get('idle_interval_s'), weight=weight(v, 'activity.relax'))

    for u in affordance:
        for role in ('enter', 'loop', 'exit'):
            if u.get(role):
                add(u[role], type='seat', key=u['id'], role=role, group='seat', surface=u.get('surface'), enter_style=u.get('enter_style'))
        for v in u.get('variants') or []:
            ok = u.get('surface') == 'seat'
            add(v['clip'], type='seat', key=u['id'], role='variant', variant=v['id'], group='seat', after_loop_s=v.get('after_loop_s'),
                cooldown_s=v.get('cooldown_s'), hold_s=v.get('hold_s'), hold_policy=v.get('hold_policy'), props=v.get('props'),
                active=ok, reason=None if ok else f'{u.get("surface")} 座位只播它的循环，不播变体')

    for role in ('overview', 'relax', 'from_overview'):
        if (bindings or {}).get(role):
            add(bindings[role], type='binding', key=role, group='base')
    for c in (bindings or {}).get('idle_bases') or []:
        add(c, type='binding', key='idle_base', group='base')
    for f, c in fam_bases.items():
        add(c, type='base', key=f, group='base', hub=(f == hub) or None)
    for k, c in bridges.items():
        add(c, type='bridge', key=k, group='base')
    for f, c in references.items():
        add(c, type='family_reference', key=f, group='base', active=False, reason='只作姿势族的量尺')

    # Played by host executors outside the motion policy: walking, pose scenes, prop composites.
    for role, c in (doc('interaction/locomotion.json', {}).get('clips') or {}).items():
        add(c, type='locomotion', key=role, via='locomotion.json', group=None)
    for prof in doc('interaction/directional-locomotion.json', {}).get('profiles') or []:
        for role, c in [('loop', prof.get('clip')), ('start', (prof.get('start') or {}).get('clip')), ('stop', (prof.get('stop') or {}).get('clip'))]:
            if c:
                add(c, type='locomotion', key=prof.get('id'), role=role, via='directional-locomotion.json', group=None)
    for sc in doc('interaction/pose-scenes.json', {}).get('scenes') or []:
        for role, c in [('loop', sc.get('loop')), ('return', sc.get('return_clip'))] + [('variant', v.get('clip')) for v in sc.get('variants') or []]:
            if c:
                add(c, type='pose_scene', key=sc.get('id'), role=role, group=None)
    for b in doc('interaction/composites.json', {}).get('bindings') or []:
        add(b['ownerClip'], type='composite', key=b.get('entity'), animation=b.get('animation'), group=None)

    for row in actions:
        for c, role in [(c, None) for c in row.get('clips') or []] + [(c, 'required') for c in row.get('required_clips') or []]:
            add(c, type='action', key=row['id'], name=row.get('name'), section=row.get('section'), role=role, group=None, active=False,
                reason='手动动作面板')

    for c in uses:
        if c not in clips:
            note(f'{c}: used by the pack but missing from the archive')

    # A held loop's idle variants play only when something reaches that loop.
    reachable = set()
    for c, us in uses.items():
        if any(u['active'] and u['type'] in POOL_TYPES - {'idle_variant', 'chain'} for u in us):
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
                u.update(active=False, reason=f'没有池子会走到持续循环 {u["key"]}')

    # ---- groups ----
    order = [g for g, _, _ in GROUPS]

    def group_of(c):
        """(c's group, whether only a pool or seat the runtime skips names it)."""
        us = [u for u in uses.get(c, []) if u.get('group')]
        live = [u['group'] for u in us if u['active']]
        gs = live or [u['group'] for u in us if u['type'] not in ('family_reference', 'action')]
        return min(gs, key=order.index) if gs else None, bool(gs and not live)

    direct_group = {c: g for c in uses if (g := group_of(c)[0])}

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
            add(x, type='chain', key=s, group=direct_group[s], active=live, reason=None if live else f'{s} 不会被抽到')
    # ---- edges ----
    edges = {}

    def edge(frm, to, kind, blend, rule, why):
        if frm is None or to is None or frm == to:
            return
        e = edges.get((frm, to))
        if e is None:
            e = edges[(frm, to)] = dict(kinds=[], blend_s=r3(blend), blend_rule=rule, why=[], gap=measured_gap(frm, to),
                                        runtime_gap_cm=r1(runtime_gap(frm, to)))
        if kind not in e['kinds']:
            e['kinds'].append(kind)
        if why and why not in e['why']:
            e['why'].append(why)
        if e['blend_s'] is None and blend is not None:
            e['blend_s'], e['blend_rule'] = r3(blend), rule

    def default_rule(c):
        return 'blend-times 覆盖' if c in blend_in else f'默认 {crossfade}'

    def stretched(gap, blend, rule, least=seamless):
        """(blend, rule), or the runtime's blend over a gap of more than least cm where that takes longer."""
        if gap is not None and gap > least and blend_seconds(gap) > blend:
            return blend_seconds(gap), f'按 {r1(gap)} cm 族间距拉长'
        return blend, rule

    def to_base(frm, target, duration, sourced, why, kind):
        """transition(target) where target is a base: the bridge between the families, else a blend over their gap."""
        a, b = fam_of(frm), start_fam(target)
        via = bridges.get(f'{a}>{b}') if a != b else None
        if via:
            edge(frm, via, kind, eff_blend(via, duration), f'换到桥接片段 {via}，用它的混合时间', why)
            bridge_out(via)
            return
        plain = (duration, '源数据给的时间') if sourced else (eff_blend(target, duration), default_rule(target))
        edge(frm, target, kind, *stretched(runtime_gap(frm, target), *plain), why)

    def seat_rule(clip):
        return 'blend-times 覆盖' if clip in blend_in else f'座位默认 {seat_blend:g} s'

    bridged = set()

    def bridge_out(via):
        if via in bridged:
            return
        bridged.add(via)
        for k, c in bridges.items():
            if c == via:
                d = return_blend(via)
                to_base(via, fam_bases[k.partition('>')[2]], crossfade if d is None else d, d is not None, f'桥接 {k} 走完', 'bridge')

    def entry(clip, why):
        """A drawn chain start: she first moves to its start family's base, then blends into it."""
        base = fam_bases.get(row_of(clip).get('start'))
        base = None if base == clip else base
        for idle in idle_bases if base else ():
            if idle != base:
                to_base(idle, base, crossfade, False, f'先回 {start_fam(clip)} 站姿再做 {clip}', 'base')
        for frm in [base] if base else idle_bases:
            edge(frm, clip, 'start', *stretched(runtime_gap(frm, clip), eff_blend(clip, crossfade), default_rule(clip)), why)

    walked = set()

    def walk(start, why):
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
                    to_base(c, n, d, True, why, 'auto_return')
                else:
                    edge(c, n, 'auto_return', d, '源数据给的时间', why)
                todo.append(n)
            elif e.get('next'):
                n = e['next']
                kind = 'exit' if held(c) and e.get('exit') == n else 'next'
                if n in base_clip_family:
                    to_base(c, n, crossfade, False, why, kind)
                else:
                    edge(c, n, kind, eff_blend(n, crossfade), default_rule(n), '请求结束时' if kind == 'exit' else why)
                todo.append(n)
            if e.get('exit') and e['exit'] != e.get('next'):
                n = e['exit']
                edge(c, n, 'exit', eff_blend(n, crossfade), default_rule(n), '请求结束时' if held(c) else '被打断时')
                todo.append(n)
            for v in e.get('idle_variants') or []:
                edge(c, v, 'variant', eff_blend(v, crossfade), default_rule(v),
                     '持续 {:g}–{:g} s 后换变体'.format(*e['idle_interval_s']) if e.get('idle_interval_s') else '换变体')
                todo.append(v)
            rests = not next_clip(c) and not (e.get('exit') and held(c)) and not e.get('idle_variants') and c not in base_clip_family
            # the runtime blends no other stance down to her bases: a resting air or boss clip goes back only along an exit
            if rests and posture(c) == 'stand':
                d = return_blend(c) if r.get('auto_return_exit_normalized') is not None else None
                d = crossfade if d is None else d
                for b in idle_bases:
                    to_base(c, b, d, False, '动作结束回站姿：空闲回原站姿或中心站姿，忙或会话中回 relax' if b == relax_clip
                            else '动作结束回站姿：空闲（或说话）时回中心站姿', 'end')
            elif rests and not e.get('exit'):
                note(f'{c}: a chain rests in {posture(c)} with no exit back to standing')

    for a, b in permutations(idle_bases, 2):
        to_base(a, b, crossfade, False, '在两个空闲站姿之间切换', 'base')

    def seat_blends(clip, loop):
        """(blend in, its rule, blend out, its rule) of a seat's variant `clip` off and back to the seat's `loop`."""
        g_in, g_out = row_of(clip).get('start_cm'), row_of(clip).get('end_cm')
        stretch_in, stretch_out = g_in is not None and g_in > seamless, g_out is not None and g_out > seamless
        return (blend_seconds(g_in) if stretch_in else eff_blend(clip, seat_blend), f'座位：按 {g_in} cm 拉长' if stretch_in else seat_rule(clip),
                max(off_loop_blend, blend_seconds(g_out)) if stretch_out else eff_blend(loop, seat_blend),
                f'座位：回循环至少 {off_loop_blend} s，按 {g_out} cm' if stretch_out else seat_rule(loop))

    seat_handled = set()
    for c, us in uses.items():
        for u in us:
            if not u['active']:
                continue
            t = u['type']
            if t in ('event', 'tier') and (u.get('posture') or u.get('stance') or 'stand') != 'stand':
                for l in u.get('loops', []):
                    if not l['drawn']:
                        continue
                    gap = redraw_gap(l['loop'], c)
                    # agentd chooser.py _detour_blend stretches over any gap.
                    bi, ri = bo, ro = stretched(gap, eff_blend(c, crossfade), default_rule(c), -1)
                    if l.get('seat') is not None:
                        bo, ro = stretched(gap, off_loop_blend, f'座位：回循环至少 {off_loop_blend} s', -1)
                    edge(l['loop'], c, 'detour', bi, ri, f'{u["key"]}：坐着时插入')
                    edge(c, l['loop'], 'detour', bo, ro, f'{u["key"]}：回到座位循环')
                continue
            if t in ('event', 'tier', 'activity', 'speech', 'intent', 'point', 'click_reaction', 'fidget'):
                why = f'{t}:{u["key"]}'
                entry(c, why)
                walk(c, why)
            elif t == 'seat' and u['key'] not in seat_handled:
                seat_handled.add(u['key'])
                use = next(x for x in affordance if x['id'] == u['key'])
                loop = use['loop']
                if use.get('enter'):
                    entry(use['enter'], f'座位 {use["id"]}：坐下')
                    edge(use['enter'], loop, 'seat', eff_blend(loop, seat_blend), seat_rule(loop), f'座位 {use["id"]}：坐稳')
                else:
                    for b in idle_bases:
                        edge(b, loop, 'seat', eff_blend(loop, seat_blend), f'先淡出 {window_fade:g} s，看不见时切换', f'座位 {use["id"]}：坐到窗口顶')
                if use.get('exit'):
                    edge(loop, use['exit'], 'seat', eff_blend(use['exit'], seat_blend), seat_rule(use['exit']), f'座位 {use["id"]}：起身')
                    walk(use['exit'], f'座位 {use["id"]}：起身后')
                elif not use.get('enter'):
                    for b in idle_bases:
                        edge(loop, b, 'seat', eff_blend(b, seat_blend), '先淡出，看不见时切换', f'座位 {use["id"]}：离开窗口顶')
                for v in use.get('variants') or []:
                    if use.get('surface') != 'seat':
                        continue
                    vc = v['clip']
                    bi, ri, bo, ro = seat_blends(vc, loop)
                    edge(loop, vc, 'seat_variant', bi, ri, f'座位 {use["id"]} 变体 {v["id"]}')
                    edge(vc, loop, 'seat_variant', bo, ro, f'座位 {use["id"]} 变体 {v["id"]} 结束')

    # ---- chains for the timelines ----
    def hold_info(c):
        """(range seconds or None, note) of a loop segment."""
        e = entry_of(c)
        if held(c) and e.get('idle_variants'):
            return e.get('idle_interval_s'), f'持续，每 {e["idle_interval_s"][0]:g}–{e["idle_interval_s"][1]:g} s 插一个变体'
        if not held(c) and not loops(c):
            return None, None
        if not held(c) and e.get('hold_seconds') is not None:
            return [float(e['hold_seconds'])] * 2, f'循环 {float(e["hold_seconds"]):g} s'
        for u in affordance:
            if held(c) and u['loop'] == c:
                return None, '坐着直到起身'
            for v in u.get('variants') or []:
                if v['clip'] == c and v.get('hold_s'):
                    return v['hold_s'], f'座位变体，持续 {v["hold_s"][0]:g}–{v["hold_s"][1]:g} s'
        if held(c):
            return None, '持续到请求结束（会话状态或活动结束）'
        if any(u['type'] in ('event', 'tier') and (u.get('posture') or u.get('stance', 'stand')) != 'stand' for u in uses.get(c, [])):
            return detour_hold, f'坐着插入，按整圈持续 {detour_hold[0]:g}–{detour_hold[1]:g} s'
        return None, '站姿循环，一直播' if c in base_clip_family or c in idle_bases else '没有时长，不会自己结束'

    def chain_doc(start):
        segs, prev = [], None
        for c in chain_with_exits(start):
            hr, hold_note = hold_info(c)
            seg = dict(clip=c, length_s=r3(length(c)), loop=loops(c), held=held(c) or None, hold_range_s=[r3(x) for x in hr] if hr else None,
                       note=hold_note)
            if prev is not None:
                e = edges.get((prev, c))
                sourced = return_blend(prev) if returns.get(prev) == c else None
                seg['blend_in_s'] = e['blend_s'] if e else r3(eff_blend(c, crossfade) if sourced is None else sourced)
            segs.append(seg)
            prev = c
        return segs

    chains = {}
    clip_chains = defaultdict(list)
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
        for seg in segs:
            if s not in clip_chains[seg['clip']]:
                clip_chains[seg['clip']].append(s)

    # ---- clips ----
    supp_derived = {r['name']: r.get('derived_motion') for r in supplemental}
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
        m = meta.get(c) or {}
        fps = m.get('frame_rate')
        L = length(c)
        e = entry_of(c)
        r = rule_of(c)
        src = None
        if m.get('source_clip_name'):
            s0, s1 = m['source_time_range']
            src = dict(clip=m['source_clip_name'], start_s=r3(s0), end_s=r3(s1), source_length_s=r3(m.get('source_length')))
        d = supp_derived.get(c)
        derived = dict(kind=d.get('kind'), source_character=d.get('source_character'), source_clip=d.get('source_clip')) if d else None
        ar, nrm = None, r.get('auto_return_exit_normalized')
        if nrm is not None or r.get('auto_return_clip'):
            ar = dict(clip=r.get('auto_return_clip'), exit_normalized=r3(nrm), exit_at_s=r3(nrm * L) if nrm is not None else None,
                      blend_s=r3(return_blend(c)))
        nxt = next_clip(c)
        g, blocked = group_of(c)
        hr, hold_note = hold_info(c)
        st = stance_of(c)
        row = dict(
            name=c, group=g or 'unwired',
            length_s=r3(L), frames=int(round(L * fps)) if fps else None, fps=fps, loop=loops(c), held=held(c) or None,
            hold_s=r3(e.get('hold_seconds')), hold_range_s=[r3(x) for x in hr] if hr else None, hold_note=hold_note,
            interruptible=e.get('interruptible'), exit_condition=e.get('exit_condition'), end_at_length=e.get('end_at_length'),
            stroke_s=e.get('stroke_s'), intents=e.get('intents'), in_motion_map=c in entries or None,
            source=src, derived=derived, origin=origin(c),
            next=e.get('next'), exit=e.get('exit'), auto_return=ar, idle_variants=e.get('idle_variants'),
            blend_in_s=r3(blend_in[c]['blend_in_s']) if c in blend_in else None, blend_in_source=(blend_in.get(c) or {}).get('source'),
            blend_to_next_s=(edges.get((c, nxt)) or {}).get('blend_s') if nxt else None,
            family={k: fam_rows[c][k] for k in ('start', 'start_cm', 'end', 'end_cm', 'measured_here')} if c in fam_rows else None,
            stance=dict(start=st.get('stance_start'), end=st.get('stance_end')) if st else None,
            excluded_family=excluded.get(c), blocked=blocked or None,
            uses=uses.get(c, []), chains=clip_chains.get(c, []),
        )
        out_clips.append({k: v for k, v in row.items() if v is not None})
    out_edges = [{'id': f'edge:{frm}>{to}', 'from': frm, 'to': to, 'kind': e['kinds'][0], **e} for (frm, to), e in edges.items()]

    known_entry = {'next', 'exit', 'hold_seconds', 'interruptible', 'end_at_length', 'exit_condition', 'prepare_clips', 'hold_policy',
                   'intents', 'stroke_s', 'idle_variants', 'idle_interval_s', 'complete_on_enter'}
    known_top = {'schema', 'status', 'crossfade_seconds', 'clips', 'idle_fidget', 'activities', 'speech_gestures', 'click_reactions',
                 'point_clip', 'events', 'idle_tiers', 'motion_library', 'seat_redraw_cm', 'seat_variant_hold_s'}
    known_use = {'id', 'surface', 'height_range', 'align', 'enter', 'loop', 'exit', 'props', 'variants', 'lock_pelvis_height',
                 'enter_style', 'headroom', 'min_segment'}
    for c, e in entries.items():
        for k in e:
            if k not in known_entry:
                note(f'intent-motion-map clip field {k} ({c})')
    for k in im:
        if k not in known_top:
            note(f'intent-motion-map top-level {k}')
    for u in affordance:
        for k in u:
            if k not in known_use:
                note(f'affordance-uses field {k} ({u["id"]})')

    result = dict(
        schema=SCHEMA, character=character, crossfade_s=crossfade, runtime=K,
        bases=fam_bases, hub=hub, hub_clip=hub_clip, relax_clip=relax_clip, bridges=bridges, references=references,
        family_gaps_cm=family_gaps, bindings=bindings,
        groups=[dict(id=g, title=t, parent=p) for g, t, p in GROUPS],
        clips=out_clips, edges=out_edges, chains=chains,
        # Aligned key-bone points in cm to 2 decimals: at 1, rounding alone moves a re-measured gap by up to 0.17 cm.
        poses={n: dict(start=[[round(float(x) * 100, 2) for x in p] for p in a[1]], end=[[round(float(x) * 100, 2) for x in p] for p in b[1]])
               for n, (a, b) in pose_ends.items()},
        unmapped=unmapped,
        counts=dict(clips=len(out_clips), edges=len(out_edges), chains=len(chains),
                    edges_over_8cm=sum(1 for e in out_edges if e['gap'] is not None and e['gap'] > 8),
                    edges_unmeasured=sum(1 for e in out_edges if e['gap'] is None),
                    clips_in_no_pool=sum(1 for c in out_clips if not any(u['active'] and u['type'] in POOL_TYPES for u in c['uses']))),
    )
    size = len(text(result).encode())
    if size > MAX_BYTES:
        raise ValueError(f'motion_graph_too_large:{size}')
    return result


def text(document):
    """The document as a pack data file is written."""
    return json.dumps(document, ensure_ascii=False, indent=2) + '\n'


def write_graph(stage, document):
    """Write `document` as stage's animation/motion-graph.json, the same bytes on every platform."""
    (Path(stage)/'animation'/FILE).write_text(text(document), encoding='utf-8', newline='\n')


def archive_frames(archive_path, names, humanoid):
    """({clip: (rotations, positions, scales) of its first and last frame}, {clip: clip document}, [clips not readable])."""
    # interaction_motion is not in the shipped content (source_fingerprint.CONTENT_SOURCES), which always has a previous graph.
    from .interaction_motion import MotionArchive
    ends, meta, failed = {}, {}, []
    archive = MotionArchive(archive_path, humanoid)
    for name in names:
        try:
            meta[name], _, pose = archive.sample(name, [0, -1])
            ends[name] = tuple(pose[k] for k in ['rotations', 'positions', 'scales'])
        except (OSError, ValueError, KeyError, IndexError):
            failed.append(name)
    return ends, meta, failed
