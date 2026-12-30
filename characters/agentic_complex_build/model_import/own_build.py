"""Write a model as a character package that takes nothing from another character: her own body and face in the plain look, free motions and a made voice."""
import json
from pathlib import Path
import tempfile

import numpy as np

from .. import keys_v2, motion_graph, pose_family
from ..mmd.rig_math import HUMANOID_SCHEMA
from ..motion_import.take import FPS
from . import chains, cloth, face, kit, own_face, own_motion, parts, plain_look, rigid, switches
from .own_rig import OwnRig
from .skeleton import SIDES
from character_library import read_json, write_json
from character_library import container
import package_format
import vulkan_frame

BUNDLE, PACK, ACTOR, RIG, PALETTE = 'bundle.json', 'presentation.json', 'actor/manifest.json', 'actor/rig.json', 'animation/palette-contract.json'
VOICE = Path(__file__).with_name('own_voice')
# The loops she stands in, by turns; she starts and ends every other motion as they do.
STAND, RELAX = 'idle_1', 'idle_2'
TALKS = tuple('talk_%d' % k for k in range(1, 9))
# The player's names of a walk's parts and of the turns on the spot -> their motions. The left stop begins on her right foot, half a cycle from the other.
WALK = dict(walk_loop='walk', walk_start_l_0_r='walk_start', walk_stop_r='walk_stop', walk_stop_l='walk_stop_mirrored')
TURNS = {'idle_turn_%s_%d' % (side[0], angle): 'turn_%s_%d' % (side, angle) for side in ('left', 'right') for angle in (90, 180)}
# The frame of the walk at which the other foot has come as far as the first at its start.
HALF = 18
# Seconds of the blends, for those that join two motions at one pose a frame.
FADE, JOIN, STOP, SETTLE, GESTURE = .25, 1/FPS, .15, .3, .35
# Seconds in which she sets off from where she stands: a foot that stands slides with the way lost in this blend.
SET_OFF = .1
# The longest least way she walks for, in metres, the player's own bound; it is less where a start and a stop take less.
LEAST_MOVE = 1.
# The gaze: seconds to turn to a thing, then how far off it may be and how far her head turns, across and up and down, in degrees.
GAZE = dict(_weightSmoothTime=.35, _targetSwitchSmoothTime=.3, _maxTargetAngleHori=85, _maxTargetAngleVert=50, _maxTurnAngleHori=50, _maxTurnAngleVert=25)
# Seconds between the gestures of a long speech, and before and between what she does as she stands idle.
TALK_EVERY, IDLE_AFTER, IDLE_EVERY = (2, 6), (10, 20), (25, 50)
GREETS = 'user.greet', 'character.enter', 'click.single'


class Work:
    """A package under construction in the folder root."""

    def __init__(self, root, character):
        self.root = root; self.palette = dict(character=character)
        self.pack = dict(schema='endfield-character-pack/v1', id=character, appearances=[dict(id='default')], animation=dict(palette_contract=dict(file=PALETTE), data=[]), interaction=dict(data=[]))

    def place(self, name):path = self.root/name; path.parent.mkdir(parents=True, exist_ok=True); return path

    def write(self, name, value):write_json(self.place(name), value)

    def add(self, name, value):
        """Write a document the pack lists."""
        self.write(name, value); self.pack[name.split('/')[0]]['data'].append(dict(file=name))

    def put(self, raw, name):self.place(name).write_bytes(raw); return dict(file=name)


def keyed(clip, rig):
    """The clip as key file: its hips' place and every bone's turn, a key a frame."""
    curves = [(rig.slots['hips'], 0, clip.hips), *((node, 1, q) for node, q in clip.turns.items())]; count = len(clip.hips); width = sum(v.shape[1] for *_, v in curves)
    rows = np.zeros(width, keys_v2.ENTRY_DTYPE); rows['node'], rows['attribute'], rows['component'] = zip(*((node, kind, c) for node, kind, v in curves for c in range(v.shape[1])))
    rows['kind'], rows['count'], rows['offset'] = keys_v2.UNIFORM, count, np.arange(width)*count*4
    return keys_v2.pack(count, FPS, (count-1)/FPS, rows.tobytes(), np.concatenate([v for *_, v in curves], 1).T.astype('<f4').tobytes()), width


