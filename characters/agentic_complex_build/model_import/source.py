"""What the user gave to import, one file, a folder or a ZIP: the one way its bytes reach a reader."""
import contextlib
import errno
import functools
import itertools
import lzma
import os
from pathlib import Path, PurePosixPath
import posixpath
import re
import stat
import unicodedata
from urllib.parse import quote
import zipfile
import zlib

from character_library import open_zip

from . import pmx
from .model import bad_model

MODELS = ('.vrm', '.glb', '.gltf', '.fbx', '.pmx')
MAX_BYTES = 1024**3
MAX_FILES = 4096
CHUNK = 1024**2
# How each archive that is no ZIP starts: (offset, bytes).
OTHER_ARCHIVES = (0, b'Rar!\x1a\x07'), (0, b"7z\xbc\xaf'\x1c"), (0, b'\x1f\x8b'), (0, b'\xfd7zXZ\0'), (0, b'BZh'), (0, b'(\xb5/\xfd'), (2, b'-lh'), (257, b'ustar')
# How a model file starts, after a text file's mark and blanks.
HEADS = b'PMX ', b'glTF', b'{', b'Kaydara FBX Binary', b'; FBX', b'FBXHeaderExtension'
# What a ZIP name without the UTF-8 flag may be written in.
ENCODINGS = 'utf-8', 'gbk', 'cp932'


def likely(encoding, text):
    """Whether text, names read in encoding, looks like names: Japanese read as GBK leaves the characters of GB 2312, and Chinese
    read as Shift-JIS has half-width kana or private-use letters."""
    if encoding == 'cp932':return not re.search('[\uff61-\uff9f\ue000-\uf8ff]', text)
    try:text.encode('gb2312' if encoding == 'gbk' else encoding)
    except UnicodeError:return False
    return True


def plain(text):return unicodedata.normalize('NFC', unicodedata.normalize('NFC', text).casefold())


def folded(name):
    """A name as files are compared: / between folders, NFC, without case. Refuses a name that leads outside."""
    path = name.replace('\\', '/')
    if re.match('[A-Za-z]:', path):raise bad_model('path_drive', name)
    if path.startswith('/'):raise bad_model('path_absolute', name)
    parts = [p for p in path.split('/') if p not in ('', '.')]
    if '..' in parts:raise bad_model('path_parent', name)
    return plain('/'.join(parts))


def hidden(name):return any(p.startswith('.') or p.casefold() == '__macosx' for p in name.replace('\\', '/').split('/') if p not in ('.', '..'))


def linked(path):
    # A Windows junction is no symlink to islink.
    return os.path.islink(path) or os.path.isjunction(path)


