"""The producer records of the Windows frame table (vulkan_frame.py) under the render-target convention unity-d3d11-rt-v1.

load_config gathers the camera, time, detail page (CharInfo) lighting, self-shadow, local-light bins and post look inputs from the
character's render config, lighting documents and frame graph; producer_records writes them. Every + - * / and sqrt rounds to float32 as
written, sums run left to right without FMA, and sin/cos/tan/atan are taken in double and rounded once, as the renderers do.
"""
import json
import math
import struct

from character import pack_rows
import package_format as fmt

E = fmt.ENUMS
NONE = fmt.NONE
_F32 = struct.Struct('<f')


def need(ok, message):
    if not ok:raise ValueError('vulkan_frame: '+message)


def f(x):return _F32.unpack(_F32.pack(x))[0]


def fbits(word):return _F32.unpack(struct.pack('<I', word))[0]


def sqrt(x):return f(math.sqrt(x))


def sin(x):return f(math.sin(x))


def cos(x):return f(math.cos(x))


def tan(x):return f(math.tan(x))


def atan(x):return f(math.atan(x))


def vadd(a, b):return [f(x+y) for x, y in zip(a, b)]


def vsub(a, b):return [f(x-y) for x, y in zip(a, b)]


def vscale(a, s):return [f(x*s) for x in a]


def dot(a, b):
    s = f(a[0]*b[0])
    for x, y in zip(a[1:], b[1:]):s = f(s+f(x*y))
    return s


def cross(a, b):return [f(f(a[1]*b[2])-f(a[2]*b[1])), f(f(a[2]*b[0])-f(a[0]*b[2])), f(f(a[0]*b[1])-f(a[1]*b[0]))]


def normalize(v):return vscale(v, f(1/sqrt(dot(v, v))))


def qact(q, v):
    """v + w t + q.xyz x t with t = 2 (q.xyz x v)."""
    u = q[:3]; t = vscale(cross(u, v), 2.0)
    return vadd(vadd(v, vscale(t, q[3])), cross(u, t))


def qaxis(angle, axis):
    half = f(angle*0.5); s = sin(half); return [f(axis[0]*s), f(axis[1]*s), f(axis[2]*s), cos(half)]


def document(root, ref):return json.loads((root/ref['file']).read_bytes())


RADIANS = f(0.01745329238474369)
DEGREES = fbits(0x42652ee1)
SOURCE_SCREEN = (3840, 2160)
# ActorSession.nominalShaderDeltaSeconds: the capture's frame 60 has shader time 61/30 (frame_inputs.time_seconds).
SHADER_RATE = 30


def vec(a):return [f(v) for v in a]


def show_endpoint(s):
    """As CharacterCameraConfiguration (CameraProducer.swift): the show camera's position and look-at point from its follow rig."""
    follow, look, pitch = vec(s['follow']), vec(s['look_at']), f(f(s['pitch'])*RADIANS)
    position = vadd(follow, vscale([0.0, sin(pitch), cos(pitch)], f(s['distance'])))
    toward = normalize(vsub(look, position))
    screen = f(f(0.53)-f(f(0.02)*f(s['y_axis_value'])))
    delta = f(atan(f(f(f(2*screen)-1)*tan(f(f(f(s['vertical_fov'])*RADIANS)*0.5))))*DEGREES)
    forward = qact(qaxis(f(-f(delta*RADIANS)), normalize(cross([0.0, 1.0, 0.0], toward))), toward)
    return dict(slot=s.get('slot'), position=position, look_at=vadd(position, forward), vertical_fov=f(s['vertical_fov']), reference_aspect=f(s['reference_aspect']),
                near=f(s['near']), far=f(s['far']), orbit_pivot=follow)


