"""Read a model file of any format the import knows, told by its content."""
from pathlib import Path
import tempfile
import zipfile

from . import fbx, glb, pmx, source, vrm
from .model import bad_model

MOTIONS = (b'Vocaloid Motion Data', b'HIERARCHY')


def opened(path):
    """source.open(), which takes a lone file by its suffix, for a file of any name."""
    try:return source.open(path)
    except ValueError as e:
        if path.is_dir() or str(e) != 'unsupported_model:no_model' or zipfile.is_zipfile(path):raise
        return source.Source([(path.stem+'.glb', lambda: path.open('rb'))], path.parent)


def read(path, member=None):
    """taken() of the file, folder or ZIP at path."""
    return taken(opened(Path(path)), member)


def taken(files, member=None):
    """The checked Model of the file `member` of a Source, which must be named when that holds several."""
    if member is None and len(files.models) > 1:raise bad_model('several_models', ', '.join(files.models))
    member = member or files.models[0]; data = files.file(member); start = data[:1024].lstrip(b'\xef\xbb\xbf \t\r\n')
    if data[:4] == b'PMX ':return pmx.read(files, member)
    if start.startswith((b'Kaydara FBX Binary', b'; FBX')) or b'FBXHeaderExtension' in start:return fbx.read(files, member)
    if start.startswith(MOTIONS):raise bad_model('motion')
    if data[:4] != b'glTF' and not start.startswith(b'{'):raise bad_model('format', member)
    if not {'VRM', 'VRMC_vrm'} & set(glb.document(files, member)['json'].get('extensions') or {}):return glb.read(files, member)
    with tempfile.TemporaryDirectory(prefix='model-') as folder:
        alone = Path(folder)/'model.vrm'; alone.write_bytes(data); return vrm.read(alone)
