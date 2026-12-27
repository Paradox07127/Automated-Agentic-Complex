"""Read an FBX file into a Model, through fbx-tool."""
import functools
import json
from pathlib import Path
import tempfile
import weakref

import numpy as np

from ..motion_import.fbx import run
from . import glb, images
from .model import bad_model, check

# The most bytes the tool writes, its own MAX_OUTPUT.
MAX_OUTPUT = 1024**3


def document(data):
    with tempfile.TemporaryDirectory(prefix='fbx-model-') as folder:
        given, out, blob = (Path(folder)/n for n in ('model.fbx', 'model.json', 'model.bin')); given.write_bytes(data)
        run(bad_model, 'model', given, out, blob)
        if out.stat().st_size+blob.stat().st_size > MAX_OUTPUT:raise bad_model('too_large', 'output')
        return {'json': json.loads(out.read_bytes()), 'buffers': [blob.read_bytes()]}


def pixels(source, image):
    doc = source['json']; row = doc['images'][image]; at = doc['bufferViews'][row['bufferView']]; start = at.get('byteOffset', 0)
    return images.decode(source['buffers'][at['buffer']][start:start+at['byteLength']], row['name'])


def held(a):
    """Counts the array against the pictures a model may have."""
    images.HELD.append(weakref.ref(a)); return a


def surfaces(source):
    """glTF's metal map (green roughness, blue metal) of each material's maps of their own, None without one."""
    # One channel of each: whole pictures held together would count against the pictures a model may have.
    channel = functools.cache(lambda image: held(pixels(source, image)[..., 0].copy()))
    @functools.cache
    def joined(rough, metal, glossy):
        given = [(k, channel(i)) for k, i in ((1, rough), (2, metal)) if i is not None]
        if not given:return None
        h, w = np.max([a.shape for _, a in given], 0); out = held(np.full((h, w, 4), 255, np.uint8))
        for k, a in given:out[..., k] = images.resized(a, h, w)
        if glossy and rough is not None:out[..., 1] = 255-out[..., 1]
        return out
    return [joined(m.get('roughness'), m.get('metalness'), m.get('glossy', False)) for m in source['json']['materials']]


def cut(source, files, member, model):
    """Bring the materials' opacity maps into the alpha of their colours, which then cuts them out."""
    doc, left_out = source['json'], []; rows = doc['materials']; doc['materials'] = maps = [dict(roughness=m['opacity']) if 'opacity' in m else {} for m in rows]
    # pictures() looks at the slots it knows.
    glb.pictures(source, files, member, left_out); doc['materials'] = rows; model.left_out = list(dict.fromkeys(model.left_out+left_out))
    @functools.cache
    def opacity(image, inverse):
        a = pixels(source, image)
        if a[..., 3].min() < 255:return held(a[..., 3].copy())
        return held(255-a[..., 0] if inverse else a[..., 0].copy())
    @functools.cache
    def joined(color, image, inverse):
        a, alpha = colors.get(color), opacity(image, inverse); h, w = alpha.shape if a is None else np.maximum(a.shape[:2], alpha.shape)
        out = held(np.full((h, w, 4), 255, np.uint8) if a is None else a.copy() if a.shape[:2] == (h, w) else images.resized(a, h, w)); out[..., 3] = images.resized(alpha, h, w); return out
    colors = {id(m.color): m.color for m in model.materials if m.color is not None}
    for m, row, at in zip(model.materials, rows, maps):
        if 'roughness' in at:m.color, m.alpha = joined(id(m.color), at['roughness'], row['inverse']), 'mask'


def read(files, member, data):
    source = document(data)
    with glb.guarded('fbx'):
        model = glb.model(source, files, member)
        for m, metal in zip(model.materials, surfaces(source)):m.metal_map = metal
        cut(source, files, member, model); model.left_out = list(dict.fromkeys(model.left_out+source['json']['leftOut'])); return check(model)