def load_config(root, record, pack, graph, bins_bytes):
    """Producer inputs from the render config, lighting documents and frame graph of the character of the package at root (ProductLighting.swift)."""
    lighting = document(root, record['lighting'])
    need(lighting.get('schema', 'metal-product-lighting/v1') == 'metal-product-lighting/v1', 'unsupported product lighting')
    camera = json.loads(pack_rows.resolve(root, pack_rows.single(pack, 'render', 'config')).read_bytes())['camera']
    endpoints = [dict(slot=e['slot'], position=vec(e['position']), look_at=vec(e['look_at']), vertical_fov=f(e['reference_vertical_fov']),
                      reference_aspect=f(e['reference_aspect']), near=f(e['near']), far=f(e['far']), orbit_pivot=vec(e['look_at'])) for e in (camera[k] for k in ('overview', 'document') if k in camera)]
    endpoints.append(show_endpoint(camera['show_cam']))
    for e in endpoints:
        e['light_bias'] = vec(camera['slot_bias'][e['slot']]) if 'slot_bias' in camera else [0.0, 0.0]
        need(0 < e['near'] < e['far'] and 0 < e['vertical_fov'] < 180, 'invalid authored camera lens %s' % e['slot'])
    d, post = lighting['desktop'], lighting.get('post', {})
    need('charinfo' in lighting and 'environment' in lighting, 'lighting.json has no detail page lighting (charinfo) or environment')
    env = document(root, lighting['environment'])
    exposure = f(f(d['exposure'])*f(2**post.get('camera_exposure_bias_ev', 0)))
    body = document(root, lighting['sphere_source']); spheres = body['spheres']
    nodes = document(root, document(root, record['actor_archive'])['rig'])['nodes']; sources = {n['source_id']: n['index'] for n in nodes if n['source_id']}
    model = [n for n in nodes if n['parent'] == 0 and n['source_id']] if not nodes[0]['source_id'] else [nodes[0]]; need(len(model) == 1, 'expected one source model under the rig root')
    shadow_spheres = []
    for s in spheres:
        node = sources.get(s['source_transform_id']); prefix = model[0]['path']
        need(node is not None and nodes[node]['path'] == (prefix+'/'+s['source_transform_path'] if prefix else s['source_transform_path']), 'sphere source path mismatch')
        shadow_spheres.append(dict(node=node, radius=f(s['radius']), offset=vec([s['local_offset'][k] for k in 'xyz'])))
    capsules = [dict(node=sources[c['source_transform_id']], values=[f(c[k][a]) for k in ('local_offset', 'local_axis') for a in 'xyz']+[f(c[k]) for k in ('radius', 'height', 'intensity')])
                for c in body.get('capsules', ())]
    atlas = next(t for t in graph['targets'] if t['id'] == 'atlas-depth'); need(atlas['width'] == atlas['height'], 'square atlas required')
    sh = lighting['shadow']
    charinfo = charinfo_config(root, lighting['charinfo'], f(d['key_intensity']), nodes)
    return dict(endpoints=endpoints, settings=dict(width=graph['width'], height=graph['height'], slot=len(endpoints)-1), charinfo=charinfo,
                exposure=exposure,
                environment=dict(diffuse=f(lighting['environment']['diffuse_multiplier']), specular=f(lighting['environment']['specular_multiplier']),
                                 sh=[vec(row) for row in env['default_sh_rgb_xyzw']]),
                shadow=dict(resolution=atlas['width'], shader_bias=f(sh['shader_bias']), normal_bias=f(sh['normal_bias']), sample_mode=sh['sample_mode'],
                            receiver_reverse_z=bool(sh.get('receiver_reverse_z', True))),
                spheres=shadow_spheres, capsules=capsules, bins=dict(byte_count=bins_bytes, tile=32, slices=2048),
                post=dict(tone_mapping=E['ToneMapping'][post.get('tone_mapping', 'aces_modified')], post_ev=f(post.get('post_exposure_bias_ev', 0))),
                time=dict(delta=f(1/SHADER_RATE), rate=f(SHADER_RATE)))


# charinfo_light count bits.
LIGHT_SPOT, LIGHT_SHADOW_ONLY, LIGHT_OVERRIDE_SHADOW, LIGHT_CHARACTER_ONLY = 1, 2, 4, 8


