"""Stage component payloads before signing, then write their manifests."""
import hashlib
import importlib.util
import json
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import subprocess
import sys
import tempfile
import zipfile

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / 'agent/agentd'))
sys.path.append(str(ROOT / 'voice'))
from character_library import container, version_key, write_json
import component_index
from component_manifest import write_component
from engine_build import visual_studios
from harness_runtime import LAYOUT, VOICE_LOCK, lock_hashes, pi_bundle, voice_wheels
from infra.platform import lock_file
from personal.meaning import FOLDERS as MEANING_FOLDERS
from source_fingerprint import CONTENT_PACKAGES, CONTENT_SOURCES, digest

UFBX_LICENSE = ROOT / 'characters/agentic_complex_build/motion_import/native/UFBX-LICENSE'
# The licenses of what the image library is built from, by their names in licenses/.
IMAGE_LICENSES = {'stb_image': ROOT / 'characters/agentic_complex_build/model_import/native/STB-LICENSE',
                  'bc7enc': ROOT / 'characters/agentic_complex_build/model_import/native/BC7ENC-LICENSE'}
RENDERER_SOURCES = ROOT / 'private/renderer'
MESHOPTIMIZER_LICENSE = RENDERER_SOURCES / 'common/third_party/meshoptimizer/LICENSE.md'
# The release's distribution id, agentd port and app version when the packager is given none.
DEFAULT_ID = 'local.agenticcomplex.companion'
DEFAULT_PORT = 48800
DEFAULT_APP_VERSION = '0.3.2'
# Parts of the standalone CPython prefix agentd never loads: bin/python3.12 links no libpython, and nothing imports Tk.
PYTHON_SKIPPED = ('include', 'share', 'lib/pkgconfig', 'lib/libpython3.12.dylib', 'bin/python3-config', 'bin/python3.12-config',
                  *('lib/python3.12/' + name for name in ('site-packages', 'test', 'tkinter', 'idlelib', 'turtledemo', 'ensurepip',
                    'lib2to3', 'pydoc_data', 'config-3.12-darwin', 'lib-dynload/_tkinter.cpython-312-darwin.so')))
# Tcl/Tk libraries in lib/ and the launchers in bin/ of the modules left out; their names carry versions.
PYTHON_SKIPPED_PREFIXES = {'lib': ('tcl', 'tk', 'itcl', 'thread', 'libtcl'), 'bin': ('2to3', 'idle3', 'pip')}
# voice.gsv's sources: lock.json, build.py, stage_frontend.py (the text sidecar) and LICENSES/ (windows/ on Windows only).
GSV = ROOT / 'voice/gsv'
# The built gsv_server per platform and build key; tools/qa/gate_daemon.py links it into each checkout.
GSV_CACHE = ROOT / '.local/cache/gsv-server'
# What voice/gsv/build.py writes on Windows: gsv_server.exe and the ggml DLLs it loads from its own directory.
GSV_WINDOWS_FILES = ('gsv_server.exe', 'ggml.dll', 'ggml-base.dll', 'ggml-cpu.dll', 'ggml-vulkan.dll')
# voice.breeze's sources: lock.json, build.py and LICENSES/ (windows/ on Windows only).
BREEZE = ROOT / 'voice/breeze'
# The built breeze-server per platform and build key; tools/qa/gate_daemon.py links it into each checkout.
BREEZE_CACHE = ROOT / '.local/cache/breeze-server'
# The components the app does not carry and the user installs from the component index: kind (agentd's components/index.py lists
# the kinds an installed app takes), title and description.
DOWNLOADS = {'voice.gsv': ('engine', 'GPT-SoVITS engine', 'Speaks from a character\'s reference clips on this machine.'),
             'props.cardtable': ('weights', 'Card table', 'The table, chairs and cards of the blackjack table.')}
# props.cardtable's version: raise it when the props package file changes, or no installed copy updates.
PROPS_VERSION = '1.3'
# The table's document in the props package and, in the renderers' shared core, the schema they read it by.
TABLE_DOCUMENT = 'interaction/cardtable.json'
TABLE_READER = RENDERER_SOURCES / 'core/include/player_table_station.h'
# What harness.pi requires of agentd, whose pi_runner.mjs runs in it.
PI_BUNDLE = 'endfield-pi-runtime'
# The oldest version of each download the app runs with.
OLDEST_VERSIONS = ROOT / 'protocol/ui-bridge/components.mts'
# The built main process and the preview addon as app/electron/build.mjs writes them on either platform; source maps stay out.
ELECTRON_APP_FILES = ('dist/main.mjs', 'dist/preload.cjs', 'dist/native/preview.node')