class Source:
    """The files of one import. models: the names of the files among them it is about, model files or a mod's .ini; used: the names of the files taken so far."""

    def __init__(self, files, beside=None, wanted=MODELS):
        """files: [(name, a function that opens it)]; beside: the folder in which a lone model file's other files are looked for."""
        if len(files) > MAX_FILES:raise bad_model('too_many_files', len(files))
        self.files, self.beside, self.sizes, self.used, self.listed = {}, beside, {}, [], {}
        for name, opened in files:
            # Of one name a ZIP holds twice the last is the file, as for every tool that unpacks it.
            if (key := folded(name)) in self.files and self.files[key][0] != name:raise bad_model('duplicate_name', name)
            self.files[key] = name, opened
        self.models = sorted(name for name, _ in self.files.values() if name.lower().endswith(wanted))
        if not self.models:raise bad_model('no_model')

    def find(self, name):
        """(the file's own name, a function that opens it), None without such a file."""
        key = folded(posixpath.normpath(name.replace('\\', '/')))
        if key in self.files or self.beside is None:return self.files.get(key)
        if hidden(key):return None
        at = self.beside
        for part in key.split('/'):
            if not at.is_dir():return None
            if at not in self.listed:
                try:entries = list(at.iterdir())
                except OSError as e:raise bad_model('unreadable', at.relative_to(self.beside).as_posix()) from e
                self.listed[at] = {}
                for p in entries:self.listed[at].setdefault(plain(p.name), []).append(p)
            match = [p for p in self.listed[at].get(part, ()) if not linked(p)]
            if len(match) > 1:raise bad_model('duplicate_name', name)
            if not match:return None
            at, = match
        return (at.relative_to(self.beside).as_posix(), lambda: at.open('rb')) if at.is_file() else None

    def holds(self, name):
        try:folded(posixpath.normpath(name.replace('\\', '/')))
        except ValueError:return False
        return self.find(name) is not None

    def near(self, name):
        """name, or else the file so called in a folder next to its own; None without one."""
        if self.holds(name):return name
        folder, own = posixpath.split(posixpath.normpath(name)); up = posixpath.dirname(folder); top = plain(up)+'/' if up else ''
        if self.beside is None:beside = {k[len(top):].split('/')[0] for k in self.files if k.startswith(top)}
        else:beside = {p.name for p in (self.beside/up).iterdir() if plain(own) in map(plain, next(os.walk(p), ((), (), ()))[2])}
        return next((path for b in sorted(beside) if self.holds(path := posixpath.join(up, b, own))), None)

    def named(self, member, *names):
        """The file the model file `member` means by the first of names, the rest other ways to read it: where it says, else the one file so called,
        in the model's folder before others. None without one."""
        own = dict.fromkeys(posixpath.basename(n.replace('\\', '/')) for n in names); near = [pmx.beside(member, n) for n in (*names, *own, *('textures/'+n for n in own))]
        if (found := next((n for n in near if self.holds(n)), None)) is not None:return found
        alike = [(k, file) for k, (file, _) in self.files.items() if k.rsplit('/', 1)[-1] in {plain(n) for n in own}]; folder = plain(posixpath.dirname(member)); mine = [n for n in alike if folder and n[0].startswith(folder+'/')]
        return alike[0][1] if len(alike) == 1 else mine[0][1] if len(mine) == 1 else None

    def file(self, name):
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
    def unreadable(e):raise bad_model('unreadable', Path(e.filename).relative_to(root).as_posix()) from e
    files = []
    for top, dirs, names in os.walk(root, onerror=unreadable):
        dirs[:] = [d for d in dirs if not hidden(d)]
        for name in [*dirs, *(n for n in names if not hidden(n))]:
            path = Path(top)/name
            if linked(path):raise bad_model('link', path.relative_to(root).as_posix())
            if path.is_file():files.append((path.relative_to(root).as_posix(), lambda path=path: path.open('rb')))
            if len(files) > MAX_FILES:raise bad_model('too_many_files', len(files))
    return Source(files)


