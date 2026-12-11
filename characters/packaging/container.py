"""The character package file: one zip whose entries are all stored uncompressed, each entry's data starting on a 16-byte boundary.

Readers map or seek the file and slice an entry by its offset; nothing is extracted. This module writes packages and reads them
for Python.
"""
from pathlib import Path
import re
import shutil
import struct
import zipfile

ALIGN = 16
# Android zipalign's extra field id; its payload is the alignment (u16) and zero padding.
ALIGN_EXTRA = 0xD935
MAX_NAME = 120
SEGMENT = re.compile(r'[A-Za-z0-9._-]+')
LOCAL_HEADER = struct.Struct('<4s5H3I2H')
# The names of a mesh's vertex streams by Unity source_channel in its entry names.
CHANNELS = {0: 'position', 1: 'normal', 2: 'tangent', 3: 'color', **{4+i: 'uv%d' % i for i in range(8)}, 12: 'blendweight', 13: 'blendindices'}


class BadPackage(ValueError):
    pass


def name_ok(name):
    """'/'-separated segments of [A-Za-z0-9._-], none of them '.' or '..', at most MAX_NAME characters."""
    return len(name) <= MAX_NAME and all(SEGMENT.fullmatch(s) and s not in ('.', '..') for s in name.split('/'))


def segment(value):
    """A readable value as one entry name segment: each run of characters outside [A-Za-z0-9._-] one '_', no '_' at either end, no
    leading '.', no '..'."""
    text = re.sub(r'\.{2,}', '.', re.sub(r'[^A-Za-z0-9._-]+', '_', str(value or '')).strip('_')).lstrip('.')
    return text or 'unnamed'


def write(path, entries):
    """Write `entries` (name -> bytes or a Path to copy) to `path` in name order. The caller places the file atomically."""
    folded = {}
    for name in entries:
        if not name_ok(name): raise BadPackage('entry name not allowed: %r' % name)
        if folded.setdefault(name.casefold(), name) != name: raise BadPackage('entry names differ only in case: %r, %r' % (folded[name.casefold()], name))
    with open(path, 'wb') as out, zipfile.ZipFile(out, 'w', zipfile.ZIP_STORED, allowZip64=False) as z:
        for name in sorted(entries):
            data = entries[name]
            info = zipfile.ZipInfo(name, (1980, 1, 1, 0, 0, 0))
            info.create_system = 3  # Unix on every platform (zipfile's default is the writer's), so the bytes do not depend on it
            info.file_size = len(data) if isinstance(data, (bytes, bytearray, memoryview)) else Path(data).stat().st_size
            # Local header (30) + name + this extra (6 + pad) puts the data on an ALIGN boundary.
            pad = -(out.tell() + 30 + len(name) + 6) % ALIGN
            info.extra = struct.pack('<3H', ALIGN_EXTRA, 2 + pad, ALIGN) + bytes(pad)
            with z.open(info, 'w') as w:
                if isinstance(data, (bytes, bytearray, memoryview)): w.write(data)
                else:
                    with open(data, 'rb') as f: shutil.copyfileobj(f, w, 1 << 20)


class Package:
    """An open package file: its entry index, read by seeking. Holds no file handle between reads, so the file can be replaced or deleted."""

    def __init__(self, path):
        self.path = Path(path)
        size = self.path.stat().st_size
        try:
            with zipfile.ZipFile(self.path) as z: infos = z.infolist()
        except zipfile.BadZipFile as e: raise BadPackage('%s: %s' % (self.path.name, e)) from None
        self.entries = {}
        with open(self.path, 'rb') as f:
            for i in infos:
                if i.is_dir(): continue
                if not name_ok(i.filename): raise BadPackage('entry name not allowed: %r' % i.filename)
                if i.compress_type != zipfile.ZIP_STORED or i.flag_bits & 1: raise BadPackage('entry is compressed or encrypted: %s' % i.filename)
                f.seek(i.header_offset)
                head = f.read(LOCAL_HEADER.size)
                if len(head) < LOCAL_HEADER.size or head[:4] != b'PK\x03\x04': raise BadPackage('broken local header: %s' % i.filename)
                fields = LOCAL_HEADER.unpack(head)
                start = i.header_offset + LOCAL_HEADER.size + fields[-2] + fields[-1]
                if start + i.file_size > size: raise BadPackage('entry runs past the end of the file: %s' % i.filename)
                self.entries[i.filename] = (start, i.file_size)

    def __contains__(self, name):
        return name in self.entries

    def names(self, prefix=''):
        """Entry names under `prefix` (a directory name ending in '/', or '' for all), sorted."""
        return sorted(n for n in self.entries if n.startswith(prefix))

    def read(self, name):
        start, size = self.entries[name]
        with open(self.path, 'rb') as f:
            f.seek(start)
            return f.read(size)