def meaning_model(python):
    """The directory of the word table agentd finds memories by meaning with, which python, one with numpy, makes once."""
    subprocess.run([str(python), '-I', '-B', str(ROOT / 'tools/release/meaning_model.py')], check=True)
    return MEANING_FOLDERS[1]


def stage_ui(web_dist, ui_art, target, game_ui=None):
    """Copy ui/ and ui-bridge/ into target and the game UI art `game_ui` into ui/game-ui/."""
    ui = target / 'ui'
    shutil.copytree(web_dist, ui, ignore=shutil.ignore_patterns('*.map'))
    # The packagers take the app icon from the art directory; no page loads it.
    if ui_art: shutil.copytree(ui_art, ui / 'art', ignore=shutil.ignore_patterns('AppIcon*', '.*'))
    if game_ui and Path(game_ui).is_dir(): shutil.copytree(game_ui, ui / 'game-ui')
    elif game_ui: print('no game UI art at ' + str(game_ui) + ': the app ships without the card table art', flush=True)
    (target / 'ui-bridge').mkdir()
    shutil.copy2(ROOT / 'protocol/ui-bridge/routes.json', target / 'ui-bridge/routes.json')


def keep_maps(web_dist, electron_dir, target):
    """The source maps of the pages and of the shell, which the app does not carry, into target: tools/report-server/reports.ts
    reads an error report with them. Their sources are named from the repository's root, wherever this one was built."""
    (target / 'assets').mkdir(parents=True, exist_ok=True)
    root = ROOT.resolve()
    for folder, pattern, into in ((Path(web_dist, 'assets'), '*.js.map', target / 'assets'), (Path(electron_dir, 'dist'), '*.map', target)):
        for path in folder.absolute().glob(pattern):
            document = json.loads(path.read_bytes())
            for i, source in enumerate(document['sources']):
                full = Path(os.path.normpath(path.parent / source))
                if '\0' not in source and full.is_relative_to(root): document['sources'][i] = full.relative_to(root).as_posix()
            (into / path.name).write_text(json.dumps(document), encoding='utf-8')


def interface(schema):
    """A document's schema '<name>/v<version>' as a component provides or requires it: {name: version}."""
    name, _, version = schema.rpartition('/v')
    return {name: version}


def renderer_provides():
    """The table format this checkout's renderers read, which props.cardtable requires."""
    # A public checkout has no renderer sources.
    if not TABLE_READER.is_file(): return {}
    found = re.search(r'PC_TABLE_SCHEMA "([^"]+)"', TABLE_READER.read_text(encoding='utf-8'))
    if not found: raise ValueError(f'card_table_schema_missing: no PC_TABLE_SCHEMA in {TABLE_READER}')
    return interface(found[1])


def oldest():
    """{id: version}: the oldest copies the app runs with, OLDEST of OLDEST_VERSIONS."""
    text = OLDEST_VERSIONS.read_text(encoding='utf-8')
    names = dict(re.findall(r"^export const (\w+) = '([^']+)';", text, re.M))
    table = re.search(r'^export const OLDEST\b[^=]*= \{(.*?)\};', text, re.M | re.S)
    items = [item.strip() for item in table[1].split(',') if item.strip()] if table else [None]
    found = [item and re.fullmatch(r"(?:\[(\w+)\]|'([^']+)'): '([\d.]+)'", item) for item in items]
    if not all(found) or any(item[1] and item[1] not in names for item in found):
        raise ValueError(f'oldest_versions_unreadable: OLDEST in {OLDEST_VERSIONS}')
    return {names[item[1]] if item[1] else item[2]: item[3] for item in found}


def accepts(components):
    """Which downloads the app with this components directory runs: what it meets their `requires` with, and the oldest versions."""
    return dict(provides=component_index.agentd_index.provided(Path(components)), oldest=oldest())


def accepted(doc, app):
    """Whether the app with these accepts() runs the index entry doc, as the shell's offerOf and agentd's Index.installable have it."""
    return component_index.agentd_index.meets(doc['requires'], app['provides']) \
        and version_key(doc['version']) >= version_key(app['oldest'].get(doc['id'], '0'))


def stage_props(props, payload):
    """Copy the card table's props package `props` into payload as cardtable.acchar and return its arguments for
    write_component; None, with a line said, when that file is not there."""
    if not Path(props).is_file():
        print('no props package at ' + str(props) + ': the release has no card table props', flush=True)
        return None
    Path(payload).mkdir(parents=True)
    shutil.copy2(props, Path(payload) / 'cardtable.acchar')
    return dict(id='props.cardtable', version=PROPS_VERSION, entrypoints={'package': 'cardtable.acchar'}, provides={},
                requires=interface(json.loads(container.Package(props).read(TABLE_DOCUMENT))['schema']))