def producer_records(pkg, config):
    """Producer table records (ProducerKind). Fields beyond kind, by kind:
      convention       name = convention id
      camera_endpoint  name = slot, index = ordinal; values: position3 look_at3 vertical_fov reference_aspect near far orbit_pivot3 light_bias2
      camera_settings  index = default endpoint ordinal; values: width height source_screen_width source_screen_height
      key_light        values[12]: exposure
      environment      values: diffuse_multiplier specular_multiplier default_sh 3x4 (IV parameters are zero)
      shadow           count = atlas resolution; values: shader_bias normal_bias sample_mode receiver_reverse_z
      shadow_sphere    node = rig node, index = ordinal; values: radius local_offset3
      foot_shade_capsule  node = rig node, index = ordinal; values: local_offset3 local_axis3 radius height intensity
      bins             count = _GlobalBinningBuffer bytes; values: tile_pixels z_slices. None of a package that reads no such buffer
      post_look        index = ToneMapping; values[1]: post_ev
      time             values: delta_seconds frame_rate (shader time of frame N is (N+1)/rate, previous N/rate)
      charinfo         the detail page Volume resolved (charinfo_config). index 0: name = page; values: follow_bias2
                       (pitch floor, yaw offset, degrees) main_intensity range_bias rim4 (P8). index 1-6: values = row P0-P5
      charinfo_light   one per light of the page's group (charinfo_lights), index = document ordinal 0..n-1 (n <= 32),
                       name = light name, count = LIGHT_* bits; values: linear_radiance3 range spot_outer_cos
                       spot_inverse_cone (1 / (inner_cos - outer_cos), +inf for equal cones; both 0 for a point light) npr_type
                       npr_data4 falloff_exponent soft_source_radius specular_intensity
      charinfo_light_place  one per charinfo_light, the same index: node = the follower's rig node or NONE, count = follow type
                       (0 the node's position plus an offset, 1 the node's position and rotation) or NONE without follower; values:
                       point3 (the light's position without follower, else the offset or local position) forward3 (unused for
                       follow 1) local_rotation_euler3 (degrees, follow 1) shadow_near shadow_far shadow_normal_bias shadow_strength
                       (of a spot light's own shadow map; all 0 for a light without one)"""
    K = E['ProducerKind']; out = []
    def record(kind, values=(), name=None, index=0, node=NONE, count=0):
        v = list(values); need(len(v) <= 16, 'producer record overflow')
        out.append(dict(kind=K[kind], name=pkg.string(name) if name is not None else NONE, index=index, node=node, count=count, values=v+[0.0]*(16-len(v))))
    record('convention', name='unity-d3d11-rt-v1')
    for i, e in enumerate(config['endpoints']):
        record('camera_endpoint', e['position']+e['look_at']+[e['vertical_fov'], e['reference_aspect'], e['near'], e['far']]+e['orbit_pivot']+e['light_bias'], e['slot'], i)
    s = config['settings']; record('camera_settings', [s['width'], s['height'], SOURCE_SCREEN[0], SOURCE_SCREEN[1]], index=s['slot'])
    record('key_light', [0.0]*12+[config['exposure']])
    e = config['environment']; record('environment', [e['diffuse'], e['specular']]+[v for row in e['sh'] for v in row])
    sh = config['shadow']; record('shadow', [sh['shader_bias'], sh['normal_bias'], sh['sample_mode'], float(sh['receiver_reverse_z'])], count=sh['resolution'])
    for i, s in enumerate(config['spheres']):record('shadow_sphere', [s['radius']]+s['offset'], index=i, node=s['node'])
    for i, c in enumerate(config['capsules']):record('foot_shade_capsule', c['values'], index=i, node=c['node'])
    if config['bins']['byte_count']:record('bins', [config['bins']['tile'], config['bins']['slices']], count=config['bins']['byte_count'])
    record('post_look', [0.0, config['post']['post_ev']], index=config['post']['tone_mapping'])
    record('time', [config['time']['delta'], config['time']['rate']])
    c = config['charinfo']; record('charinfo', c['bias']+[c['intensity'], c['range_bias']]+c['rim'], c['page'])
    for i, row in enumerate(c['rows']):record('charinfo', row, index=i+1)
    for i, l in enumerate(c['lights']):
        flags = sum(bit for bit, on in ((LIGHT_SPOT, l['spot']), (LIGHT_SHADOW_ONLY, l['shadow_only']), (LIGHT_OVERRIDE_SHADOW, l['override_shadow_light']),
                                        (LIGHT_CHARACTER_ONLY, l['character_only'])) if on)
        record('charinfo_light', l['radiance']+[l['range'], l['outer'], l['inverse_cone'], float(l['npr_type'])]+l['npr']+[l['falloff'], l['soft'], l['specular']],
               l['name'], i, count=flags)
        record('charinfo_light_place', l['point']+l['forward']+l['euler']+l['shadow_map'], index=i, node=l['node'], count=l['follow'])
    return out


