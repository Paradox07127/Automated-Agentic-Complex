"""What the user gave to import, one file, a folder or a ZIP: the one way its bytes reach a reader."""
import contextlib
import lzma
import os
from pathlib import Path
import posixpath
import re
import stat
import unicodedata
import zipfile
import zlib

from . import pmx
from .model import bad_model

MODELS = ('.vrm', '.glb', '.gltf', '.fbx', '.pmx')
# For one file, and for all that is taken from one source.
MAX_BYTES = 1024**3
MAX_FILES = 4096
CHUNK = 1024**2
# How each archive that is no ZIP starts: (offset, bytes).
OTHER_ARCHIVES = (0, b'Rar!\x1a\x07'), (0, b"7z\xbc\xaf'\x1c"), (0, b'\x1f\x8b'), (0, b'\xfd7zXZ\0'), (0, b'BZh'), (0, b'(\xb5/\xfd'), (2, b'-lh'), (257, b'ustar')
# How a model file starts, after a text file's mark and blanks.
HEADS = b'PMX ', b'glTF', b'{', b'Kaydara FBX Binary', b'; FBX', b'FBXHeaderExtension'
# What a ZIP name without the UTF-8 flag may be written in.
ENCODINGS = 'utf-8', 'cp932', 'gbk'


def plain(text):return unicodedata.normalize('NFC', unicodedata.normalize('NFC', text).casefold())


def folded(name):
    """A name as files are compared: / between folders, NFC, without case. Refuses a name that leads outside."""
    path = name.replace('\\', '/')
    if re.match('[A-Za-z]:', path):raise bad_model('path_drive', name)
    if path.startswith('/'):raise bad_model('path_absolute', name)
    parts = [p for p in path.split('/') if p not in ('', '.')]
    if '..' in parts:raise bad_model('path_parent', name)
    return plain('/'.join(parts))


def hidden(name):return any(p.startswith('.') or p == '__MACOSX' for p in name.replace('\\', '/').split('/') if p not in ('.', '..'))


def linked(path):
    # A Windows junction is no symlink to islink.
    return os.path.islink(path) or os.path.isjunction(path)


class Source:
    """The files of one import. models: the names of the model files among them; used: the names of the files taken so far."""

    def __init__(self, files, beside=None):
        """files: [(name, a function that opens it)]; beside: the folder in which a lone model file's other files are looked for."""
        if len(files) > MAX_FILES:raise bad_model('too_many_files', len(files))
        self.files, self.beside, self.sizes, self.used = {}, beside, {}, []
        for name, opened in files:
            if (key := folded(name)) in self.files:raise bad_model('duplicate_name', name)
            self.files[key] = name, opened
        self.models = sorted(name for name, _ in self.files.values() if name.lower().endswith(MODELS))
        if not self.models:raise bad_model('no_model')

    def find(self, name):
        """(the file's own name, a function that opens it), None without such a file."""
        key = folded(posixpath.normpath(name.replace('\\', '/')))
        if key in self.files or self.beside is None:return self.files.get(key)
        if hidden(key):return None
        at = self.beside
        for part in key.split('/'):
            at = next((p for p in sorted(at.iterdir()) if plain(p.name) == part and not linked(p)), None) if at.is_dir() else None
            if at is None:return None
        return (at.relative_to(self.beside).as_posix(), lambda: at.open('rb')) if at.is_file() else None

    def holds(self, name):
        """Whether file(name) finds one; a name that leads outside names none."""
        try:return self.find(name) is not None
        except ValueError:return False

    def file(self, name):
        """The bytes of the file `name`, whatever its case, separators and Unicode form."""
        if (found := self.find(name)) is None:raise bad_model('missing_file', name)
        own, opened = found
        if own not in self.used and len(self.used) >= MAX_FILES:raise bad_model('too_many_files', len(self.used)+1)
        data = self.read(own, opened)
        if own not in self.used:self.used.append(own)
        return data

    def read(self, name, opened):
        out = bytearray(); left = min(MAX_BYTES, MAX_BYTES-sum(n for k, n in self.sizes.items() if k != name))
        try:
            with opened() as f:
                # The size an archive declares may be wrong.
                while chunk := f.read(CHUNK):
                    out += chunk
                    if len(out) > left:raise bad_model('too_large', name)
        except (zipfile.BadZipFile, zlib.error, lzma.LZMAError, EOFError, NotImplementedError, RuntimeError, OSError) as e:raise bad_model('unreadable', name) from e
        self.sizes[name] = len(out); return bytes(out)


def folder(root):
    files = []
    for top, dirs, names in os.walk(root):
        dirs[:] = [d for d in dirs if not hidden(d)]
        for name in [*dirs, *(n for n in names if not hidden(n))]:
            path = Path(top)/name
            if linked(path):raise bad_model('link', path.relative_to(root).as_posix())
            if path.is_file():files.append((path.relative_to(root).as_posix(), lambda path=path: path.open('rb')))
            if len(files) > MAX_FILES:raise bad_model('too_many_files', len(files))
    return Source(files)


def archive(path):
    try:
        with zipfile.ZipFile(path) as z:items = z.infolist()
    except (zipfile.BadZipFile, ValueError, NotImplementedError, OSError) as e:raise bad_model('archive', path.name) from e
    if len(items) > MAX_FILES:raise bad_model('too_many_files', len(items))
    for item in items:
        if item.flag_bits & 0x2041:raise bad_model('encrypted', item.filename)
        if stat.S_ISLNK(item.external_attr >> 16):raise bad_model('link', item.filename)
    @contextlib.contextmanager
    def opened(item):
        with zipfile.ZipFile(path) as z, z.open(item) as f:yield f
    def named(encoding):
        """The Source with the names that lack the UTF-8 flag read in `encoding`: zipfile reads them as cp437."""
        # orig_filename: on Windows zipfile turns the second byte of some cp932 letters into a separator.
        names = [(i.filename if i.flag_bits & 0x800 else i.orig_filename.split('\0')[0].encode('cp437').decode(encoding), i) for i in items]
        return Source([(name, lambda item=item: opened(item)) for name, item in names if not name.endswith(('/', '\\')) and not hidden(name)])
    found, refused = [], None
    for encoding in ENCODINGS if any(not i.flag_bits & 0x800 and not i.orig_filename.isascii() for i in items) else ENCODINGS[:1]:
        try:found.append(named(encoding))
        except UnicodeError:continue
        except ValueError as e:refused = refused or e
    if not found:raise refused or bad_model('archive_names', path.name)
    return found[0] if len(found) == 1 else max(found, key=matched)


def matched(source):
    """How many of the textures its PMX files name it holds."""
    count = 0
    for name in source.models:
        if not name.lower().endswith('.pmx'):continue
        try:textures = pmx.textures(source.read(name, source.find(name)[1]))
        except ValueError:continue
        count += sum(source.holds(pmx.beside(name, t)) for t in textures)
    # The import has taken none of them yet.
    source.sizes.clear(); return count


def open(path):
    """The Source of a model file, a folder or a ZIP."""
    path = Path(path)
    if path.is_dir():return folder(path)
    try:
        with path.open('rb') as f:start = f.read(512)
    except OSError as e:raise bad_model('unreadable', path.name) from e
    if start[:4] in (b'PK\3\4', b'PK\5\6'):return archive(path)
    if not start.lstrip(b'\xef\xbb\xbf \t\r\n').startswith(HEADS) and any(start[at:at+len(magic)] == magic for at, magic in OTHER_ARCHIVES):raise bad_model('archive_format', path.name)
    return Source([(path.name, lambda: path.open('rb'))], path.parent)
