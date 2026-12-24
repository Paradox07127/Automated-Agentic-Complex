"""Staging and import smoke for a prepared runtime.python payload."""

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
from harness_runtime import SITES, runtime_directory

PROBE = '''
import importlib, json, socket, sys
from pathlib import Path
# g2p_en's import asks nltk to download data the runtime does not carry; nltk reports the refusal and the import goes on.
def refuse(*args, **kwargs): raise OSError('runtime.python smoke: no network')
socket.socket.connect = socket.create_connection = socket.getaddrinfo = refuse
runtime, site = (Path(arg).resolve() for arg in sys.argv[1:3])
assert sys.flags.isolated and Path(sys.prefix).resolve() == runtime
assert all(p and Path(p).resolve().is_relative_to(runtime) for p in sys.path), sys.path
# The standard library loads its compiled code from the zip.
assert Path(json.__file__).resolve() == runtime / 'lib/python312.zip/json/__init__.pyc', json.__file__
# The packages only the voice text frontend needs must not be needed by the others.
shared, voice = json.loads(sys.argv[3])
for name in shared + voice:
    if name == voice[0]: sys.path.append(str(site))
    try:
        module = importlib.import_module(name)
        paths = [module.__file__] if getattr(module, '__file__', None) else list(module.__path__)
        assert paths and all(Path(p).resolve().is_relative_to(runtime if name in shared else site) for p in paths), paths
    except Exception as exc:
        raise SystemExit(f'{name}: {type(exc).__name__}: {exc}')
print('runtime.python imports: ' + ', '.join(shared) + '; voice.gsv: ' + ', '.join(voice))
'''


@unittest.skipUnless((ROOT / '.local').is_dir(), 'a public checkout has no prepared runtime')
class RuntimePythonSmokeTests(unittest.TestCase):
    def test_standalone_imports(self):
        prepared = runtime_directory(ROOT / '.local/cache/personal-agent-runtime')
        self.assertTrue(prepared.is_dir(), 'Prepare the runtime of these locks: tools/release/harness_runtime.py')
        runtime = Path(sys.base_prefix)
        modules = {}
        # Read the locked wheel RECORDs, never the staged copy being tested.
        for site in SITES:
            names = {p.parts[0].split('.')[0] for dist in metadata.distributions(path=[str(prepared / site)])
                     for p in dist.files if p.suffix in ('.py', '.so')}
            # split-lang ships a top-level tests package, which stage_site removes with every tests directory.
            modules[site] = sorted(name for name in names - {'tests', *build_components.SITE_UNUSED[site]['all']} if name.isidentifier())
            self.assertTrue(modules[site], 'No import modules in release input: ' + site)
        with tempfile.TemporaryDirectory(prefix='runtime-python-smoke-') as temporary:
            stage = Path(temporary)
            component = build_components.stage_runtime_python(stage, python=runtime,
                prepared_site=prepared / 'python-site')
            self.assertEqual({p.name for p in stage.iterdir()}, {'runtime.python'})
            payload = stage / component['id'] / 'payload'
            build_components.stage_site(prepared / 'voice-site', stage / 'site', 'macos-arm64')
            run = subprocess.run([str(payload / component['entrypoints']['python']), '-I', '-c', PROBE,
                                  str(payload), str(stage / 'site'), json.dumps(list(modules.values()))],
                                 cwd=stage, capture_output=True, text=True, timeout=60, encoding='utf-8', errors='replace')
            self.assertEqual(run.returncode, 0, run.stdout + run.stderr)
            print(run.stdout.strip())


if __name__ == '__main__': unittest.main()