def stage_agentd(service):
    """Copy the files git tracks in agent/agentd (no tests or caches) into service."""
    service.mkdir(parents=True)
    tracked = subprocess.check_output(['git', 'ls-files', '-z', '--', 'agent/agentd'], cwd=ROOT, text=True, encoding='utf-8', errors='replace').split('\0')[:-1]
    for name in sorted(tracked):
        path = ROOT / name
        relative = path.relative_to(ROOT / 'agent/agentd')
        if any(p in ('tests', '__pycache__') for p in relative.parts): continue
        if path.suffix not in ('.py', '.json', '.txt', '.md', '.mjs', '.lock', '.npz'): continue
        target = service / relative; target.parent.mkdir(parents=True, exist_ok=True); shutil.copy2(path, target)
    return service


def stage_mocap(target):
    """The mocap service's code, which agentd runs with the Python of the component service.mocap (mocap/installed.py)."""
    target.mkdir(parents=True)
    for path in sorted((ROOT / 'mocap').glob('*.py')):
        if not path.name.startswith('setup_'): shutil.copy2(path, target / path.name)


def stage_motion(target):
    """The motion service's code, which agentd runs with the Python of the component service.motion (motion/installed.py)."""
    target.mkdir(parents=True)
    for path in sorted((ROOT / 'motion').glob('*.py')):
        if not path.name.startswith(('setup_', 'bench', 'eval_')): shutil.copy2(path, target / path.name)


def stage_docs(docs_target):
    """Copy offline product docs (docs/manual/, docs/guides/, docs/product.md, docs/troubleshooting.md) into docs_target."""
    docs_target.mkdir(parents=True, exist_ok=True)
    for subdir in ('manual', 'guides'):
        source = ROOT / 'docs' / subdir
        if not source.is_dir():
            continue
        for path in sorted(source.rglob('*')):
            if path.is_file() and path.suffix in ('.md', '.json'):
                target = docs_target / subdir / path.relative_to(source)
                target.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(path, target)
    for filename in ('product.md', 'product.en.md', 'troubleshooting.md', 'troubleshooting.en.md'):
        source = ROOT / 'docs' / filename
        if source.is_file():
            shutil.copy2(source, docs_target / filename)
    return docs_target


def stage_content(content, game_materials=None):
    """Copy the importers and the game material table `game_materials` into content; its caller supplies the import roots."""
    content.mkdir(parents=True)
    (content / '__init__.py').write_text('"""VMD importer shipped in the app; the caller provides its import roots."""\n', encoding='utf-8')
    for relative in CONTENT_SOURCES:
        shutil.copy2(ROOT / relative, content / Path(relative).name)
    for package in CONTENT_PACKAGES:
        target = content / Path(package).name; target.mkdir(parents=True)
        for path in sorted((ROOT / package).iterdir()):
            if path.is_file() and path.suffix in ('.py', '.json'): shutil.copy2(path, target / path.name)
    # What the importer of a model without a base character gives it: its motions and its voice.
    for name in ('own_motions', 'own_voice'):
        (content / 'model_import' / name).mkdir()
        for path in sorted((ROOT / 'characters/agentic_complex_build/model_import' / name).iterdir()):
            if path.suffix in ('.npz', '.wav', '.json') or path.name == 'LICENSE': shutil.copy2(path, content / 'model_import' / name / path.name)
    if game_materials: shutil.copy2(game_materials, content / 'game-materials.json')
    return content


def python_version(executable):
    return subprocess.check_output([str(executable), '-I', '-B', '-c', 'import platform; print(platform.python_version())'],
                                   text=True, encoding='utf-8', errors='replace').strip()


# Parts of the locked packages no code of the app loads, as globs below each prepared site, for every platform and for one.
# onnxruntime's extension module holds the runtime itself; jieba reads its .p tables under Jython; build, src and example come
# with cn2an's wheel; cryptography needs only cffi's extension module.
SITE_UNUSED = {
    'python-site': {
        'all': ('cffi', 'pycparser', 'docx/templates/default-docx-template', 'lxml/html/_difflib.*', 'lxml/html/diff.*',
                'lxml/isoschematron', 'lxml/objectify.*', 'lxml/sax.*', 'numpy/f2py', 'pydantic/v1'),
        'windows-x64': ('pythonwin', 'PyWin32.chm', 'win32comext', 'win32/Demos', 'win32/test', 'win32com/test', 'win32com/demos',
                        'win32com/HTML', 'adodbapi', 'isapi')},
    'voice-site': {
        'all': ('build', 'src', 'example', 'jieba/analyse', 'jieba/lac_small', 'jieba/finalseg/*.p', 'jieba/posseg/*.p',
                'nltk/app', 'nltk/draw', 'nltk/test', 'onnxruntime/quantization', 'onnxruntime/tools', 'onnxruntime/transformers',
                'opencc/clib/bin', 'pyopenjtalk/htsvoice'),
        'macos-arm64': ('onnxruntime/capi/libonnxruntime.*.dylib',),
        'windows-x64': ('onnxruntime/capi/onnxruntime.dll',)}}