def carried(clip):
    """(the clip on the spot, how far ahead it has gone by each frame, never back)."""
    ahead = clip.hips[:, 2]-clip.hips[0, 2]; way = np.minimum(np.maximum.accumulate(ahead), ahead[-1]); return own_motion.Clip(clip.turns, clip.hips-way[:, None]*(0, 0, 1)), way


def motions(work, rig):
    """Write her motions, with all that is measured on them."""
    held = own_motion.stored(); held['walk_stop'] = own_motion.returned(held['walk_stop'], (1, 0, 0)); held['walk_stop_mirrored'] = own_motion.mirrored(held['walk_stop'])
    held.update((name, own_motion.returned(held[name])) for name in TURNS.values()); rows, ends, documents, metadata, walks = [], {}, {}, {}, {}; pose = np.array([n['position']+n['rotation']+n['scale'] for n in rig.rest], float)
    for name, motion in held.items():
        clip = own_motion.fitted(motion, rig); stance = 'move' if name in (*WALK.values(), *TURNS.values()) else 'stand'; metadata[name] = row = dict(stance_start=stance, stance_end=stance, fits_bust=name not in WALK.values())
        if stance == 'move':row['contacts'] = own_motion.contacts(motion)
        if name in TURNS.values():clip, yaw = own_motion.headed(clip, rig); row['root_motion'] = dict(rate_hz=FPS, yaw=yaw.tolist(), x=[0, 0], z=[0, 0])
        if name in WALK.values():clip, way = carried(clip); walks[name] = dict(clip=name, length=(len(way)-1)/FPS, rate_hz=FPS, travel=way.tolist(), contacts=row['contacts'])
        raw, count = keyed(clip, rig); length = (len(clip.hips)-1)/FPS; loop = name in (STAND, RELAX, WALK['walk_loop']); file = 'actor/clips/'+name+'.json'
        documents[name] = dict(schema='metal-actor-clip-v1', name=name, length=length, frame_rate=FPS, loop=loop, keys=work.put(raw, 'actor/clips/'+name+'.keys'), curve_wrap=[0, 0]); work.write(file, documents[name])
        rows.append(dict(name=name, file=file, length=length, loop=loop, curve_count=count)); both = pose[None].repeat(2, 0)
        for node, q in clip.turns.items():both[:, node, 3:7] = q[[0, -1]]
        both[:, rig.slots['hips'], :3] = clip.hips[[0, -1]]; ends[name] = both[..., 3:7], both[..., :3], None
    work.write(ACTOR, dict(schema='metal-actor-source-export-v1', rig=dict(file=RIG), clips=rows)); work.palette['clips'] = [dict(name=r['name'], loop=r['loop']) for r in rows]
    work.add('interaction/motion-metadata.json', dict(schema='endfield-motion-metadata-v1', clips=metadata))
    loop, start, *stops = (walks[WALK[role]] for role in ('walk_loop', 'walk_start_l_0_r', 'walk_stop_r', 'walk_stop_l')); phases = 0, HALF/FPS
    work.add('interaction/locomotion.json', dict(schema='endfield-locomotion-v1', stride_scale=1, clips={**WALK, **TURNS}, start={'walk_start_l_0_r': {}}, stop={'walk_stop_l': {}, 'walk_stop_r': {}}))
    work.add('interaction/directional-locomotion.json', dict(schema='endfield-directional-locomotion/v1', minimum_move_m=min(LEAST_MOVE, start['travel'][-1]+stops[0]['travel'][-1]), profiles=[
        dict(loop, id='forward', direction=[0, 0, 1], steps=phases, default_blend=dict(seconds=SET_OFF), start=dict(start, exit_time=start['length'], loop_entry_time=0), stop=stops[0], stops=[dict(stop, foot=foot, phase=at) for stop, foot, at in zip(stops, 'RL', phases)])]))
    edge = lambda seconds: dict(duration=seconds, fixed_duration=True, offset=0)
    work.add('interaction/source-npc-motion.json', dict(preferred_profile='forward', transitions=dict(start_to_loop=edge(JOIN), loop_to_stop=edge(STOP), stop_to_idle=edge(SETTLE))))
    work.add('interaction/blend-times.json', dict(schema='endfield-blend-times-v1', clips={name: dict(blend_in_s=GESTURE) for name in (*TALKS, 'wave', 'idle_3')}))
    return ends, documents


