"""Split a Metal frame graph into the neutral scene, the Metal product data (smaa-* and other product passes, their targets,
textures and samplers, and which fused adapter rewrites uber-post).
"""
import copy

FRAME_SCHEMA = 'metal-frame-graph-v1'
COORDINATES = 'unity-reversed-z-msl-boundary'
HELPER_VS = 'unity-fullscreen-metal'
PRODUCT_VS = 'source-output-y-complement'
FUSED = 'unity-ssaa2-fused-grade-v1'
FUSED_ADD = 'unity-ssaa2-fused-grade-add-v1'
POST_GAMMA = 'post-gamma'
PRODUCT_KINDS = {'premultiply_alpha', 'coverage_rgb', 'max_edges', 'unpremultiply_alpha', 'linearize_post', 'downsample_l1'}

SCENE_TOP = ('manifest_sha256', 'width', 'height', 'targets', 'textures', 'semantic_textures', 'sampler_overrides', 'passes', 'frame_inputs')
METAL_TOP = ('output', 'output_semantic', 'spatial_antialiasing', 'aa_product_profile')
PASS_KEYS = {'id', 'phase', 'kind', 'colors', 'depth', 'stencil', 'reads', 'draws', 'geometry', 'front_facing', 'viewport', 'texture_bindings',
             'sampler_overrides', 'fullscreen'}
FULLSCREEN_KEYS = ('stages', 'resources', 'native_state')
ADAPTER_KEYS = ('vertex_adapter', 'fragment_adapter')
SCENE_FRAME = ('visible_draws', 'overrides', 'state_overrides')
# Keys of the graph that neither part keeps.
OTHER_TOP = ('full_frame_ready', 'product_look', 'schema', 'source_coordinate_policy', 'presentation_additive')
OTHER_FRAME = ('capture_sha256', 'frame_index', 'time_seconds', 'current_previous_validated', 'producer_mode')


def need(ok, message):
    if not ok:raise ValueError(message)


def known(d, keys, where):
    extra = [k for k in d if k not in keys]
    need(not extra, 'unknown %s key(s) %s' % (where, ', '.join(extra)))


def attachment(target, load):return dict(target=target, load=load, store='store', clear=[0, 0, 0, 0])


def vertex_adapter(p, product):
    """The Mac fullscreen VS: product kernels keep their source VS with the Y complement; original fullscreen draws run the Unity
    helper VS, except in passes that test depth/stencil, which run their compiled source VS."""
    if product:return PRODUCT_VS
    return None if 'depth' in p or 'stencil' in p else HELPER_VS


def post_output(product):
    return (product.get('spatial_antialiasing') or {}).get('input') or product['output']