# Type stubs, what a C or Cython build reads, and dist-info files neither an import nor importlib.metadata reads.
SITE_UNUSED_FILES = ('*.pyi', 'py.typed', '*.c', '*.h', '*.hpp', '*.pyx', '*.pxd', '*.pxi', '*.a', '*.lib',
                     'RECORD', 'INSTALLER', 'REQUESTED', 'WHEEL')
# Precompile the pure Python startup dependencies. certifi reads its certificate file from disk.
START_PACKAGES = ('anyio', 'h11', 'httpcore', 'httpx', 'idna', 'urllib3')

# Standard library left out of python312.zip: getpath finds the prefix by os.py, and venv copies the scripts beside its __file__.
STDLIB_UNZIPPED = ('os.py', 'venv')
# The runtime runs with -B and cannot write __pycache__ into the signed app, so without these every start compiles agentd
# and what it imports again. Unchecked hash: the build's file dates do not survive signing and installing.
COMPILE_TREE = ('import pathlib, py_compile, sys\n'
                'root = pathlib.Path(sys.argv[1])\n'
                'for name in sys.argv[2:]:\n'
                '    for source in (root / name).rglob("*.py"):\n'
                '        py_compile.compile(str(source), dfile=source.relative_to(root).as_posix(), doraise=True,\n'
                '                           invalidation_mode=py_compile.PycInvalidationMode.UNCHECKED_HASH)\n')


def remove_empty_directories(root):
    for directory in sorted((path for path in root.rglob('*') if path.is_dir()), reverse=True):
        if not any(directory.iterdir()): directory.rmdir()


def write_python_zip(archive, root, files, bytecode=zipfile.ZIP_DEFLATED):
    """zipimport looks for .pyc beside .py."""
    with zipfile.ZipFile(archive, 'x') as packed:
        for path in sorted(files):
            name, method = path, zipfile.ZIP_DEFLATED
            if path.suffix == '.pyc':
                name, method = Path(importlib.util.source_from_cache(path)).with_suffix('.pyc'), bytecode
            packed.writestr(zipfile.ZipInfo(name.relative_to(root).as_posix()), path.read_bytes(), method)


def zip_stdlib(python, stdlib, archive):
    """Move the .py files under stdlib, less _sysconfigdata_*.py and STDLIB_UNZIPPED, into archive as the .pyc the interpreter
    python compiles from each. Runs before site-packages is copied in; extension modules are no .py files."""
    sources = [p.relative_to(stdlib) for p in stdlib.rglob('*.py')]
    with tempfile.TemporaryDirectory(prefix='.stdlib-', dir=archive.parent) as temporary:
        temporary = Path(temporary)
        for relative in sources:
            if relative.parts[0] in STDLIB_UNZIPPED or relative.parts[0].startswith('_sysconfigdata_'): continue
            (temporary / relative).parent.mkdir(parents=True, exist_ok=True)
            (stdlib / relative).rename(temporary / relative)
        compile_tree(python, temporary)
        write_python_zip(archive, temporary, temporary.rglob('*.pyc'))
    remove_empty_directories(stdlib)


def compile_tree(python, root, packages=('.',)):
    subprocess.check_call([str(python), '-I', '-B', '-c', COMPILE_TREE, str(root), *packages])


def stage_site(prepared_site, site, platform):
    """Copy prepared_site, one of SITE_UNUSED, into site without its unused parts, test suites and SITE_UNUSED_FILES."""
    # pip --target puts console-script launchers in bin/; they name the build host's python by absolute path.
    skip = {prepared_site: {'bin'}}
    ignore = shutil.ignore_patterns('__pycache__', '*.pyc', 'tests', *SITE_UNUSED_FILES)
    unused = SITE_UNUSED[prepared_site.name]
    for pattern in unused['all'] + unused.get(platform, ()):
        found = [p for p in prepared_site.glob(pattern) if not ignore(p.parent, [p.name])]
        # A new version of the package moved it.
        if not found: raise ValueError(f'site_unused_path_missing: {pattern} in {prepared_site}')
        for path in found: skip.setdefault(path.parent, set()).add(path.name)
    shutil.copytree(prepared_site, site, symlinks=True, ignore=lambda directory, names:
                    ignore(directory, names) | skip.get(Path(directory), set()))
    remove_empty_directories(site)