def behavior(work, name):
    """Write what she does when."""
    lengths = {c['name']: c['length'] for c in read_json(work.root/ACTOR)['clips']}; once = lambda clip: dict(next=STAND, interruptible=True); loops = (STAND, RELAX, WALK['walk_loop'])
    contexts = {**{t: ['speech.gesture', 'intent.explain', 'intent.offer'] for t in TALKS}, 'wave': ['intent.greet']}
    work.add('animation/intent-motion-map.json', dict(schema='endfield-intent-motion-map-v1', crossfade_seconds=FADE, clips={c: dict(interruptible=True) if c in loops else once(c) for c in lengths},
             events={e: dict(pool=[dict(clip='wave')], interrupt='user' if e == 'click.single' else 'mid') for e in GREETS}, activities={}, speech_gestures=dict(interval_seconds=TALK_EVERY),
             idle_tiers=[dict(after_s=IDLE_AFTER, interval_s=IDLE_EVERY, no_repeat=1, stance='stand', pool=[dict(clip='idle_3')])], motion_library={c: dict(reviewed=True, contexts=v) for c, v in contexts.items()}))
    work.add('animation/motion-bindings.json', dict(schema='endfield-motion-bindings/v1', overview=STAND, relax=RELAX, from_overview=RELAX, idle_bases=[STAND, RELAX]))
    act = lambda clip, name, section, trigger, *groups: dict(id=clip, name=name, section=section, trigger=trigger, clips=[clip], tags=['站立'], gestures=groups, duration=lengths[clip])
    work.add('animation/actions.json', dict(schema='endfield-character-actions-v1', actions=[act('wave', '挥手', 'react', '打招呼时', 'wave'), act('idle_3', '站着歇一会儿', 'idle', '站了一段时间'),
             *(act(t, '说话手势 %d' % (k+1), 'talk', '说话时', 'explain_hands', 'talk_softly') for k, t in enumerate(TALKS))]))
    work.add('interaction/actions.json', dict(schema='endfield-character-actions-v1', actions=[])); work.add('animation/supplemental-clips.json', dict(clips=[]))
    work.add('animation/clip-catalog.json', dict(schema='endfield-clip-catalog-v1', clips=[dict(name=c, length=lengths[c], frame_rate=FPS) for c in ('wave', 'idle_3', *TALKS)]))
    work.pack['appearances'][0]['name'] = name


def profile(work, rig):
    """Write her humanoid map and what the player needs to stand her on her feet."""
    places = {s: rig.stood[i, :3, 3] for s, i in rig.slots.items()}; path = lambda slot: rig.rest[rig.slots[slot]]['path']; legs = {}
    for side in SIDES:
        foot = places[side+'Foot']; ends = [(side+('Foot', 'Toes')[k], p) for k, p in own_motion.soled(rig, side)[-2:]]; apart = lambda a, b: float(np.linalg.norm(places[side+a]-places[side+b]))
        skins = [[dict(source_transform_id=rig.rest[rig.slots[slot]]['source_id'], position=p.tolist(), weight=1)] for slot, p in ends]; heel, toe = (places[slot]-foot+p for slot, p in ends)
        legs[side[0].upper()] = dict(heel=heel.tolist(), toe_tip=toe.tolist(), knee_hint=[0, 0, 1], heel_skin=skins[0], toe_skin=skins[1], thigh_length=apart('UpperLeg', 'LowerLeg'), calf_length=apart('LowerLeg', 'Foot'))
    work.add('animation/humanoid.json', dict(schema=HUMANOID_SCHEMA, bones={s: path(s) for s in rig.slots}))
    work.add('interaction/rig-profile.json', dict(schema='endfield-rig-profile/v1', frame=dict(up=[0, 1, 0], left=[-1, 0, 0], forward=[0, 0, 1], ground=0), bones=[dict(slot='Neck', path=path('neck'), rest_position=places['neck'].tolist())], legs=legs))
    work.add('interaction/look-at-setting.json', dict(schema='endfield-look-at-setting/v1', fields=GAZE))


