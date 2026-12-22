"""Read a model file of any format the import knows, told by its content."""
from pathlib import Path
import zipfile

from . import fbx, glb, images, pmx, source, vrm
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
    if member is not None and source.folded(member) not in map(source.folded, files.models):raise bad_model('missing_file', member)
    images.new_model()
    member = files.models[0] if member is None else member; data = files.file(member); start = data[:1024].lstrip(b'\xef\xbb\xbf \t\r\n')
    if data[:4] == b'PMX ':return pmx.read(files, member)
    if data[:4] == b'glTF' or start.startswith(b'{'):
        document = glb.document(files, member, data); extensions = document['json'].get('extensions') or {}
        if not isinstance(extensions, dict):raise bad_model('glb', 'extensions')
        if not {'VRM', 'VRMC_vrm'} & set(extensions):return glb.taken(document, files, member)
        left_out = []
        with glb.guarded('vrm'):glb.pictures(document, files, member, left_out)
        model = vrm.taken(document); model.left_out = list(dict.fromkeys([*left_out, *model.left_out])); return model
    if start.startswith((b'Kaydara FBX Binary', b'; FBX')) or b'FBXHeaderExtension' in start:return fbx.read(files, member)
    raise bad_model('motion') if start.startswith(MOTIONS) else bad_model('format', member)