def stage_libraries(python, stdlib, prepared_site, platform):
    zip_stdlib(python, stdlib, stdlib.parent / 'python312.zip')
    site = stdlib / 'site-packages'
    stage_site(prepared_site, site, platform)
    compile_tree(python, site, (*START_PACKAGES, 'certifi'))
    # Keep source for inspect, and let the installer alone compress the bytecode read on every start.
    packages = [path for path in site.iterdir() if path.name in START_PACKAGES]
    files = (p for folder in packages for p in folder.rglob('*') if p.is_file())
    write_python_zip(site / 'startup.zip', site, files, zipfile.ZIP_STORED)
    (site / 'startup.pth').write_text('startup.zip\n', encoding='utf-8')
    for folder in packages: shutil.rmtree(folder)


def stage_runtime_python(stage, *, python, prepared_site):
    """Stage the stripped CPython prefix with its standard library in lib/python312.zip, and locked site-packages."""
    python = python.resolve()
    version = python_version(python / 'bin/python3')
    runtime = stage / 'runtime.python/payload'
    skipped = {python / relative for relative in PYTHON_SKIPPED}
    # __pycache__: the build host's own runs compiled it, and each .pyc names its source by the host's path.
    shutil.copytree(python, runtime, symlinks=True, ignore=lambda directory, names: [
        name for name in names if Path(directory, name) in skipped or name == '__pycache__'
        or name.startswith(PYTHON_SKIPPED_PREFIXES.get(Path(directory).relative_to(python).as_posix(), ()))])
    # The installer rewrote the build prefixes to its install path; /install is the prefix python-build-standalone builds with.
    for sysconfig in (runtime / 'lib/python3.12').glob('_sysconfigdata_*.py'):
        sysconfig.write_text(sysconfig.read_text(encoding='utf-8').replace(str(python), '/install'), encoding='utf-8')
    stage_libraries(python / 'bin/python3', runtime / 'lib/python3.12', prepared_site, 'macos-arm64')
    wrapper = runtime / 'bin/agentic-complex-python'
    wrapper.write_text('#!/bin/sh\nexec "$(dirname "$0")/python3" -I -B "$@"\n', encoding='utf-8'); wrapper.chmod(0o755)
    return dict(id='runtime.python', version=version, entrypoints={'python': 'bin/agentic-complex-python'},
                provides={}, requires={})


# Base prefix parts a relocated python.exe does not run from; Scripts' launchers name the build host's python.exe by path.
# The Lib/ packages are ones agentd never imports, Tk's among them.
WINDOWS_PYTHON_SKIPPED = ('Doc', 'include', 'libs', 'Scripts', 'Tools', 'Lib/site-packages', 'Lib/test',
                          'Lib/ensurepip', 'Lib/venv', 'Lib/pydoc_data', 'Lib/lib2to3', 'tcl', 'Lib/tkinter', 'Lib/idlelib',
                          'Lib/turtledemo', 'DLLs/_tkinter.pyd', 'DLLs/tcl86t.dll', 'DLLs/tk86t.dll')


def stage_runtime_python_windows(stage, *, python, prepared_site):
    """runtime.python from a Windows CPython base prefix: python.exe at the payload root and the locked site in
    Lib/site-packages, where site reads pywin32.pth; no wrapper, the shell passes -I -B itself."""
    python = python.resolve()
    version = python_version(python / 'python.exe')
    skipped = {python / relative for relative in WINDOWS_PYTHON_SKIPPED}
    runtime = stage / 'runtime.python/payload'
    shutil.copytree(python, runtime, ignore=lambda directory, names: [
        name for name in names if name == '__pycache__' or name.endswith('.pyc') or Path(directory, name) in skipped])
    stage_libraries(python / 'python.exe', runtime / 'Lib', prepared_site, 'windows-x64')
    return dict(id='runtime.python', version=version, entrypoints={'python': 'python.exe'}, provides={}, requires={})


def cached_build(source, cache, engine, platform, files):
    """The directory holding files as source/build.py builds them on this system, kept in cache under the sha256 of
    source/lock.json, of the script, of voice/engine_build.py and of source/patches/*.patch: it runs again only when one of
    them changes."""
    script = source / 'build.py'
    def key():
        inputs = [source / 'lock.json', script, ROOT / 'voice/engine_build.py', *sorted((source / 'patches').glob('*.patch'))]
        return hashlib.sha256(b''.join(hashlib.sha256(path.read_bytes()).digest() for path in inputs)).hexdigest()
    cache.mkdir(parents=True, exist_ok=True)
    # The scripts share one work directory, which each run empties first.
    with open(cache / '.build.lock', 'ab') as lock, tempfile.TemporaryDirectory(prefix='.build-', dir=cache) as temporary:
        lock_file(lock)
        before = key()
        built = cache / (platform + '-' + before[:16])
        if all((built / name).is_file() for name in files): return built
        done = subprocess.run([sys.executable, '-I', str(script), temporary])
        if done.returncode:
            raise ValueError(f'voice_{engine}_build_failed: {script} exited {done.returncode}; its output is above')
        if key() != before:
            raise ValueError(f'voice_{engine}_inputs_changed: {source} changed during the build; build again')
        built.mkdir(exist_ok=True)
        for name in files: os.replace(Path(temporary) / name, built / name)
    return built