def archive(path, wanted=MODELS):
    try:z = open_zip(path); items = z.infolist()
    except (zipfile.BadZipFile, ValueError, NotImplementedError, OSError) as e:raise bad_model('archive', path.name) from e
    try:
        if len(items) > MAX_FILES:raise bad_model('too_many_files', len(items))
        for item in items:
            if item.flag_bits & 0x2041:raise bad_model('encrypted', item.filename)
            if stat.S_ISLNK(item.external_attr >> 16):raise bad_model('link', item.filename)
    except BaseException:z.close(); raise
    # zipfile reads a name without the UTF-8 flag as cp437. orig_filename: on Windows it turns the second byte of some cp932 letters into a separator.
    sure = {i: i.filename for i in items if i.flag_bits & 0x800}; raw = {i: i.orig_filename.split('\0')[0].encode('cp437') for i in items if i not in sure}
    # open_zip took the flag off every name, also off those that are UTF-8, where it had to read the ZIP from memory. Some GBK reads as UTF-8 too.
    mixed = dict(sure)
    for item, name in raw.items() if z.filename is None else ():
        with contextlib.suppress(UnicodeError):mixed[item] = name.decode()
    def named(encoding, known):
        """The Source with the names that are not `known` read in `encoding`."""
        names = [(known[i] if i in known else raw[i].decode(encoding), i) for i in items]
        # One ZipFile for every read: each opening reads the whole directory again.
        return Source([(name, functools.partial(z.open, item)) for name, item in names if not name.endswith(('/', '\\')) and not hidden(name)], wanted=wanted)
    found, read, refused = [], [], None
    for known, encoding in itertools.product((mixed, sure) if mixed != sure else (sure,), ENCODINGS if any(not name.isascii() for name in raw.values()) else ENCODINGS[:1]):
        try:found.append(named(encoding, known)); read.append((encoding, known))
        except UnicodeError:continue
        except ValueError as e:refused = refused or e
    try:
        if refused and not found:raise refused
        # Names in none of these encodings are read as zipfile reads them: cp437 has a letter for every byte.
        found = found or [named('cp437', mixed)]
    except ValueError:z.close(); raise
    if len(found) == 1:return found[0]
    # Each model file is read once, by its ZIP entry, and scored in every encoding: one at a time is held.
    models = [{opened.args[0]: own for own, opened in s.files.values() if own.lower().endswith(wanted)} for s in found]; counts = [0]*len(found)
    # An encoding may read an entry's name as hidden or as a folder that another reads as a model.
    for item in dict.fromkeys(item for m in models for item in m):
        owns = [m.get(item) for m in models]
        try:data = found[0].read(next(filter(None, owns)), functools.partial(z.open, item))
        except ValueError:continue
        found[0].sizes.clear()
        for k, s in enumerate(found):counts[k] += owns[k] is not None and matched(s, owns[k], data)
        del data
    best = [(way, s) for way, s, n in zip(read, found, counts) if n == max(counts)]
    return next((s for (encoding, known), s in best if likely(encoding, ''.join(own for own, opened in s.files.values() if opened.args[0] not in known))), best[0][1])


def unpack(path, root):
    """Writes the files of the mod's ZIP `path` under `root`, one at a time."""
    source = archive(path, ('.ini',)); folders = {top.as_posix() for key in source.files for top in PurePosixPath(key).parents}
    for key, (name, opened) in source.files.items():
        if key in folders:raise bad_model('duplicate_name', name)
        parts = [p for p in name.replace('\\', '/').split('/') if p not in ('', '.')]
        # Windows drops the blanks and dots at a name's end, and opens a:b as a stream of a.
        if any(':' in p or not p.strip(' .') for p in parts):raise bad_model('path_parent', name)
        data, target = source.read(name, opened), root.joinpath(*parts)
        try:target.parent.mkdir(parents=True, exist_ok=True); target.write_bytes(data)
        except OSError as e:
            if e.errno not in (errno.EINVAL, errno.ENOENT, errno.ENAMETOOLONG):raise
            raise bad_model('archive_names', name) from e


def matched(source, name, data):
    """How many of the files the model file `name`, of the bytes `data`, names `source` holds."""
    if name.lower().endswith('.pmx'):
        try:textures = pmx.textures(data)
        except ValueError:return 0
        return sum(source.holds(pmx.beside(name, t)) for t in textures)
    # glTF and FBX write their files' names in UTF-8, glTF some as a URI; an ASCII name is the same in every encoding.
    names = {own.rsplit('/', 1)[-1] for own, _ in source.files.values() if not own.lower().endswith(MODELS)}
    return sum(n.encode() in data or quote(n).encode() in data for n in names if not n.isascii())


def open(path):
    path = Path(path)
    if path.is_dir():return folder(path)
    try:
        with path.open('rb') as f:start = f.read(512)
    except OSError as e:raise bad_model('unreadable', path.name) from e
    if start[:4] in (b'PK\3\4', b'PK\5\6'):return archive(path)
    if not start.lstrip(b'\xef\xbb\xbf \t\r\n').startswith(HEADS) and any(start[at:at+len(magic)] == magic for at, magic in OTHER_ARCHIVES):raise bad_model('archive_format', path.name)
    return Source([(path.name, lambda: path.open('rb'))], path.parent)
