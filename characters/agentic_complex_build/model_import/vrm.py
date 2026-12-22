"""Read a VRM 1.0 or 0.x file into a Model."""
import numpy as np

from . import glb, source as sources
from .gltf_scene import Scene, materials, row
from .model import GAZE, Bone, Constraint, Expression, Info, Look, Model, check

# VRM 0.x thumb bones by their VRM 1.0 slot; every other slot has one name in both.
THUMBS = {'ThumbProximal': 'ThumbMetacarpal', 'ThumbIntermediate': 'ThumbProximal'}
# VRM 0.x expression presets by their VRM 1.0 name.
PRESETS = dict(a='aa', i='ih', u='ou', e='ee', o='oh', blink='blink', blink_l='blinkLeft', blink_r='blinkRight', joy='happy', angry='angry', sorrow='sad', fun='relaxed',
               neutral='neutral', **{n.lower(): n for n in GAZE})
# What of a file's licence is kept, by both versions' names.
LICENSE = ('licenseName', 'licenseUrl', 'otherLicenseUrl', 'otherPermissionUrl', 'thirdPartyLicenses', 'copyrightInformation', 'avatarPermission', 'allowedUserName', 'commercialUsage', 'commercialUssageName',
           'modification', 'creditNotation')


def text(value):return value.strip() or None if isinstance(value, str) else None


def license(meta):return {k: said for k in LICENSE if (said := text(meta.get(k)))}


def modern(source, vrm):
    """The Model of a VRM 1.0 document whose VRMC_vrm extension is vrm."""
    s = Scene(source, np.eye(3)); doc, meta = s.doc, vrm.get('meta', {}); found = vrm.get('expressions', {}); expressions = {}
    for name, e in {**found.get('custom', {}), **found.get('preset', {})}.items():
        expressions[name] = Expression([b for m in e.get('morphTargetBinds') or [] for b in s.binds(m['node'], m['index'], m.get('weight', 1))],
                                       e.get('overrideBlink', 'none') != 'none', e.get('overrideMouth', 'none') != 'none')
    look = vrm.get('lookAt'); limits = {k: tuple(float((look or {}).get('rangeMap'+n, {}).get(v, 0)) for v in ('inputMaxValue', 'outputScale'))
                                        for k, n in dict(inner='HorizontalInner', outer='HorizontalOuter', down='VerticalDown', up='VerticalUp').items()}
    physics = doc['extensions'].get('VRMC_springBone', {}); colliders, at = [], {}
    for k, c in enumerate(physics.get('colliders', [])):
        shape = c['shape'].get('sphere') or c['shape'].get('capsule')
        if shape:at[k] = len(colliders); start = shape.get('offset', (0, 0, 0)); colliders.append(s.collider(c['node'], start, shape.get('tail', start), shape.get('radius', 0)))
    groups = [[at[k] for k in g['colliders'] if k in at] for g in physics.get('colliderGroups', [])]; springs = []
    for k, spring in enumerate(physics.get('springs', [])):
        if len(joints := spring['joints']) < 2:continue
        springs.append(s.spring(spring.get('name', f'spring{k}'), [s.bone(j['node']) for j in joints],
                                [(j.get('stiffness', 1), j.get('gravityDir', (0, -1, 0)), j.get('gravityPower', 0), j.get('dragForce', .5), j.get('hitRadius', 0)) for j in joints],
                                sorted({c for g in spring.get('colliderGroups', []) for c in row(groups, g)})))
    constraints, left_out = [], []
    for i, node in enumerate(doc['nodes']):
        c = node.get('extensions', {}).get('VRMC_node_constraint', {}).get('constraint', {}); kind = c.get('roll') or c.get('rotation')
        if kind:axis = s.world[i][:3, 'XYZ'.index(kind.get('rollAxis', 'X'))]; constraints.append(Constraint(int(s.order[i]), s.bone(kind['source']), float(kind.get('weight', 1)), axis/np.linalg.norm(axis) if 'roll' in c else None))
        elif c:left_out.append('aim_constraint:'+node.get('name', str(i)))
    left_out += ['texture_expression:'+name for name, e in {**found.get('custom', {}), **found.get('preset', {})}.items() if e.get('textureTransformBinds') or e.get('materialColorBinds')]
    change = meta.get('modification', 'prohibited' if meta else None)
    info = Info(text(meta.get('name')), ', '.join(meta.get('authors') or []) or None, text(meta.get('version')), None, license(meta), None if change is None else change != 'prohibited',
                s.image(source, meta['thumbnailImage']) if 'thumbnailImage' in meta else None)
    return Model(info, s.bones, {slot: s.bone(b['node']) for slot, b in vrm['humanoid']['humanBones'].items()}, materials(source), s.meshes, expressions,
                 Look(look.get('type') != 'expression', **limits) if look else None, springs, colliders, constraints, list(dict.fromkeys(left_out+s.left_out)))