# ---- detail page lighting (DetailPageLighting.swift) -------------------------------------------
# Class defaults of the parameters the CharInfo light reads; colors have none.
CHARINFO_DEFAULTS = {'charMainLightControl': [0.0], 'charMainLightMultiplier': [1.0], 'charEnvLightMultiplier': [f(0.7)], 'charEnvShadowMultiplier': [1.0],
                     'charLightDialogMode': [0.0], 'charShadowTintControl': [0.0], 'charIgnoreMainLightShadow': [0.0], 'charMainLightMode': [0.0],
                     'charLightIntensityWithIgnoreSceneEnv': [1.0], 'charMainLightRangeBias': [0.0], 'charCameraFollowMainLightBias': [30.0, 10.0],
                     'charAutoRimEnable': [0.0], 'charAutoRimIntensity': [1.0]}


def volume_parameters(parameters, strict):
    """CharInfoVolumeParameter of each entry: name -> (override, values), a number or the components r,g,b,a / x,y,z,w in that
    order; without `strict` entries without a numeric value (object references) are left out."""
    out = {}
    for name, p in parameters.items():
        value, values = p.get('value'), None
        if isinstance(value, (int, float)) and not isinstance(value, bool):values = [f(value)]
        elif isinstance(value, dict) and all(isinstance(x, (int, float)) and not isinstance(x, bool) for x in value.values()):
            keys = [k for k in ('r', 'g', 'b', 'a') if k in value] if 'r' in value else [k for k in ('x', 'y', 'z', 'w') if k in value]
            if len(keys) == len(value):values = [f(value[k]) for k in keys]
        if values is None:
            need(not strict, 'unsupported Volume parameter value %s' % name); continue
        out[name] = (p['override'] != 0, values)
    return out


def charinfo_volume(base, page):
    """Class defaults, then the base Volume, then the page; a layer's entry applies when its override is set."""
    out = {k: (False, v) for k, v in CHARINFO_DEFAULTS.items()}
    for layer in (base, page):out.update({k: p for k, p in layer.items() if p[0]})
    return out


def auto_tint(c):
    m, n = max(c), min(c); s = f(f(m-n)/m); k = f(2/f(2-s)); return [f(f(v*k)/m) for v in c]


def unity_gamma_to_linear(v):
    """Unity's sRGB color to linear."""
    v = f(v)
    if v <= f(0.04045):return f(v/f(12.92))
    if v < 1:return f(math.pow(f(f(v+f(0.055))/f(1.055)), f(2.4)))
    return 1.0 if v == 1 else f(math.pow(v, f(2.2)))


UNITY_PI = fbits(0x40490fdb)


def spot_cos(degrees):
    """FrameMath.sourceSpotCos: the cosine of half the full cone angle."""
    return cos(f(f(degrees)/360*UNITY_PI))


