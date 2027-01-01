"""Read a VRM 1.0 or 0.x file into a Model."""
import re

import numpy as np

from . import glb
from .bone_names import ABOVE
from .glb import text
from .gltf_scene import Scene, materials, spared, there
from .model import GAZE, Bone, Constraint, Expression, Info, Look, Model, check

# VRM 0.x thumb bones by their VRM 1.0 slot; every other slot has one name in both.
THUMBS = {'ThumbProximal': 'ThumbMetacarpal', 'ThumbIntermediate': 'ThumbProximal'}
PRESETS = dict(a='aa', i='ih', u='ou', e='ee', o='oh', blink='blink', blink_l='blinkLeft', blink_r='blinkRight', joy='happy', angry='angry', sorrow='sad', fun='relaxed',
               neutral='neutral', **{n.lower(): n for n in GAZE})
SLOTS = {*ABOVE, 'jaw'}
# How VRM names the four ways the eyes turn.
WAYS = dict(inner='HorizontalInner', outer='HorizontalOuter', down='VerticalDown', up='VerticalUp')
LICENSE = ('licenseName', 'licenseUrl', 'otherLicenseUrl', 'otherPermissionUrl', 'thirdPartyLicenses', 'copyrightInformation', 'avatarPermission', 'allowedUserName', 'commercialUsage', 'commercialUssageName',
           'modification', 'creditNotation')


def license(meta):return {k: said for k in LICENSE if (said := text(meta.get(k)))}


def members(groups, numbers):
    """The colliders of the groups with these numbers, of those there are."""
    return sorted({c for i in numbers if there(i, groups) for c in groups[i]})


def modern(source, vrm):
    s = Scene(source, np.eye(3)); doc, meta = s.doc, vrm.get('meta', {}); found = vrm.get('expressions', {}); expressions, slots, left_out = {}, {}, []
    for slot, b in vrm['humanoid']['humanBones'].items():
        if slot in SLOTS:
            with spared(left_out, slot):slots[slot] = s.bone(b['node'])
    for name, e in {**found.get('custom', {}), **found.get('preset', {})}.items():
        with spared(left_out, name):
            expressions[name] = Expression([], e.get('overrideBlink', 'none') != 'none')
            if e.get('textureTransformBinds') or e.get('materialColorBinds'):left_out.append('texture_expression:'+name)
            for m in e.get('morphTargetBinds', []):
                with spared(left_out, name):expressions[name].binds += s.binds(m['node'], m['index'], float(np.clip(m.get('weight', 1), 0, 1)))
    look = None
    with spared(left_out, 'gaze'):
        if at := vrm.get('lookAt'):look = Look(at.get('type') != 'expression', **{k: tuple(float(at.get('rangeMap'+n, {}).get(v, 0)) for v in ('inputMaxValue', 'outputScale')) for k, n in WAYS.items()})
    physics = doc['extensions'].get('VRMC_springBone', {}); colliders, at = [], {}
    for k, c in enumerate(physics.get('colliders', [])):
        with spared(left_out, 'collider'):
            if shape := c['shape'].get('sphere') or c['shape'].get('capsule'):start = shape.get('offset', (0, 0, 0)); colliders.append(s.collider(c['node'], start, shape.get('tail', start), shape.get('radius', 0))); at[k] = len(colliders)-1
    groups = [[at[k] for k in g.get('colliders', []) if k in at] for g in physics.get('colliderGroups', [])]; springs = []
    for k, spring in enumerate(physics.get('springs', [])):
        if len(joints := spring.get('joints', [])) < 2:continue
        with spared(left_out, name := str(spring.get('name', f'spring{k}'))):
            springs.append(s.spring(name, [s.bone(j['node']) for j in joints],
                                    [(j.get('stiffness', 1), j.get('gravityDir', (0, -1, 0)), j.get('gravityPower', 0), j.get('dragForce', .5), j.get('hitRadius', 0)) for j in joints],
                                    members(groups, spring.get('colliderGroups', []))))
    constraints = []
    for i, node in enumerate(doc['nodes']):
        c = node.get('extensions', {}).get('VRMC_node_constraint', {}).get('constraint', {}); kind = c.get('roll') or c.get('rotation')
        if kind:
            with spared(left_out, node.get('name', str(i))):axis = s.world[i][:3, 'XYZ'.index(kind.get('rollAxis', 'X'))]; constraints.append(Constraint(int(s.order[i]), s.bone(kind['source']), float(kind.get('weight', 1)), axis/np.linalg.norm(axis) if 'roll' in c else None))
        elif c:left_out.append('aim_constraint:'+node.get('name', str(i)))
    change = {'prohibited': False, 'allowModification': True, 'allowModificationRedistribution': True}.get(text(meta.get('modification', 'prohibited'))) if meta else None
    info = Info(text(meta.get('name')), ', '.join(filter(None, map(text, meta.get('authors', ())))) or None, text(meta.get('version')), None, license(meta), change,
                s.image(source, meta['thumbnailImage']) if 'thumbnailImage' in meta else None)
    return Model(info, s.bones, slots, materials(source), s.meshes, expressions,
                 look, springs, colliders, constraints, left_out=list(dict.fromkeys(left_out+s.left_out)))