def split(graph):
    g = copy.deepcopy(graph)
    known(g, SCENE_TOP+METAL_TOP+OTHER_TOP, 'top-level')
    known(g['frame_inputs'], SCENE_FRAME+OTHER_FRAME, 'frame_inputs')
    need(g['schema'] == FRAME_SCHEMA, 'schema %s is not %s' % (g['schema'], FRAME_SCHEMA))
    need(g.get('source_coordinate_policy') == COORDINATES, 'source_coordinate_policy %s is not %s' % (g.get('source_coordinate_policy'), COORDINATES))
    for p in g['passes']:
        known(p, PASS_KEYS, 'pass %s' % p['id'])
        for f in p.get('fullscreen') or []:known(f, FULLSCREEN_KEYS+ADAPTER_KEYS, 'fullscreen in pass %s' % p['id'])
    product = {k: g[k] for k in METAL_TOP if k in g}
    fused = None; scene_passes = []; product_passes = []
    for p in g['passes']:
        is_product = p['phase'].startswith('smaa-') or p['kind'] in PRODUCT_KINDS
        for f in p.get('fullscreen') or []:
            order = list(f)
            need(order == [k for k in order if k not in ADAPTER_KEYS]+[k for k in ADAPTER_KEYS if k in f], 'pass %s: adapters are not the last fullscreen keys' % p['id'])
            expected = vertex_adapter(p, is_product)
            need(f.pop('vertex_adapter', None) == expected, 'pass %s: vertex_adapter differs from the rule (%s)' % (p['id'], expected))
        if is_product:
            need(not any('fragment_adapter' in f for f in p.get('fullscreen') or []), 'product pass %s has a fragment adapter' % p['id'])
            product_passes.append(p); continue
        if any('fragment_adapter' in f for f in p.get('fullscreen') or []):
            need(fused is None and p['phase'] == 'uber-post' and len(p['fullscreen']) == 1, 'fragment adapter outside the one uber-post: %s' % p['id'])
            fused = unfuse(g, p, post_output(product))
        scene_passes.append(p)
    need(fused is not None or 'presentation_additive' not in g, 'presentation_additive without a fused uber-post')
    written = {c['target'] for p in product_passes for c in p['colors']}
    product_targets = written | {product['output']} | {v for k, v in (product.get('spatial_antialiasing') or {}).items() if k != 'kind'}
    if fused:product_targets |= {post_output(product)} | ({fused['presentation_additive']} if 'presentation_additive' in fused else set())
    for p in scene_passes:
        used = [c['target'] for c in p['colors']]+p['reads']+list((p.get('texture_bindings') or {}).values())
        need(not set(used) & product_targets, 'original pass %s uses product target(s) %s' % (p['id'], sorted(set(used) & product_targets)))
    scene_reads = {r for p in scene_passes for r in p['reads']}
    product_textures = {r for p in product_passes for r in p['reads']}-scene_reads
    programs = {'%s:%s' % (s['stage'], s['source_spirv_sha256']) for p in product_passes for f in p.get('fullscreen') or [] for s in f['stages']}
    targets = [t for t in g['targets'] if t['id'] not in product_targets]
    if fused:
        need(all(t['id'] != POST_GAMMA for t in g['targets']), '%s already exists beside a fused uber-post' % POST_GAMMA)
        at = next(i for i, t in enumerate(g['targets']) if t['id'] == post_output(product))
        before = sum(1 for t in g['targets'][:at] if t['id'] not in product_targets)
        targets.insert(before, dict(id=POST_GAMMA, width=g['width'], height=g['height'], format='rgba32Float'))
    samplers = g['sampler_overrides']
    product_sampler = lambda k:k.split(':')[0]+':'+k.split(':')[1] in programs
    fi = g['frame_inputs']
    scene = {k: g[k] for k in SCENE_TOP if k in g}
    scene.update(targets=targets, textures=[t for t in g['textures'] if t['id'] not in product_textures], passes=scene_passes,
                 sampler_overrides={k: v for k, v in samplers.items() if not product_sampler(k)}, frame_inputs={k: fi[k] for k in fi if k in SCENE_FRAME})
    metal = dict(product, targets=[t for t in g['targets'] if t['id'] in product_targets],
                 textures=[t for t in g['textures'] if t['id'] in product_textures], passes=product_passes,
                 sampler_overrides={k: v for k, v in samplers.items() if product_sampler(k)})
    if fused:metal['fused_post'] = fused
    return scene, metal


def unfuse(g, uber, post):
    """Returns uber-post to its original form: one color, post-gamma, no adapter."""
    f = uber['fullscreen'][0]; adapter = f.pop('fragment_adapter')
    need(adapter in (FUSED, FUSED_ADD), 'uber-post fragment adapter %s is not a fused grade' % adapter)
    fused = dict(fragment_adapter=adapter); colors = uber['colors']
    need(colors[0]['target'] == post, 'fused uber-post writes %s, not %s' % (colors[0]['target'], post))
    if adapter == FUSED_ADD:
        additive = g.get('presentation_additive'); blend = f['native_state']['blend']
        need(len(colors) == 2 and colors[1] == attachment(additive, 'dontCare'), 'additive uber-post colors differ from the adapter rule')
        need(list(blend)[-1] == 'rtBlend1' and blend['rtBlend1'] == blend['rtBlend0'], 'additive uber-post rtBlend1 differs from the adapter rule')
        del blend['rtBlend1']; fused['presentation_additive'] = additive
    else:need(len(colors) == 1 and 'presentation_additive' not in g, 'fused uber-post without the add adapter writes %d colors' % len(colors))
    uber['colors'] = [dict(colors[0], target=POST_GAMMA)]
    return fused