def charinfo_lights(document, page, nodes):
    """The page's light group, in document order: radiance (sRGB color to linear
    times intensity), range, spot cone cosines and the shader flags, and where each light stands (DetailPageLighting.swift's follower
    nodes: a node name matches the last path component of exactly one rig node with a source ID)."""
    lights = document.get(page) or []; need(len(lights) <= 32, 'charinfo page %s has more than 32 lights' % page); out = []
    for l in lights:
        spot = l['type'] == 'Spot'; follower = l.get('follower')
        need((spot or l['type'] == 'Point') and len(l['color_srgb']) == 3 and len(l['authoring_pos_charContainer']) == 3 and len(l['authoring_forward']) == 3 and
             len(l['npr_data_runtime_GetLightNPRData']) == 4 and math.isfinite(l['range_m']) and l['range_m'] > 0 and l['cookie'] == 0 and
             math.isfinite(l['falloff_exponent']) and (not spot or l['spot_outer_deg'] is not None and l['spot_inner_deg'] is not None),
             'unsupported charinfo light record %s' % l['name'])
        node, follow, point, euler = NONE, NONE, vec(l['authoring_pos_charContainer']), [0.0, 0.0, 0.0]
        if follower is not None:
            need(follower['followType'] in (0, 1) and all(len(follower[k]) == 3 for k in ('positionOffset', 'localPosition', 'localRotationEuler')),
                 'unsupported charinfo light follower %s' % l['name'])
            matches = [n['index'] for n in nodes if n['source_id'] and n['path'].split('/')[-1] == follower['node']]
            need(len(matches) == 1, 'charinfo follower node %s is not one rig node with a source ID' % follower['node'])
            node, follow = matches[0], follower['followType']
            point = vec(follower['positionOffset'] if follow == 0 else follower['localPosition']); euler = vec(follower['localRotationEuler'])
        intensity = f(l['intensity']); radiance = [f(unity_gamma_to_linear(c)*intensity) for c in l['color_srgb']]
        outer, inverse_cone = 0.0, 0.0
        if spot:
            outer, inner = spot_cos(l['spot_outer_deg']), spot_cos(l['spot_inner_deg']); inverse_cone = math.inf if inner == outer else f(1/f(inner-outer))
        shadows = l['shadows']; shadow_map = shadows.get('map')
        out.append(dict(name=l['name'], spot=spot, shadow_only=bool(shadows['shadow_only']), override_shadow_light=bool(shadows['override_shadow_light']),
                        character_only=l['light_character_only'] != 0, radiance=radiance, range=f(l['range_m']), outer=outer, inverse_cone=inverse_cone,
                        npr_type=int(l['npr_type']), npr=vec(l['npr_data_runtime_GetLightNPRData']), falloff=f(l['falloff_exponent']),
                        soft=f(l['soft_source_radius']), specular=f(l['specular_intensity']), node=node, follow=follow, point=point,
                        forward=vec(l['authoring_forward']), euler=euler,
                        shadow_map=vec(shadow_map[k] for k in ('near_m', 'far_m', 'normal_bias', 'strength')) if shadow_map else [0.0]*4))
    return out


def charinfo_config(root, record, intensity, nodes):
    """The detail page lighting of lighting.json's `charinfo` (DetailPageLighting.swift): the page's Volume stack resolved into charInfoCharacterParams rows P0-P5, P8 (rim) and RangeBias, the
    camera-follow bias and the page's light group (charinfo_lights over the rig `nodes`). The main light is white at the desktop
    key intensity."""
    groups, environment = document(root, record['lights']), document(root, record['environment']); need(environment.get('schema', 'endfield-charinfo-environment/v1') == 'endfield-charinfo-environment/v1', 'unsupported charinfo environment schema')
    page = groups.get('volume_'+record['page']); need(page is not None, 'charinfo lights have no volume_%s' % record['page'])
    v = charinfo_volume(volume_parameters(environment['character_volume']['parameters'], False), volume_parameters(page['charLightVolumeData'], True))
    def value(k, n):
        p = v.get(k); need(p is not None and len(p[1]) == n and all(math.isfinite(x) for x in p[1]), 'charinfo Volume lacks %s' % k); return p[1]
    def flag(k):return 1.0 if value(k, 1)[0] != 0 else 0.0
    need(value('charMainLightMode', 1) == [1.0] and len(v['charCameraFollowMainLightBias'][1]) == 2, 'charinfo main light requires CameraFollow mode and its bias')
    control = value('charShadowTintControl', 1)[0]
    def tint(k):
        c = value(k, 4); return auto_tint(c[:3])+[1.0] if control == 1 else [1.0]*4
    skin = v.get('charSkinMainLightOverrideColor'); p5 = value('charMainLightOverrideColor', 4)
    rows = [[flag('charMainLightControl'), value('charMainLightMultiplier', 1)[0], value('charEnvLightMultiplier', 1)[0], value('charEnvShadowMultiplier', 1)[0]],
            [flag('charLightDialogMode'), control, flag('charIgnoreMainLightShadow'), flag('charMainLightMode')],
            tint('charShadowTintColor'), tint('charSkinShadowTintColor'),
            value('charSkinMainLightOverrideColor' if skin is not None and skin[0] else 'charMainLightOverrideColor', 4),
            p5[:3]+[value('charLightIntensityWithIgnoreSceneEnv', 1)[0]]]
    rim = value('charAutoRimColor', 4)[:3] if flag('charAutoRimEnable') else [0.0, 0.0, 0.0]
    return dict(page=record['page'], bias=value('charCameraFollowMainLightBias', 2), intensity=intensity, range_bias=value('charMainLightRangeBias', 1)[0],
                rim=rim+[value('charAutoRimIntensity', 1)[0]], rows=rows, lights=charinfo_lights(groups, record['page'], nodes))
