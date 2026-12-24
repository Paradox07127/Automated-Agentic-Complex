"""The character package file: one zip whose entries are all stored uncompressed, each entry's data starting on a 16-byte boundary.

Readers map or seek the file and take an entry by its offset; nothing is extracted. This module writes packages and reads them
for Python.
"""
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import re
import shutil
import struct
import zipfile
import zlib

ALIGN = 16
# Android zipalign's extra field id; its payload is the alignment (u16) and zero padding.
ALIGN_EXTRA = 0xD935
MAX_NAME = 120
SEGMENT = re.compile(r'[A-Za-z0-9._-]+')
LOCAL_HEADER = struct.Struct('<4s5H3I2H')
CENTRAL_HEADER = struct.Struct('<4s6H3I5H2I')
END_RECORD = struct.Struct('<4s4H2IH')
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


def compressed_keys(data):
    """The clip keys `data` (agentic_complex_build/keys_v2.py) with their payload packed by codec 1; other data as it is."""
    if not isinstance(data, (bytes, bytearray, memoryview)): data = Path(data).read_bytes()
    if data[:12] != b'EFKEY002' + bytes(4): return data
    start = 40 + 16*int.from_bytes(data[24:28], 'little'); payload = data[start:]; whole = len(payload)//4*4
    if not payload: return data
    planes = b''.join(payload[k:whole:4] for k in range(4)) + payload[whole:]
    return b'EFKEY002' + (1).to_bytes(4, 'little') + data[12:start] + zlib.compress(planes, 6)


def write(path, entries):
    """Write `entries` (name -> bytes or a Path to copy) to `path` in name order, clip keys compressed. The caller places the file atomically."""
    folded = {}
    for name in entries:
        if not name_ok(name): raise BadPackage('entry name not allowed: %r' % name)
        if folded.setdefault(name.casefold(), name) != name: raise BadPackage('entry names differ only in case: %r, %r' % (folded[name.casefold()], name))
    keys = [name for name in entries if name.endswith('.keys')]
    with ThreadPoolExecutor() as pool: entries = {**entries, **dict(zip(keys, pool.map(compressed_keys, [entries[name] for name in keys])))}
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
        with open(self.path, 'rb') as f:
            size = f.seek(0, 2)
            f.seek(max(0, size - END_RECORD.size - 0xFFFF))
            tail = f.read()
            at = tail.rfind(b'PK\x05\x06')
            if at < 0 or at + END_RECORD.size > len(tail): raise BadPackage('%s: no end of central directory' % self.path.name)
            _, disk, cd_disk, here, count, cd_size, cd_offset, _ = END_RECORD.unpack_from(tail, at)
            if disk or cd_disk or here != count or cd_offset + cd_size > size: raise BadPackage('%s: broken central directory' % self.path.name)
            f.seek(cd_offset)
            cd = f.read(cd_size)
        # name -> (data start, size). The start follows from the central directory's name and extra lengths, which write()
        # makes the same as the local header's; span() checks them against the local header at `_headers[name]`.
        self.entries, self._headers = {}, {}
        p = 0
        for _ in range(count):
            if p + CENTRAL_HEADER.size > len(cd): raise BadPackage('%s: broken central directory' % self.path.name)
            sig, _, _, flags, method, _, _, _, packed, file_size, name_len, extra_len, comment_len, _, _, _, header = CENTRAL_HEADER.unpack_from(cd, p)
            name = cd[p + CENTRAL_HEADER.size:p + CENTRAL_HEADER.size + name_len].decode('utf-8', 'replace')
            p += CENTRAL_HEADER.size + name_len + extra_len + comment_len
            if sig != b'PK\x01\x02' or p > len(cd): raise BadPackage('%s: broken central directory' % self.path.name)
            if name.endswith('/'): continue
            if not name_ok(name): raise BadPackage('entry name not allowed: %r' % name)
            if method != zipfile.ZIP_STORED or flags & 1 or packed != file_size: raise BadPackage('entry is compressed or encrypted: %s' % name)
            start = header + LOCAL_HEADER.size + name_len + extra_len
            if start + file_size > size: raise BadPackage('entry runs past the end of the file: %s' % name)
            self.entries[name] = (start, file_size)
            self._headers[name] = header

    def __contains__(self, name):
        return name in self.entries

    def names(self, prefix=''):
        """Entry names under `prefix` (a directory name ending in '/', or '' for all), sorted."""
        return sorted(n for n in self.entries if n.startswith(prefix))

    def span(self, name, f):
        """(data start, size) of entry `name` in `f`, the open package file, once its local header puts the data there too."""
        (start, size), header = self.entries[name], self._headers[name]
        f.seek(header)
        local = f.read(LOCAL_HEADER.size)
        if len(local) < LOCAL_HEADER.size or local[:4] != b'PK\x03\x04' or \
                header + LOCAL_HEADER.size + sum(LOCAL_HEADER.unpack(local)[-2:]) != start:
            raise BadPackage('broken local header: %s' % name)
        return start, size

    def read(self, name):
        # Not mapped: a slice of a mapping faults page by page, 60 times slower on a busy Mac.
        with open(self.path, 'rb') as f:
            start, size = self.span(name, f)
            f.seek(start)
            return f.read(size)
