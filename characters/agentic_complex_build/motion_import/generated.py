"""A motion she generated, as she played it: b'EFGEN001', u32 LE n, her clip document (metal-actor-clip-v1) in n bytes of
UTF-8 JSON, then its EFKEY001 keys. Its curves already drive the package's native rig, so it is installed as it is."""
import json
from pathlib import Path
import struct

import numpy as np

from ..import_vmd import install_clips, package_rig, taken_names
from ..keys_v2 import KEY
from ..package_copy import slug, unique
from .take import MAX_SECONDS, bad_source, report_document

MAGIC = b'EFGEN001'


def pack(meta_bytes, keys_bytes):
    """The EFGEN001 file of a clip document and its keys."""
    return MAGIC + struct.pack('<I', len(meta_bytes)) + meta_bytes + keys_bytes


def _read(path):
    data = Path(path).read_bytes()
    if data[:8] != MAGIC or len(data) < 12: raise bad_source('generated')
    n, = struct.unpack_from('<I', data, 8)
    try: meta = json.loads(data[12:12 + n])
    except ValueError as error: raise bad_source('generated') from error
    keys = data[12 + n:]
    if keys[:8] != b'EFKEY001' or not 0 < meta['length'] <= MAX_SECONDS: raise bad_source('generated')
    return meta, keys


def probe(path, take=0):
    if take != 0: raise bad_source('take')
    meta, _ = _read(path)
    frames = round(meta['length'] * meta['frame_rate']) + 1
    return {'takes': [{'index': 0, 'name': Path(path).name, 'duration_s': meta['length'], 'frames': frames,
                       'frame_rate': meta['frame_rate']}], 'has_face': False, 'has_camera': False, 'warnings': []}


def samples(meta, keys, nodes):
    """(q F×N×4, t F×N×3) in Unity coordinates: each frame's sample of the clip's curves, a node without one at its rest."""
    frames = round(meta['length'] * meta['frame_rate']) + 1
    q = np.tile(np.array([node['rotation'] for node in nodes], float), (frames, 1, 1))
    t = np.tile(np.array([node['position'] for node in nodes], float), (frames, 1, 1))
    for curve in meta['curves']:
        if curve['attribute'] not in ('position', 'rotation') or not 0 <= curve['node'] < len(nodes) \
                or curve['count'] not in (1, frames):
            raise bad_source('generated curve does not fit the rig')
        try: values = np.frombuffer(keys, KEY, curve['count'], curve['offset'])['v']
        except ValueError as error: raise bad_source('generated keys') from error
        (q if curve['attribute'] == 'rotation' else t)[:, curve['node'], curve['component']] = values
    return q, t


def import_file(package, path, stage, *, title, identity=None, reserved=()):
    """Install the clip into stage, the overlay package reads; the import result's parts. Its clip is
    imported_generated_<name>, its action generated_<name>: name the file's stem made a slug, -2, -3 ... when package has those;
    identity: the <name> it had before."""
    meta, keys = _read(path)
    rig_doc, _ = package_rig(package)
    q, t = samples(meta, keys, rig_doc['nodes'])
    taken = taken_names(package).union(reserved)
    identity = unique(identity or slug(Path(path).stem, 'generated'),
                      lambda s: f'imported_generated_{s}'.casefold() in taken or f'generated_{s}'.casefold() in taken)
    name, action = 'imported_generated_' + identity, 'generated_' + identity
    # The kind stays the generated one: 编排 reads a clip's origin from it.
    clip = dict(name=name, action=action, title=title, trigger='生成 · 手动播放', q=q, t=t, bgm=None,
                provenance=meta['curve_provenance'], sample_rate=meta['frame_rate'], tangent_mode='linear')
    source = {'name': Path(path).name, 'take': 0, 'takes': 1, 'frame_rate': meta['frame_rate'], 'frames': len(q), 'zip': None,
              'expressions': []}

    def report(installed):
        [(metadata, _)] = installed
        return report_document(character=package.id, format='generated',
            action={'id': action, 'clip': name, 'title': title, 'duration_s': metadata['length'], 'frames': len(q), 'has_bgm': False},
            source=source, tracks={'body': {'retarget': 'generated', 'unmapped': [], 'fingers': 'retargeted', 'foot_lock': True},
                                   'face': None, 'camera': None, 'audio': None}, warnings=[])
    document = install_clips(package, stage, [clip], 'generated-' + identity, report)
    return {key: document[key] for key in ('format', 'action', 'source', 'tracks', 'warnings')}
