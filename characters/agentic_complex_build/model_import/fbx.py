"""Read an FBX file into a Model, through the fbx-model tool (ufbx) native/ builds."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile

import numpy as np

from .. import native_library
from . import glb, images
from .model import bad_model, check

NATIVE = Path(__file__).resolve().parent/'native'
SOURCES = ('build_fbx.sh', 'build_fbx.bat', 'fbx_model.c', '../../motion_import/native/ufbx.c', '../../motion_import/native/ufbx.h')
TOOL = 'fbx-model.exe' if sys.platform == 'win32' else 'fbx-model'
TIMEOUT_S = 120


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
        return {'json': json.loads(out.read_bytes()), 'buffers': [blob.read_bytes()]}


def surface(source, row):
    """glTF's metal map (green roughness, blue metal) of a material's maps of their own, None without one."""
    doc = source['json']
    def pixels(slot):
        if slot not in row:return None
        image = doc['images'][row[slot]]; at = doc['bufferViews'][image['bufferView']]; start = at.get('byteOffset', 0); return images.decode(source['buffers'][at['buffer']][start:start+at['byteLength']], image['name'])
    rough, metal = pixels('roughness'), pixels('metalness')
    if rough is None and metal is None:return None
    out = np.full((*(metal if rough is None else rough).shape[:2], 4), 255, np.uint8); h, w = out.shape[:2]
    for channel, a in ((1, rough), (2, metal)):
        if a is not None:out[..., channel] = a[np.ix_(np.arange(h)*a.shape[0]//h, np.arange(w)*a.shape[1]//w)][..., 0]
    return out


def read(files, member):
    """The checked Model of the FBX file `member` of a Source."""
    source = document(files.file(member))
    with glb.guarded('fbx'):
        model = glb.model(source, files, member)
        for m, row in zip(model.materials, source['json']['materials']):m.metal_map = surface(source, row)
        return check(model)
