#!/usr/bin/env python3
"""Stage gsv.cpp's text sidecar for the app: tools/text_sidecar.py and the frontend/ it imports, at the gsv.cpp commit
lock.json pins, with patches/frontend/*.patch applied, the two nltk zips g2p_en looks for in nltk_data/ and the
upstream licenses in LICENSES/.

Usage: python3 -I voice/gsv/stage_frontend.py <out_dir>   (out_dir must be absent or empty)

The upstream source archive and the nltk zips are cached in .local/cache/gsv-frontend/. Every input is checked against the
lock (the selected upstream files by the sha256 of their path-sorted list of path and sha256, each patch and zip by its
sha256), so the same lock gives the same files. Python standard library only.
"""
import hashlib
import io
import json
from pathlib import Path
import shutil
import sys
import tarfile
import urllib.request

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
LOCK = HERE / 'frontend.lock.json'
GSV_LOCK = HERE / 'lock.json'
PATCHES = HERE / 'patches' / 'frontend'
CACHE = ROOT / '.local' / 'cache' / 'gsv-frontend'

SIDECAR = ('tools/text_sidecar.py', 'frontend/__init__.py', 'frontend/frontend.py', 'frontend/gsv_bert_tokenizer.py')
TEXT = 'frontend/GPT_SoVITS/text/'
# Korean is not shipped; the userdict sources and the English dictionaries are only read when their caches
# (ja_userdic/user.dict, engdict_cache.pickle) are missing.
LEFT_OUT = {TEXT + name for name in ('.gitignore', 'korean.py', 'zh_normalization/README.md', 'ja_userdic/userdict.csv',
                                     'ja_userdic/userdict.md5', 'cmudict.rep', 'cmudict-fast.rep')}
LICENSES = {'LICENSE': 'gsv.cpp-LICENSE', 'THIRD_PARTY_NOTICES.md': 'gsv.cpp-THIRD_PARTY_NOTICES.md',
            'licenses/GPT-SoVITS-LICENSE.txt': 'GPT-SoVITS-LICENSE.txt', 'licenses/G2PW-LICENSE.txt': 'G2PW-LICENSE.txt'}


def sha256(data): return hashlib.sha256(data).hexdigest()


def files_sha256(files):
    """The sha256 of the path-sorted lines '<path>\\t<sha256 of its bytes>\\n' of {path: bytes}."""
    return sha256(''.join(f'{p}\t{sha256(files[p])}\n' for p in sorted(files)).encode())


def fetch(url, dest, want):
    """dest's bytes, downloading url to it first unless it already has sha256 want."""
    if dest.exists() and sha256(dest.read_bytes()) == want:
        return dest.read_bytes()
    dest.parent.mkdir(parents=True, exist_ok=True)
    with urllib.request.urlopen(url, timeout=120) as r:
        data = r.read()
    if sha256(data) != want:
        raise ValueError(f'{url}: sha256 {sha256(data)}, the lock pins {want}')
    part = dest.with_name(dest.name + '.part')
    part.write_bytes(data)
    part.replace(dest)
    return data


def upstream_files(lock):
    """{path: bytes} of the sidecar files and licenses at lock.json's gsv.cpp commit, from the cached source archive."""
    up = lock['upstream']
    commit = json.loads(GSV_LOCK.read_text(encoding='utf-8'))['gsv.cpp']['commit']
    archive = CACHE / f'gsv.cpp-{commit}.tar.gz'
    if not archive.exists():
        archive.parent.mkdir(parents=True, exist_ok=True)
        with urllib.request.urlopen(f'{up["repo"]}/archive/{commit}.tar.gz', timeout=300) as r:
            archive.with_name(archive.name + '.part').write_bytes(r.read())
        archive.with_name(archive.name + '.part').replace(archive)
    prefix = f'gsv.cpp-{commit}/'
    files = {}
    with tarfile.open(archive) as tar:
        for member in tar.getmembers():
            path = member.name[len(prefix):] if member.name.startswith(prefix) else None
            wanted = path in SIDECAR or path in LICENSES or (path or '').startswith(TEXT) and path not in LEFT_OUT
            if wanted and member.isfile():
                files[path] = tar.extractfile(member).read()
            elif wanted and not member.isdir():
                raise ValueError(f'{member.name}: not a regular file')
    if files_sha256(files) != up['files_sha256']:
        raise ValueError(f'{archive}: the selected files hash {files_sha256(files)}, the lock pins {up["files_sha256"]}; '
                         'delete the archive to download it again')
    return files


def apply_patch(files, text, name):
    """Apply the unified diff text to {path: bytes} in place; every hunk must match exactly where it says."""
    lines = text.splitlines(keepends=True)
    i = 0
    while i < len(lines):
        if not lines[i].startswith('--- '):
            i += 1
            continue
        path = lines[i + 1][len('+++ b/'):].rstrip('\n')
        if not lines[i + 1].startswith('+++ b/') or path not in files:
            raise ValueError(f'{name}: no staged file for {lines[i + 1].rstrip()}')
        old = files[path].decode('utf-8').splitlines(keepends=True)
        new, at = [], 0
        i += 2
        while i < len(lines) and lines[i].startswith('@@ '):
            ranges = [(r[1:].split(',') + ['1'])[:2] for r in lines[i].split()[1:3]]
            (start, old_count), (_, new_count) = [(int(a), int(b)) for a, b in ranges]
            i += 1
            hunk = []  # [kind, text]; a '\ No newline at end of file' line ends the text before it
            while old_count + new_count > 0 or i < len(lines) and lines[i].startswith('\\'):
                kind = lines[i][0]
                if kind == '\\':
                    hunk[-1][1] = hunk[-1][1].rstrip('\n')
                else:
                    hunk.append([kind, lines[i][1:]])
                    old_count -= kind in ' -'
                    new_count -= kind in ' +'
                i += 1
            before = [t for k, t in hunk if k in ' -']
            pos = start - 1 if before else start
            if pos < at or old[pos:pos + len(before)] != before:
                raise ValueError(f'{name}: {path} does not match at line {start}')
            new += old[at:pos] + [t for k, t in hunk if k in ' +']
            at = pos + len(before)
        files[path] = ''.join(new + old[at:]).encode('utf-8')


def stage(out_dir, patched=True):
    """Write the sidecar tree into out_dir (absent or empty); patched=False leaves upstream's code as it is."""
    lock = json.loads(LOCK.read_text(encoding='utf-8'))
    out = Path(out_dir)
    if out.exists() and any(out.iterdir()):
        raise ValueError(f'{out} is not empty')
    files = upstream_files(lock)
    for name, want in sorted(lock['patches'].items()) if patched else ():
        data = (PATCHES / name).read_bytes()
        if sha256(data) != want:
            raise ValueError(f'{name}: sha256 {sha256(data)}, the lock pins {want}')
        apply_patch(files, data.decode('utf-8'), name)
    for entry in lock['nltk_data']:
        files['nltk_data/' + entry['path']] = fetch(entry['url'], CACHE / 'nltk' / entry['sha256'], entry['sha256'])
    for source, target in LICENSES.items():
        files['LICENSES/' + target] = files.pop(source)
    for path in sorted(files):
        dest = out / path
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_bytes(files[path])
    return out


if __name__ == '__main__':
    if len(sys.argv) != 2:
        raise SystemExit(__doc__)
    print(json.dumps({'staged': str(stage(sys.argv[1]).resolve())}))
