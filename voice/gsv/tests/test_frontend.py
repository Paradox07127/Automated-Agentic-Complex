"""The staged text sidecar (stage_frontend.py) runs offline from a read-only tree, as agentd starts it, and gives upstream's
phones.

The sidecar runs on this python with a voice-frontend python-site: GSV_FRONTEND_SITE, else a prepared runtime under
.local/cache/personal-agent-runtime/ built from the current requirements-voice-frontend.lock (skipped when neither exists).
Its data comes from GSV_BASE_DIR, else .local/cache/gsv-base/, whose frontend files of agentd's base manifest are downloaded
(sha256 checked) when missing. Every socket the sidecar opens to anything but the loopback fails and is logged.

The reference is upstream's unpatched code from the same staged selection (no userdict.csv, so upstream loads the shipped
user.dict instead of rebuilding the same bytes), given what its environment lacks without touching its code: jieba as
jieba_fast, and NLTK_DATA holding the two zips g2p_en checks for.
"""
import hashlib
import json
import os
from pathlib import Path
import shutil
import stat
import subprocess
import sys
import tarfile
import tempfile
import time
import unittest
import urllib.request

REPO = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(REPO / 'voice' / 'gsv'))
import stage_frontend  # noqa: E402

VOICE_LOCK = 'app/packaging/requirements-voice-frontend.lock'
BLOCKED = 'SIDECAR-NETWORK-BLOCKED'
SENTENCES = {'zh': ('今天的巡检路线已经整理好了，我们出发吧。', 'zh'),
             'ja': ('こんにちは、今日はいい天気ですね。', 'ja'),
             'ja-userdict': ('ａｃｃｏｒｄ', 'ja'),
             'en': ('The quick brown fox jumps over the lazy dog.', 'en'),
             'mixed': ('我今天用 Python 写了一个小工具。', 'zh')}
# A zh text with English and the Chinese text before its English; the segmenter alone takes 下载完成， for Japanese.
MIXED_ZH = ('下载完成，文件在桌面上，名字叫 report_final_v2.pdf。', '下载完成，文件在桌面上，名字叫 ')
# Runs before text_sidecar.py: puts the site first, fails and logs every non-loopback socket, optionally aliases jieba_fast.
BOOT = r'''
import runpy, site, socket, sys
_site, _script, _alias = sys.argv[1:4]
sys.path.insert(0, _site)
site.addsitedir(_site)
_LOCAL = ('127.0.0.1', '::1', 'localhost')
def _check(host):
    host = host.decode() if isinstance(host, bytes) else host
    if host not in _LOCAL:
        print('%s %s' % ('SIDECAR-NETWORK-BLOCKED', host), file=sys.stderr, flush=True)
        raise OSError('network blocked: %s' % host)
_getaddrinfo = socket.getaddrinfo
def _guarded_getaddrinfo(host, *args, **kwargs):
    _check(host)
    return _getaddrinfo(host, *args, **kwargs)
class _GuardedSocket(socket.socket):
    def connect(self, address):
        if self.family in (socket.AF_INET, socket.AF_INET6):
            _check(address[0])
        return super().connect(address)
    def connect_ex(self, address):
        if self.family in (socket.AF_INET, socket.AF_INET6):
            _check(address[0])
        return super().connect_ex(address)
socket.getaddrinfo = _guarded_getaddrinfo
socket.socket = _GuardedSocket
if _alias == 'alias-jieba-fast':
    import jieba, jieba.posseg
    sys.modules['jieba_fast'] = jieba
    sys.modules['jieba_fast.posseg'] = jieba.posseg
sys.argv = [_script] + sys.argv[4:]
runpy.run_path(_script, run_name='__main__')
'''


def sha256_file(path):
    h = hashlib.sha256()
    with open(path, 'rb') as f:
        for block in iter(lambda: f.read(1 << 22), b''):
            h.update(block)
    return h.hexdigest()


def tree_digest(root):
    return stage_frontend.files_sha256({p.relative_to(root).as_posix(): p.read_bytes()
                                        for p in sorted(Path(root).rglob('*')) if p.is_file()})


def frontend_site():
    if os.environ.get('GSV_FRONTEND_SITE'):
        return Path(os.environ['GSV_FRONTEND_SITE'])
    want = sha256_file(REPO / VOICE_LOCK)
    for manifest in sorted((REPO / '.local' / 'cache' / 'personal-agent-runtime').glob('*/manifest.json')):
        if json.loads(manifest.read_text(encoding='utf-8')).get('locks', {}).get(VOICE_LOCK) == want:
            return manifest.parent / 'python-site'
    return None