def gsv_server_macos():
    return cached_build(GSV, GSV_CACHE, 'gsv', 'macos-arm64', ('gsv_server',)) / 'gsv_server'


def gsv_server_windows():
    """The directory of gsv_server.exe and its ggml DLLs."""
    return cached_build(GSV, GSV_CACHE, 'gsv', 'windows-x64', GSV_WINDOWS_FILES)


def breeze_server_macos():
    return cached_build(BREEZE, BREEZE_CACHE, 'breeze', 'macos-arm64', ('breeze-server',)) / 'breeze-server'


def breeze_server_windows():
    return cached_build(BREEZE, BREEZE_CACHE, 'breeze', 'windows-x64', ('breeze-server.exe',)) / 'breeze-server.exe'


def vc_runtime(pin, engine):
    """{file name: path} of the VC++ runtime DLLs pin (voice/<engine>/lock.json's vc_runtime) names, from the x64 redist
    directory of its MSVC version in a Visual Studio vswhere lists; each must have its pinned sha256."""
    redist = next((path for path in (studio / 'VC/Redist/MSVC' / pin['redist'] / 'x64' for studio in visual_studios('-all'))
                   if path.is_dir()), None)
    if redist is None:
        raise ValueError(f'voice_{engine}_vc_runtime_missing: ' + pin['redist'] + f', the MSVC redist voice/{engine}/lock.json '
                         'pins, is in no Visual Studio vswhere.exe lists')
    found = {}
    for relative, sha256 in pin['files'].items():
        path = redist / relative
        if not path.is_file() or digest(path) != sha256: raise ValueError(f'voice_{engine}_vc_runtime_mismatch: ' + str(path))
        found[PurePosixPath(relative).name] = path
    return found


def stage_text_frontend(target):
    """voice/gsv/stage_frontend.py's text sidecar in target: tools/text_sidecar.py, the frontend/ it imports and LICENSES/."""
    script = GSV / 'stage_frontend.py'
    if not script.is_file():
        raise ValueError(f'voice_gsv_frontend_missing: {script} stages the text sidecar the app speaks with')
    subprocess.run([sys.executable, '-I', str(script), str(target)], check=True)


def gsv_inputs():
    """The sha256 of what voice.gsv is built from: voice/gsv/lock.json less its version and this digest, the locks of the text
    front end and its packages, and what stage_site leaves out of them."""
    read = lambda path: json.loads(path.read_text(encoding='utf-8'))
    lock = {name: value for name, value in read(GSV / 'lock.json').items() if name not in ('version', 'inputs')}
    return hashlib.sha256(json.dumps(
        [lock, read(GSV / 'frontend.lock.json'), (ROOT / VOICE_LOCK).read_text(encoding='utf-8'), voice_wheels(),
         SITE_UNUSED['voice-site']],
        sort_keys=True).encode()).hexdigest()


def stage_gsv(payload, platform, prepared, python):
    """voice.gsv in payload: gsv_server in bin/ (on Windows the exe built from source and its ggml DLLs, with the VC++ runtime
    beside them), the text sidecar runtime.python runs in text-frontend/, its own packages from prepared's voice-site in
    text-frontend/site/, compiled by python, and the licenses in LICENSES/; return its arguments for write_component."""
    payload = Path(payload); payload.mkdir(parents=True)
    lock = json.loads((GSV / 'lock.json').read_text(encoding='utf-8'))
    # An installed app is offered the new build only under a greater version.
    if lock['inputs'] != (inputs := gsv_inputs()):
        raise ValueError(f'voice_gsv_version_unchanged: what voice.gsv is built from changed; raise version in {GSV / "lock.json"} '
                         f'and set its inputs to {inputs}')
    stage_text_frontend(payload / 'text-frontend')
    stage_site(prepared / 'voice-site', payload / 'text-frontend/site', platform)
    compile_tree(python, payload / 'text-frontend/site')
    binaries = payload / 'bin'; binaries.mkdir()
    licenses = [path for path in sorted((GSV / 'LICENSES').iterdir()) if path.is_file()]
    if platform == 'windows-x64':
        built = gsv_server_windows()
        for name in GSV_WINDOWS_FILES: shutil.copy2(built / name, binaries / name)
        for name, path in vc_runtime(lock['vc_runtime'], 'gsv').items(): shutil.copy2(path, binaries / name)
        licenses += sorted((GSV / 'LICENSES/windows').iterdir())
        server = 'bin/gsv_server.exe'
    else:
        shutil.copy2(gsv_server_macos(), binaries / 'gsv_server')
        server = 'bin/gsv_server'
    (payload / 'LICENSES').mkdir()
    for path in licenses: shutil.copy2(path, payload / 'LICENSES' / path.name)
    # Its compiled packages run on any CPython of one minor version; publish_github.py refuses another under the same version.
    return dict(id='voice.gsv', version=lock['version'],
                entrypoints={'server': server, 'sidecar': 'text-frontend/tools/text_sidecar.py'},
                provides={}, requires={'runtime.python': python_version(python).rpartition('.')[0]})