def legacy(source, vrm):
    """The Model of a VRM 0.x document whose VRM extension is vrm."""
    s = Scene(source, np.diag([-1., 1, -1])); doc, meta, slots = s.doc, vrm.get('meta', {}), {}
    for b in vrm['humanoid']['humanBones']:
        side, name = next(((x, b['bone'][len(x):]) for x in ('left', 'right') if b['bone'].startswith(x)), ('', b['bone'])); slots[side+THUMBS.get(name, name)] = s.bone(b['node'])
    nodes, expressions = {}, {}
    for i, n in enumerate(doc['nodes']):
        if 'mesh' in n:nodes.setdefault(n['mesh'], []).append(i)
    for g in vrm.get('blendShapeMaster', {}).get('blendShapeGroups', []):
        name = PRESETS.get(g.get('presetName', '').lower()) or g.get('name', ''); name = name.lower() if name.lower() == 'surprised' else name
        expressions[name] = Expression([b for m in g.get('binds') or [] for node in nodes.get(m['mesh'], ()) for b in s.binds(node, m['index'], m.get('weight', 100)/100)])
    first = vrm.get('firstPerson', {}); limits = {k: tuple(float(first.get('lookAt'+n, {}).get(v, 0)) for v in ('xRange', 'yRange'))
                                                  for k, n in dict(inner='HorizontalInner', outer='HorizontalOuter', down='VerticalDown', up='VerticalUp').items()}
    physics = vrm.get('secondaryAnimation', {}); colliders, groups, springs = [], [], []
    for g in physics.get('colliderGroups', []):
        groups.append(range(len(colliders), len(colliders)+len(g['colliders'])))
        for c in g['colliders']:
            # Its z runs the other way than the file's other coordinates.
            at = [c['offset'].get(k, 0)*w for k, w in zip('xyz', (1, 1, -1))]; colliders.append(s.collider(g['node'], at, at, c['radius']))
    children, rooted = [[] for _ in s.bones], set()
    for i, bone in enumerate(s.bones):
        if bone.parent >= 0:children[bone.parent].append(i)
    for k, g in enumerate(physics.get('boneGroups', [])):
        way = g.get('gravityDir', {}); values = g.get('stiffiness', 1), [way.get(a, d) for a, d in zip('xyz', (0, -1, 0))], g.get('gravityPower', 0), g.get('dragForce', .4), g.get('hitRadius', .02)
        mine = sorted({c for i in g.get('colliderGroups') or [] for c in row(groups, i)}); roots = dict.fromkeys(s.bone(n) for n in g.get('bones', []) if n >= 0); starts = [[b] for b in roots if b not in rooted]; rooted.update(roots)
        while starts:
            chain = starts.pop()
            while children[chain[-1]]:
                first_child, *others = children[chain[-1]]; starts += [[chain[-1], c] for c in others]; chain.append(first_child)
            # The last bone swings too: VRM 0.x takes its tip to be 7 cm on.
            end = s.bones[chain[-1]]; before = s.bones[end.parent].head if end.parent >= 0 else end.head-(0, 1, 0); step = end.head-before; step = step/max(np.linalg.norm(step), 1e-9)
            s.bones.append(Bone(end.name+'_tip', chain[-1], end.head+.07*step)); chain.append(len(s.bones)-1)
            springs.append(s.spring('%s%d' % (g.get('comment') or 'spring', k), chain, [values]*len(chain), mine))
    texture = meta.get('texture', -1); picture = doc['textures'][texture].get('source') if 0 <= texture < len(doc.get('textures', [])) else None
    # Its licences are names; all but the ones that forbid derivatives let others change it.
    named = meta.get('licenseName', ''); may = None if named in ('', 'Other') else not (named.endswith('ND') or named == 'Redistribution_Prohibited')
    info = Info(text(meta.get('title')), text(meta.get('author')), text(meta.get('version')), None, license(meta), may, s.image(source, picture) if picture is not None else None)
    return Model(info, s.bones, slots, materials(source), s.meshes, expressions, Look(first.get('lookAtTypeName') != 'BlendShape', **limits) if first else None, springs, colliders, left_out=list(dict.fromkeys(['texture_expression:'+g.get('name', '') for g in vrm.get('blendShapeMaster', {}).get('blendShapeGroups', []) if g.get('materialValues')]+s.left_out)))


def taken(source):
    """The checked Model of a glb.document() with VRM's fields."""
    extensions = source['json']['extensions']; glb.supported(source['json'])
    with glb.guarded('vrm'):return check(modern(source, extensions['VRMC_vrm']) if 'VRMC_vrm' in extensions else legacy(source, extensions['VRM']))


def read(path):
    """The checked Model of a VRM file."""
    files = sources.open(path); return taken(glb.document(files, files.models[0]))