def frontend_base():
    """The base model directory with the sidecar's files of agentd's manifest, downloaded and unpacked when missing."""
    base = Path(os.environ.get('GSV_BASE_DIR') or REPO / '.local' / 'cache' / 'gsv-base')
    manifest = json.loads((REPO / 'agent' / 'agentd' / 'voice' / 'gsv_base_manifest.json').read_text(encoding='utf-8'))
    for f in manifest['files']:
        if not f['name'].startswith('frontend/'):
            continue
        dest = base / f['name']
        if not dest.exists() or dest.stat().st_size != f['bytes']:
            dest.parent.mkdir(parents=True, exist_ok=True)
            part = dest.with_name(dest.name + '.part')
            with urllib.request.urlopen(f['url'], timeout=300) as r, open(part, 'wb') as out:
                shutil.copyfileobj(r, out, 1 << 22)
            if sha256_file(part) != f['sha256']:
                raise AssertionError(f'{f["url"]}: sha256 differs from the manifest')
            part.replace(dest)
        if f.get('unpack') and not (base / f['unpack']).is_dir():
            tmp = base / '.unpacking'
            shutil.rmtree(tmp, ignore_errors=True)
            with tarfile.open(dest) as tar:
                tar.extractall(tmp, filter='data')
            (top,) = tmp.iterdir()
            top.replace(base / f['unpack'])
            tmp.rmdir()
    return base


def sidecar_env(base, tmp, nltk_data):
    if os.name == 'nt':
        keep = ('SystemRoot', 'SYSTEMDRIVE', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'PATHEXT', 'COMSPEC')
        env = {k: os.environ[k] for k in keep if k in os.environ}
        root = os.environ.get('SystemRoot', r'C:\Windows')
        env.update(PATH=';'.join((root + r'\System32', root, root + r'\System32\Wbem')), TEMP=str(tmp), TMP=str(tmp))
    else:
        env = {'PATH': '/usr/bin:/bin:/usr/sbin:/sbin', 'TMPDIR': str(tmp)}
    front = base / 'frontend'
    return {**env, 'GSV_G2PW_MODEL': str(front / 'g2pw'), 'GSV_BERT_DIR': str(front / 'bert_tokenizer'),
            'NLTK_DATA': str(nltk_data), 'GSV_FAST_LANGDETECT': str(front / 'fast_langdetect'),
            'OPEN_JTALK_DICT_DIR': str(front / 'open_jtalk_dic_utf_8-1.11')}


def free_port():
    import socket
    with socket.socket() as s:
        s.bind(('127.0.0.1', 0))
        return s.getsockname()[1]


class Sidecar:
    """text_sidecar.py of a staged tree, run as gsv_cpp_proc.py runs it (-I -B -X utf8, cwd a work directory)."""

    def __init__(self, tree, site, env, work, alias=False):
        self.port = free_port()
        self.log = work / 'sidecar.out'
        work.mkdir(parents=True, exist_ok=True)
        with open(self.log, 'wb') as out:
            self.proc = subprocess.Popen(
                [sys.executable, '-I', '-B', '-X', 'utf8', '-c', BOOT, str(site), str(tree / 'tools' / 'text_sidecar.py'),
                 'alias-jieba-fast' if alias else 'no-alias', '--host', '127.0.0.1', '--port', str(self.port),
                 '--parent-pid', str(os.getpid())],
                stdin=subprocess.DEVNULL, stdout=out, stderr=subprocess.STDOUT, env=env, cwd=work)

    def output(self):
        return self.log.read_text(encoding='utf-8', errors='replace')

    def request(self, path, body=None, timeout=10):
        req = urllib.request.Request(f'http://127.0.0.1:{self.port}{path}', method='POST' if body else 'GET',
                                     data=json.dumps(body).encode() if body else None,
                                     headers={'Content-Type': 'application/json'})
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return json.loads(r.read())

    def wait_ready(self, limit=240):
        """/health once it answers ready; fails as soon as the sidecar exits or logs a traceback."""
        end = time.monotonic() + limit
        while time.monotonic() < end:
            if self.proc.poll() is not None or 'Traceback (most recent call last)' in self.output():
                break
            try:
                health = self.request('/health', timeout=2)
                if health.get('ready') is True:
                    return health
            except OSError:
                pass
            time.sleep(0.5)
        raise AssertionError('sidecar not ready:\n' + self.output()[-4000:])

    def g2p(self, text, lang):
        out = self.request('/g2p', {'text': text, 'lang': lang}, timeout=180)
        return {k: v for k, v in out.items() if k not in ('ms', 'cached')}

    def stop(self):
        if self.proc.poll() is None:
            self.proc.terminate()
            try:
                self.proc.wait(15)
            except subprocess.TimeoutExpired:
                self.proc.kill()
                self.proc.wait(15)


def set_writable(root, writable):
    for path in [*Path(root).rglob('*'), Path(root)]:
        mode = path.stat().st_mode
        if path.is_dir() and os.name != 'nt':
            os.chmod(path, mode | stat.S_IWUSR if writable else mode & ~(stat.S_IWUSR | stat.S_IWGRP | stat.S_IWOTH))
        elif path.is_file():
            os.chmod(path, mode | stat.S_IWUSR if writable else mode & ~(stat.S_IWUSR | stat.S_IWGRP | stat.S_IWOTH))