def stage_breeze(payload, platform, version):
    """voice.breeze in payload: breeze-server in bin/ (on Windows the exe built from source, with the VC++ runtime beside it)
    and the licenses in LICENSES/, no model (the user downloads or imports one through agentd's model routes); return its arguments for write_component.
    version is the app's build version: voice/breeze pins source commits, not a release."""
    payload = Path(payload); binaries = payload / 'bin'; binaries.mkdir(parents=True)
    licenses = [path for path in sorted((BREEZE / 'LICENSES').iterdir()) if path.is_file()]
    if platform == 'windows-x64':
        shutil.copy2(breeze_server_windows(), binaries / 'breeze-server.exe')
        lock = json.loads((BREEZE / 'lock.json').read_text(encoding='utf-8'))
        for name, path in vc_runtime(lock['vc_runtime'], 'breeze').items(): shutil.copy2(path, binaries / name)
        licenses += sorted((BREEZE / 'LICENSES/windows').iterdir())
        server = 'bin/breeze-server.exe'
    else:
        shutil.copy2(breeze_server_macos(), binaries / 'breeze-server')
        server = 'bin/breeze-server'
    (payload / 'LICENSES').mkdir()
    for path in licenses: shutil.copy2(path, payload / 'LICENSES' / path.name)
    return dict(id='voice.breeze', version=version, entrypoints={'server': server}, provides={}, requires={})


# Per component platform: the harness runtime's platform, runtime.python's staging, the fbx-tool file name, the music-decode
# file name (macOS decodes music with its own afconvert) and the image library's file name.
PLATFORMS = {'macos-arm64': ('darwin-arm64', stage_runtime_python, 'fbx-tool', None, 'libimage-decode.dylib'),
             'windows-x64': ('win32-x64', stage_runtime_python_windows, 'fbx-tool.exe', 'music-decode.exe', 'image-decode.dll')}