def voiced(work, character, voice):
    """The voice component of a (recording, its language, its words)."""
    file, language, text = voice; name = 'voice/%s/reference-1%s' % (language, file.suffix); work.place(name).write_bytes(file.read_bytes())
    return dict(character=character, language=language, model=dict(languages={language: dict(references=[dict(file=name, text=text)])}))


def made_voice():said = read_json(VOICE/'reference.json'); return VOICE/'reference.wav', said['language'], said['text']


def write(model, character, name, card, out, voice=None, version='1.0.0', tell=lambda stage: None):
    """Write the package of `model` to the file `out`; returns build.write's report. voice: (a recording's path, its language, its words), None for the made one."""
    tell('textures'); chains.grow(model); decisions = parts.decide(model)
    with tempfile.TemporaryDirectory(prefix='model-import-') as folder:
        work = Work(Path(folder), character); rig = OwnRig(model); chosen, _ = kit.parts(model, decisions); _, conditions = switches.read(model)
        # What only a switch of the file shows stays off, for the plain look has none.
        shown = [p for p in chosen if (when := conditions.get(p.material, {})) is not False and all(0 in v for v in when.values())]; model.left_out += ['material_morph:'+s.name for s in model.switches]
        looks = face.Face(model, rig, np.eye(3)); entry = dict(format=package_format.VERSION, **plain_look.write(work, model, rig, shown, own_face.carried(rig, looks))); own_face.write(work, model, rig, looks)
        tell('motions'); bones = dict(schema='metal-actor-rig-v1', nodes=rig.rest); work.write(RIG, bones); profile(work, rig); ends, documents = motions(work, rig); behavior(work, name)
        rigid.write(work, model, rig) if model.rigid else cloth.write(work, model, rig)
        work.add('animation/pose-families.json', pose_family.families(bones, ends, dict(stand=STAND), 'stand', {}, {}, read_json(work.root/'animation/humanoid.json'))); work.write(PALETTE, work.palette); work.write(PACK, work.pack)
        work.add('animation/motion-graph.json', motion_graph.pack_graph(character, work.root, frames=lambda *_: (ends, documents)))
        definition = dict(schema='endfield-character-definition', schema_version=1, id=character, version=version, display=dict(name={'zh-Hans': name}), aliases=[],
                          origin=dict(kind='model', author=model.info.author, version=model.info.version, license=model.info.license), capabilities=['motion.idle', 'motion.preview', 'persona.dialogue', 'render.default'],
                          components=dict(persona=dict(card=dict(file='persona/card.json'), lore=dict(file='persona/lore.json')), render=dict(native_bundle=dict(file=BUNDLE)), voice=voiced(work, character, voice or made_voice())))
        if (picture := model.info.thumbnail) is not None:
            shown_as = 'ui/head'+('.png' if picture.startswith(b'\x89PNG') else '.jpg'); work.place(shown_as).write_bytes(picture); definition['components']['ui'] = dict(head=dict(file=shown_as), portrait=dict(file=shown_as))
        tell('package'); entry.update(library=entry['library_ssaa1'], actor_archive=dict(file=ACTOR), presentation=dict(file=PACK), default_clip=STAND, vulkan_frame=dict(file=package_format.VULKAN[1]))
        for path, doc in ((PACK, work.pack), ('character.json', definition), ('persona/card.json', card), ('persona/lore.json', dict(budget_tokens=0, entries=[])), (BUNDLE, entry)):work.write(path, doc)
        work.place(package_format.VULKAN[1]).write_bytes(vulkan_frame.rebuild(work.root, entry, work.put, plain_look.spirv))
        container.write(out, {n: work.root/n for n in package_format.package_files(work.root)})
    return dict(scale=round(float(rig.scale), 4), left_out=model.left_out, license=model.info.license,
                parts=[dict(name=p.name, kind=p.kind, material=model.materials[p.material].name, triangles=int(sum(m.sum() for _, m, _ in p.pieces))) for p in shown],
                pieces=[dict(mesh=model.meshes[d.mesh].name, reason=d.reason) for d in decisions])