def legacy(source, vrm):
    s = Scene(source, np.diag([-1., 1, -1])); doc, meta, slots, left_out = s.doc, vrm.get('meta', {}), {}, []
    for b in vrm['humanoid']['humanBones']:
        side, name = next(((x, b['bone'][len(x):]) for x in ('left', 'right') if b['bone'].startswith(x)), ('', b['bone']))
        if (slot := side+THUMBS.get(name, name)) in SLOTS:
            with spared(left_out, b['bone']):slots[slot] = s.bone(b['node'])
    nodes, expressions = {}, {}
    for i, n in enumerate(doc['nodes']):
        if 'mesh' in n:nodes.setdefault(n['mesh'], []).append(i)
    for g in vrm.get('blendShapeMaster', {}).get('blendShapeGroups', []):
        name = PRESETS.get(g.get('presetName', '').lower()) or g.get('name', ''); name = name.lower() if name.lower() == 'surprised' else name
        expressions[name] = Expression([])
        for m in g.get('binds', []):
            with spared(left_out, name):expressions[name].binds += [b for node in nodes.get(m['mesh'], ()) for b in s.binds(node, m['index'], float(np.clip(m.get('weight', 100)/100, 0, 1)))]
    look = None
    with spared(left_out, 'gaze'):
        if first := vrm.get('firstPerson'):look = Look(first.get('lookAtTypeName') != 'BlendShape', **{k: tuple(float(first.get('lookAt'+n, {}).get(v, 0)) for v in ('xRange', 'yRange')) for k, n in WAYS.items()})
    physics = vrm.get('secondaryAnimation', {}); colliders, groups, springs = [], [], []
    for g in physics.get('colliderGroups', []):
        start = len(colliders)
        for c in g.get('colliders', []):
            # Its z runs the other way than the file's other coordinates.
            with spared(left_out, 'collider'):at = [c['offset'].get(k, 0)*w for k, w in zip('xyz', (1, 1, -1))]; colliders.append(s.collider(g['node'], at, at, c['radius']))
        groups.append(range(start, len(colliders)))
    children, rooted = [[] for _ in s.bones], set()
    for i, bone in enumerate(s.bones):
        if bone.parent >= 0:children[bone.parent].append(i)
    for k, g in enumerate(physics.get('boneGroups', [])):
        way = g.get('gravityDir', {}); values = g.get('stiffiness', 1), [way.get(a, d) for a, d in zip('xyz', (0, -1, 0))], g.get('gravityPower', 0), g.get('dragForce', .4), g.get('hitRadius', .02)
        mine = members(groups, g.get('colliderGroups', [])); name = str(g.get('comment') or 'spring%d' % k); roots = {}
        for n in g.get('bones', []):
            # -1 names none.
            if n != -1:
                with spared(left_out, name):roots[s.bone(n)] = None
        starts = [[b] for b in roots if b not in rooted]; rooted.update(roots)
        while starts:
            chain = starts.pop()
            while children[chain[-1]]:
                first_child, *others = children[chain[-1]]; starts += [[chain[-1], c] for c in others]; chain.append(first_child)
            # The last bone swings too: VRM 0.x takes its tip to be 7 cm on.
            end = s.bones[chain[-1]]; before = s.bones[end.parent].head if end.parent >= 0 else end.head-(0, 1, 0); step = end.head-before; step = step/max(np.linalg.norm(step), 1e-9)
            s.bones.append(Bone(end.name+'_tip', chain[-1], end.head+.07*step)); chain.append(len(s.bones)-1)
            with spared(left_out, name):springs.append(s.spring('%s%d' % (g.get('comment') or 'spring', k), chain, [values]*len(chain), mine))
    texture = meta.get('texture', -1); picture = doc['textures'][texture].get('source') if 0 <= texture < len(doc.get('textures', [])) else None
    # Its licences are names; all but the ones that forbid derivatives let others change it.
    named = meta.get('licenseName', ''); may = None if not re.match('CC|Redistribution_Prohibited', str(named)) else not ('ND' in re.split('[-_ ]', named) or named == 'Redistribution_Prohibited')
    info = Info(text(meta.get('title')), text(meta.get('author')), text(meta.get('version')), None, license(meta), may, s.image(source, picture) if picture is not None else None)
    return Model(info, s.bones, slots, materials(source), s.meshes, expressions, look, springs, colliders, left_out=list(dict.fromkeys(left_out+['texture_expression:'+g.get('name', '') for g in vrm.get('blendShapeMaster', {}).get('blendShapeGroups', []) if g.get('materialValues')]+s.left_out)))


def taken(source):
    """The checked Model of a glb.document() with VRM's fields."""
    extensions = source['json']['extensions']
    with glb.guarded('vrm'):glb.supported(source['json']); return check(modern(source, extensions['VRMC_vrm']) if 'VRMC_vrm' in extensions else legacy(source, extensions['VRM']))