def stage_components(stage, *, python, harness_runtime, web_dist, ui_art,
                     build_version, fbx_tool, image_lib, music_tool=None, platform='macos-arm64', game_ui=None,
                     props=None, game_materials=None):
    """Fill a new empty stage with payloads and return the arguments for write_component of the app's components
    and of the DOWNLOADS; fbx_tool, image_lib and Windows' music_tool
    are what motion_import/native's build script builds, props the card table's props package file."""
    stage, python, prepared = map(Path, (stage, python, harness_runtime))
    prepared = prepared.resolve()
    harness_platform, stage_python, fbx_name, music_name, image_name = PLATFORMS[platform]
    manifest = json.loads((prepared / 'manifest.json').read_text(encoding='utf-8'))
    if manifest['locks'] != lock_hashes(): raise ValueError('harness_runtime_locks_stale')
    bundle = pi_bundle(manifest['locks'])
    component = stage_python(stage, python=python, prepared_site=prepared / 'python-site')
    components = [component]
    pi = stage / 'harness.pi/payload'
    node = LAYOUT[harness_platform]['node']
    (pi / node).parent.mkdir(parents=True)
    shutil.copy2(prepared / node, pi / node)
    shutil.copytree(prepared / 'licenses', pi / 'licenses')
    shutil.copy2(prepared / 'node/LICENSE', pi / 'licenses/Node-LICENSE')
    shutil.copytree(prepared / 'pi-runtime', pi / 'pi-runtime', symlinks=True)
    components.append(dict(id='harness.pi', version=f"{manifest['pi_version']}.{bundle}", entrypoints={'node': node},
                           provides={}, requires={PI_BUNDLE: bundle}))
    downloads = [stage_gsv(stage / 'voice.gsv/payload', platform, prepared,
                           stage / 'runtime.python/payload' / component['entrypoints']['python'])]
    service = stage / 'agentd/payload'
    stage_agentd(service / 'agentd')
    stage_docs(service / 'agentd/docs')
    stage_mocap(service / 'services/mocap')
    stage_motion(service / 'services/motion')
    runtime_python = stage / 'runtime.python/payload' / component['entrypoints']['python']
    compile_tree(runtime_python, service / 'agentd')
    stage_content(service / 'content', game_materials)
    shutil.copytree(meaning_model(runtime_python), service / MEANING_FOLDERS[0].name)
    (service / 'tools').mkdir(); shutil.copy2(fbx_tool, service / 'tools' / fbx_name)
    (service / 'licenses').mkdir(); shutil.copy2(UFBX_LICENSE, service / 'licenses/ufbx')
    # Windows' music-decode uses only Media Foundation, so no license comes with it.
    if music_name: shutil.copy2(music_tool, service / 'tools' / music_name)
    shutil.copy2(image_lib, service / 'tools' / image_name)
    for name, path in IMAGE_LICENSES.items(): shutil.copy2(path, service / 'licenses' / name)
    # A public checkout has no renderer sources, so no meshoptimizer to license.
    if RENDERER_SOURCES.is_dir(): shutil.copy2(MESHOPTIMIZER_LICENSE, service / 'licenses/meshoptimizer')
    components.append(dict(id='agentd', version=build_version,
        entrypoints={'server': 'agentd/server.py', 'hook_forwarder': 'agentd/codex_hook_forward.py',
                     'character_tool': 'agentd/character_tool.py', 'motion_tool': 'agentd/motion_tool.py',
                     'install_hooks': 'agentd/tools/install_hooks.py',
                     'fbx_tool': 'tools/' + fbx_name, 'image_lib': 'tools/' + image_name,
                     **({'music_tool': 'tools/' + music_name} if music_name else {})},
        provides={PI_BUNDLE: bundle}, requires={}))
    components.append(stage_breeze(stage / 'voice.breeze/payload', platform, build_version))
    stage_ui(web_dist, ui_art, stage / 'web-ui/payload', game_ui)
    components.append(dict(id='web-ui', version=build_version, entrypoints={'index': 'ui/main.html'},
                           provides={}, requires={}))
    if props and (component := stage_props(props, stage / 'props.cardtable/payload')): downloads.append(component)
    return components, downloads


def stage_electron_app(app, electron_dir, sdk_files, product_name, app_version):
    """Copy ELECTRON_APP_FILES, sdk_files and the tray icons from the built electron_dir into the host's resources app and write its
    package.json."""
    source = json.loads((Path(electron_dir) / 'package.json').read_text(encoding='utf-8'))
    if source['main'] not in ELECTRON_APP_FILES: raise ValueError('electron_main_not_built: ' + source['main'])
    for relative in ELECTRON_APP_FILES + sdk_files:
        (app / relative).parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(Path(electron_dir) / relative, app / relative)
    shutil.copytree(Path(electron_dir) / 'tray', app / 'tray')
    write_json(app / 'package.json', dict(name=source['name'], productName=product_name, version=app_version,
                                          private=True, type=source['type'], main=source['main']))


def place_components(stage, components, resources, build_version, renderer, platform='macos-arm64'):
    """Move each staged component into resources/components, on the same volume, and write there the component.json of the host
    and, with renderer, the renderer, whose files have fixed places in the app."""
    target = Path(resources) / 'components'; target.mkdir()
    for component in components: os.replace(Path(stage) / component['id'], target / component['id'])
    for id, provides in [('host', {}), *([('renderer', renderer_provides())] if renderer else [])]:
        (target / id).mkdir()
        write_json(target / id / 'component.json', dict(id=id, version=build_version, platform=platform, provides=provides))


def write_manifests(stage, components, platform='macos-arm64'):
    """Check the entrypoints and write each component.json, with the payload's bytes after signing; return the ids and versions."""
    references = []
    for component in components:
        payload = (Path(stage) / component['id'] / 'payload').resolve()
        for relative in component['entrypoints'].values():
            path = (payload / relative).resolve()
            if not path.is_relative_to(payload) or not path.is_file():
                raise ValueError('component_entry_missing_or_escaping: ' + component['id'] + ': ' + relative)
        manifest = write_component(payload, **component, platform=platform)
        references.append({key: manifest[key] for key in ('id', 'version')})
    return references


def write_downloads(stage, components, out, platform='macos-arm64'):
    """Write the archives and the index entries of the staged and signed DOWNLOADS components to out; return the entries."""
    write_manifests(stage, components, platform)
    return [component_index.write_archive(Path(stage) / component['id'], out, *DOWNLOADS[component['id']]) for component in components]


def distribution(build_version):
    """The app's Resources/distribution.json, as app/electron/src/main/packaged.ts reads it."""
    return dict(schema='endfield-distribution/v3', id=DEFAULT_ID, layout='portable', port=DEFAULT_PORT,
                buildVersion=build_version)
