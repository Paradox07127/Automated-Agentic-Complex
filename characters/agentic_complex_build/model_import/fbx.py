"""Read an FBX file into a Model, through the fbx-model tool (ufbx) native/ builds."""
import functools
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import weakref

import numpy as np

from .. import native_library
from . import glb, images
from .model import bad_model, check

NATIVE = Path(__file__).resolve().parent/'native'
SOURCES = ('build_fbx.sh', 'build_fbx.bat', 'fbx_model.c', '../../motion_import/native/ufbx.c', '../../motion_import/native/ufbx.h')
TOOL = 'fbx-model.exe' if sys.platform == 'win32' else 'fbx-model'
TIMEOUT_S = 120
# The most bytes the tool writes, its own MAX_OUTPUT.
MAX_OUTPUT = 1024**3


def tool():return os.environ.get('AAC_FBX_MODEL_TOOL') or str(native_library.dev_library('fbx-model', NATIVE, SOURCES, 'build_fbx', TOOL))


def document(data):
    """The tool's glTF document of an FBX file's bytes."""
    with tempfile.TemporaryDirectory(prefix='fbx-model-') as folder:
        given, out, blob = (Path(folder)/n for n in ('model.fbx', 'model.json', 'model.bin')); given.write_bytes(data)
        # The tool ends when its stdin does: with this process, however that ends.
        with subprocess.Popen([tool(), str(given), str(out), str(blob)], stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE) as run:
            try:run.wait(TIMEOUT_S)
            except subprocess.TimeoutExpired as e:raise bad_model('timeout', 'fbx') from e
            finally:run.kill()
            said = run.stderr.read().decode('utf-8', 'replace').strip()
        if run.returncode == 2:error = json.loads(said.splitlines()[-1]); raise bad_model(error['error'], error['detail'])
        if run.returncode:raise bad_model('fbx', f'exit {run.returncode}')
        if out.stat().st_size+blob.stat().st_size > MAX_OUTPUT:raise bad_model('too_large', 'output')
        return {'json': json.loads(out.read_bytes()), 'buffers': [blob.read_bytes()]}


def pixels(source, image):
    """The pixels of a document's image that pictures() took into it."""
    doc = source['json']; row = doc['images'][image]; at = doc['bufferViews'][row['bufferView']]; start = at.get('byteOffset', 0)
    return images.decode(source['buffers'][at['buffer']][start:start+at['byteLength']], row['name'])


def fitted(a, h, w):return a[np.ix_(np.arange(h)*a.shape[0]//h, np.arange(w)*a.shape[1]//w)]


def held(a):
    """The array a, counted against the pictures a model may have."""
    images.HELD.append(weakref.ref(a)); return a


def surfaces(source):
    """glTF's metal map (green roughness, blue metal) of each material's maps of their own, None without one; equal ones are one array."""
    # One channel of each: whole pictures held together would count against the pictures a model may have.
    channel = functools.cache(lambda image: held(pixels(source, image)[..., 0].copy()))
    @functools.cache
    def joined(rough, metal, glossy):
        given = [(k, channel(i)) for k, i in ((1, rough), (2, metal)) if i is not None]
        if not given:return None
        h, w = np.max([a.shape for _, a in given], 0); out = held(np.full((h, w, 4), 255, np.uint8))
        for k, a in given:out[..., k] = fitted(a, h, w)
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
        out = held(np.full((h, w, 4), 255, np.uint8) if a is None else fitted(a, h, w)); out[..., 3] = fitted(alpha, h, w); return out
    colors = {id(m.color): m.color for m in model.materials if m.color is not None}
    for m, row, at in zip(model.materials, rows, maps):
        if 'roughness' in at:m.color, m.alpha = joined(id(m.color), at['roughness'], row['inverse']), 'mask'


def read(files, member):
    """The checked Model of the FBX file `member` of a Source."""
    source = document(files.file(member))
    with glb.guarded('fbx'):
        model = glb.model(source, files, member)
        for m, metal in zip(model.materials, surfaces(source)):m.metal_map = metal
        cut(source, files, member, model); model.left_out = list(dict.fromkeys(model.left_out+source['json']['leftOut'])); return check(model)