class StageTest(unittest.TestCase):
    def test_same_lock_gives_the_same_tree(self):
        with tempfile.TemporaryDirectory() as tmp:
            first, second = stage_frontend.stage(Path(tmp) / 'a'), stage_frontend.stage(Path(tmp) / 'b')
            self.assertEqual(tree_digest(first), tree_digest(second))
            names = {p.relative_to(first).as_posix() for p in first.rglob('*') if p.is_file()}
            self.assertNotIn('frontend/GPT_SoVITS/text/korean.py', names)
            self.assertTrue({'tools/text_sidecar.py', 'frontend/frontend.py', 'nltk_data/corpora/cmudict.zip',
                             'nltk_data/taggers/averaged_perceptron_tagger.zip', 'LICENSES/gsv.cpp-LICENSE',
                             'LICENSES/GPT-SoVITS-LICENSE.txt', 'LICENSES/G2PW-LICENSE.txt'} <= names)


class OfflineSidecarTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        site = frontend_site()
        if site is None:
            raise unittest.SkipTest(f'no python-site with {VOICE_LOCK}; set GSV_FRONTEND_SITE or prepare the runtime')
        base = frontend_base()
        cls.tmp = Path(tempfile.mkdtemp())
        cls.addClassCleanup(shutil.rmtree, cls.tmp, ignore_errors=True)
        # The product directory has a space; a user name can be non-ASCII.
        cls.tree = stage_frontend.stage(cls.tmp / 'Agentic Complex 测试' / 'text-frontend')
        cls.digest = tree_digest(cls.tree)
        set_writable(cls.tree, False)
        cls.addClassCleanup(set_writable, cls.tree, True)
        (cls.tmp / 'tmp').mkdir()
        cls.sidecar = Sidecar(cls.tree, site, sidecar_env(base, cls.tmp / 'tmp', base / 'nltk_data'), cls.tmp / 'work')
        cls.addClassCleanup(cls.sidecar.stop)
        cls.health = cls.sidecar.wait_ready()
        cls.out = {name: cls.sidecar.g2p(*sentence) for name, sentence in SENTENCES.items()}
        cls.mixed_zh = [cls.sidecar.g2p(text, 'zh') for text in MIXED_ZH]
        cls.sidecar.stop()

        reference = stage_frontend.stage(cls.tmp / 'upstream' / 'text-frontend', patched=False)
        nltk = shutil.copytree(base / 'nltk_data', cls.tmp / 'upstream' / 'nltk_data')
        shutil.copytree(cls.tree / 'nltk_data', nltk, dirs_exist_ok=True)
        (cls.tmp / 'upstream' / 'tmp').mkdir()
        cls.upstream = Sidecar(reference, site, sidecar_env(base, cls.tmp / 'upstream' / 'tmp', nltk),
                               cls.tmp / 'upstream' / 'work', alias=True)
        cls.addClassCleanup(cls.upstream.stop)
        cls.upstream.wait_ready()
        cls.upstream_out = {name: cls.upstream.g2p(*sentence) for name, sentence in SENTENCES.items()}
        cls.upstream.stop()

    def test_health_is_ready(self):
        self.assertIs(self.health['ok'], True)
        self.assertIs(self.health['ready'], True)

    def test_every_language_gives_phones(self):
        for name, out in self.out.items():
            with self.subTest(name):
                self.assertTrue(out['phones'], out)
                self.assertEqual(len(out['word2ph']) and sum(out['word2ph']), len(out['phones']))
        self.assertTrue(self.out['zh']['bert_ids'])
        self.assertTrue(self.out['mixed']['bert_segs'])

    def test_japanese_user_dictionary_is_loaded(self):
        # It reads ａｃｃｏｒｄ アコード; pyopenjtalk alone spells it letter by letter (about 30 phones).
        self.assertLess(len(self.out['ja-userdict']['phones']), 12)

    def test_phones_equal_upstream(self):
        for name in SENTENCES:
            with self.subTest(name):
                self.assertEqual(self.out[name], self.upstream_out[name])

    def test_zh_reads_everything_but_english_as_chinese(self):
        # As upstream GPT-SoVITS's zh mode: one Chinese segment with BERT, then the English one.
        whole, chinese = self.mixed_zh
        self.assertEqual(whole['phones'][:len(chinese['phones'])], chinese['phones'])
        self.assertGreater(len(whole['phones']), len(chinese['phones']))
        self.assertEqual([s['ids'] for s in whole['bert_segs']], [chinese['bert_ids']])

    def test_no_network_attempt(self):
        self.assertNotIn(BLOCKED, self.sidecar.output())
        self.assertNotIn(BLOCKED, self.upstream.output())

    def test_nothing_written_into_the_tree(self):
        self.assertEqual(tree_digest(self.tree), self.digest)


if __name__ == '__main__':
    unittest.main()
