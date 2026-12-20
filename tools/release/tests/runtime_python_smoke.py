"""Staging and import smoke for a prepared runtime.python payload."""

import hashlib
from importlib import metadata
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT / 'tools/release'))
import build_components
from harness_runtime import LOCKS, lock_hashes, normalized, python_pins

PROBE = '''
import importlib, json, socket, sys
from pathlib import Path
# g2p_en's import asks nltk to download data the runtime does not carry; nltk reports the refusal and the import goes on.
def refuse(*args, **kwargs): raise OSError('runtime.python smoke: no network')
socket.socket.connect = socket.create_connection = socket.getaddrinfo = refuse
runtime = Path(sys.argv[1]).resolve()
assert sys.flags.isolated and Path(sys.prefix).resolve() == runtime
assert all(p and Path(p).resolve().is_relative_to(runtime) for p in sys.path), sys.path
# The standard library loads its compiled code from the zip.
assert Path(json.__file__).resolve() == runtime / 'lib/python312.zip/json/__init__.pyc', json.__file__
names = json.loads(sys.argv[2])
for name in names:
    try:
        module = importlib.import_module(name)
        paths = [module.__file__] if getattr(module, '__file__', None) else list(module.__path__)
        assert paths and all(Path(p).resolve().is_relative_to(runtime) for p in paths), paths
    except Exception as exc:
        raise SystemExit(f'{name}: {type(exc).__name__}: {exc}')
assert all(p and Path(p).resolve().is_relative_to(runtime) for p in sys.path), sys.path
print('runtime.python imports: ' + ', '.join(names))
'''


@unittest.skipUnless((ROOT / '.git').exists(), 'finds the main checkout through git')
class RuntimePythonSmokeTests(unittest.TestCase):
    def test_standalone_imports(self):
        main = Path(subprocess.check_output(['git', 'rev-parse', '--path-format=absolute', '--git-common-dir'],
                                           cwd=ROOT, text=True, encoding='utf-8', errors='replace').strip()).parent
        python = main / 'agent/.venv/bin/python'
        if not python.exists():
            self.skipTest('No agent/.venv in ' + str(main))
        if not (main / '.local').is_dir():
            self.skipTest('No .local release inputs in ' + str(main))
        key = hashlib.sha256(json.dumps(lock_hashes(), sort_keys=True).encode()).hexdigest()[:16]
        prepared = main / '.local/cache/personal-agent-runtime' / key
        if not prepared.is_dir():
            # The main checkout's runtimes are prepared from its own locks.
            changed = [name for name in LOCKS
                       if not (main / name).is_file() or (main / name).read_bytes() != (ROOT / name).read_bytes()]
            if changed:
                self.fail(f'lock input changed: {", ".join(changed)}; the release runtime for this key ({key}) is not built')
        for path in (python, prepared / 'manifest.json', prepared / 'python-site'):
            self.assertTrue(path.exists(), 'Missing release input: ' + str(path))
        runtime = Path(subprocess.check_output([str(python), '-I', '-B', '-c',
            'import sys; print(sys.base_prefix)'], text=True, encoding='utf-8', errors='replace').strip())
        self.assertTrue((runtime / 'bin/python3').is_file(), 'Missing release input: ' + str(runtime / 'bin/python3'))
        pins = python_pins()
        distributions = {normalized(dist.metadata['Name']): dist
                         for dist in metadata.distributions(path=[str(prepared / 'python-site')])}
        modules = set()
        # Read the locked wheel RECORDs, never the staged copy being tested.
        for name, dist in sorted(distributions.items()):
            self.assertTrue(dist.files, 'Missing release input RECORD: ' + name)
            names = {p.parts[0].split('.')[0] for p in dist.files if p.suffix in ('.py', '.so')}
            # split-lang ships a top-level tests package, which strip_python_site removes with every tests directory.
            names = {name for name in names if name.isidentifier() and name != 'tests'}
            self.assertTrue(names, 'No import modules in release input: ' + name)
            modules.update(names)
        with tempfile.TemporaryDirectory(prefix='runtime-python-smoke-') as temporary:
            stage = Path(temporary)
            component = build_components.stage_runtime_python(stage, python=runtime,
                prepared_site=prepared / 'python-site', pins=pins)
            self.assertEqual({p.name for p in stage.iterdir()}, {'runtime.python'})
            payload = stage / component['id'] / 'payload'
            run = subprocess.run([str(payload / component['entrypoints']['python']), '-I', '-c', PROBE,
                                  str(payload), json.dumps(sorted(modules))],
                                 cwd=stage, capture_output=True, text=True, timeout=30, encoding='utf-8', errors='replace')
            self.assertEqual(run.returncode, 0, run.stdout + run.stderr)
            print(run.stdout.strip())


if __name__ == '__main__': unittest.main()
