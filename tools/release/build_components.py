"""Stage component payloads before signing, then write their C11 manifests."""
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import shutil
import subprocess
import sys
import tempfile
import zipfile

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / 'agent/agentd'))
from character_library import write_json
import component_index
import component_manifest
from harness_runtime import LAYOUT
from infra.platform import lock_file
from source_fingerprint import BROWSER_HOST_FILES, CONTENT_PACKAGES, CONTENT_SOURCES, digest

UFBX_LICENSE = ROOT / 'characters/agentic_complex_build/motion_import/native/UFBX-LICENSE'
LZFSE_LICENSE = ROOT / 'characters/agentic_complex_build/motion_import/native/lzfse/LICENSE'
# The licenses of what the image library is built from, by their names in licenses/.
IMAGE_LICENSES = {'stb_image': ROOT / 'characters/agentic_complex_build/model_import/native/STB-LICENSE',
                  'bc7enc': ROOT / 'characters/agentic_complex_build/model_import/native/BC7ENC-LICENSE'}
RENDERER_SOURCES = ROOT / 'private/renderer'
MESHOPTIMIZER_LICENSE = RENDERER_SOURCES / 'common/third_party/meshoptimizer/LICENSE.md'
# The release's distribution id, agentd port and app version when the packager is given none.
DEFAULT_ID = 'local.agenticcomplex.companion'
DEFAULT_PORT = 48800
DEFAULT_APP_VERSION = '0.2.0'
# native_bundle.py's own repo-root import path; the staged copy imports resource_store from agentd.
NATIVE_BUNDLE_ROOT = "sys.path.insert(0,str(pathlib.Path(__file__).resolve().parents[2]/'agent/agentd'))\n"
# Parts of the standalone CPython prefix agentd never loads: bin/python3.12 links no libpython, and nothing imports Tk.
PYTHON_SKIPPED = ('include', 'share', 'lib/pkgconfig', 'lib/libpython3.12.dylib', 'bin/python3-config', 'bin/python3.12-config',
                  *('lib/python3.12/' + name for name in ('site-packages', 'test', 'tkinter', 'idlelib', 'turtledemo', 'ensurepip',
                    'lib2to3', 'pydoc_data', 'config-3.12-darwin', 'lib-dynload/_tkinter.cpython-312-darwin.so')))
# Tcl/Tk libraries in lib/ and the launchers in bin/ of the modules left out; their names carry versions.
PYTHON_SKIPPED_PREFIXES = {'lib': ('tcl', 'tk', 'itcl', 'thread', 'libtcl'), 'bin': ('2to3', 'idle3', 'pip')}
# voice.gsv's sources: lock.json, build_mac.sh, build_windows.py, stage_frontend.py (the text sidecar) and LICENSES/
# (windows/ on Windows only).
GSV = ROOT / 'voice/gsv'
# The built gsv_server per platform and build key; tools/qa/gate_daemon.py links it into each checkout.
GSV_CACHE = ROOT / '.local/cache/gsv-server'
# What voice/gsv/build_windows.py writes: gsv_server.exe and the ggml DLLs it loads from its own directory.
GSV_WINDOWS_FILES = ('gsv_server.exe', 'ggml.dll', 'ggml-base.dll', 'ggml-cpu.dll', 'ggml-vulkan.dll')
# voice.breeze's sources: lock.json, build_mac.sh, build_windows.py and LICENSES/ (windows/ on Windows only).
BREEZE = ROOT / 'voice/breeze'
# The built breeze-server per platform and build key; tools/qa/gate_daemon.py links it into each checkout.
BREEZE_CACHE = ROOT / '.local/cache/breeze-server'
# The components the app does not carry and the user installs from the component index: kind (agentd's components/index.py lists
# the kinds an installed app takes), title and description.
DOWNLOADS = {'harness.pi': ('runtime', 'Pi', 'The built-in AI engine: Pi and the Node that runs it.'),
             'voice.gsv': ('engine', 'GPT-SoVITS engine', 'Speaks from a character\'s reference clips on this machine.'),
             'props.cardtable': ('weights', 'Card table', 'The table, chairs and cards of the blackjack table.')}
# props.cardtable's version: raise it when the props package file changes, or no installed copy updates.
PROPS_VERSION = '1.0'
# The built main process and the preview addon as app/electron/build.mjs writes them on either platform; source maps stay out.
ELECTRON_APP_FILES = ('dist/main.mjs', 'dist/preload.cjs', 'dist/native/preview.node')


def copy_ui_art(source, target):
    """Copy the files art-manifest.json lists but UI_ART_SKIPPED; web pages load them from ui/art/."""
    files = {entry['file'] for entry in json.loads((source / 'art-manifest.json').read_text(encoding='utf-8'))['files']}
    for file in files:
        # Only a relative path with no symlink on the way.
        if (not file or PurePosixPath(file).is_absolute() or '\\' in file or ':' in file
                or (source.resolve() / file).resolve() != source.resolve() / file):
            raise ValueError('UI art file outside its directory: ' + file)
    for file in files - set(UI_ART_SKIPPED):
        (target / file).parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(source / file, target / file)


def stage_ui(web_dist, ui_art, target, game_ui=None):
    """Copy ui/ and ui-bridge/ into target and the game UI art `game_ui` into ui/game-ui/."""
    ui = target / 'ui'
    shutil.copytree(web_dist, ui)
    if ui_art: copy_ui_art(ui_art, ui / 'art')
    if game_ui and Path(game_ui).is_dir(): shutil.copytree(game_ui, ui / 'game-ui')
    elif game_ui: print('no game UI art at ' + str(game_ui) + ': the app ships without the card table art', flush=True)
    (target / 'ui-bridge').mkdir()
    shutil.copy2(ROOT / 'protocol/ui-bridge/routes.json', target / 'ui-bridge/routes.json')


def stage_props(props, payload):
    """Copy the card table's props package `props` into payload as cardtable.acchar and return its arguments for
    write_component; None, with a line said, when that file is not there."""
    if not Path(props).is_file():
        print('no props package at ' + str(props) + ': the release has no card table props', flush=True)
        return None
    Path(payload).mkdir(parents=True)
    shutil.copy2(props, Path(payload) / 'cardtable.acchar')
    return dict(id='props.cardtable', version=PROPS_VERSION, entrypoints={'package': 'cardtable.acchar'}, provides={}, requires={})


def stage_agentd(service):
    """Copy the files git tracks in agent/agentd (no tests or caches) into service."""
    service.mkdir(parents=True)
    tracked = subprocess.check_output(['git', 'ls-files', '-z', '--', 'agent/agentd'], cwd=ROOT, text=True, encoding='utf-8', errors='replace').split('\0')[:-1]
    for name in sorted(tracked):
        path = ROOT / name
        relative = path.relative_to(ROOT / 'agent/agentd')
        if any(p in ('tests', '__pycache__') for p in relative.parts): continue
        if path.suffix not in ('.py', '.json', '.txt', '.md', '.mjs', '.lock'): continue
        target = service / relative; target.parent.mkdir(parents=True, exist_ok=True); shutil.copy2(path, target)
    return service


def stage_mocap(target):
    """The mocap service's code, which agentd runs with the Python of the component service.mocap (mocap/installed.py)."""
    target.mkdir(parents=True)
    for path in sorted((ROOT / 'mocap').glob('*.py')):
        if not path.name.startswith('setup_'): shutil.copy2(path, target / path.name)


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


def stage_content(content):
    """Copy the importers into content; its caller supplies the import roots."""
    content.mkdir(parents=True)
    (content / '__init__.py').write_text('"""VMD importer shipped in the app; the caller provides its import roots."""\n', encoding='utf-8')
    for relative in CONTENT_SOURCES:
        text = (ROOT / relative).read_text(encoding='utf-8')
        if Path(relative).name == 'native_bundle.py':
            if text.count(NATIVE_BUNDLE_ROOT) != 1: raise ValueError('native_bundle.py no longer has its repo-root import line')
            text = text.replace(NATIVE_BUNDLE_ROOT, '')
        (content / Path(relative).name).write_text(text, encoding='utf-8')
    for package in CONTENT_PACKAGES:
        target = content / Path(package).name; target.mkdir(parents=True)
        for path in sorted((ROOT / package).iterdir()):
            if path.is_file() and path.suffix in ('.py', '.json'): shutil.copy2(path, target / path.name)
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
# The packages agentd imports at its start: only these ship their bytecode in runtime.python. The others load on demand,
# where compiling them takes under 0.3 s.
START_PACKAGES = ('anyio', 'certifi', 'h11', 'httpcore', 'httpx', 'idna', 'urllib3')

# Standard library left out of python312.zip: getpath finds the prefix by os.py, and venv copies the scripts beside its __file__.
STDLIB_UNZIPPED = ('os.py', 'venv')
# Each .pyc names its source by its path in the zip, not the build host's.
COMPILE_STDLIB = ('import pathlib, py_compile, sys\n'
                  'root = pathlib.Path(sys.argv[1])\n'
                  'for source in root.rglob("*.py"):\n'
                  '    py_compile.compile(str(source), str(source.with_suffix(".pyc")), source.relative_to(root).as_posix(),\n'
                  '                       doraise=True, invalidation_mode=py_compile.PycInvalidationMode.UNCHECKED_HASH)\n')
# The runtime runs with -B and cannot write __pycache__ into the signed app, so without these every start compiles agentd
# and what it imports again. Unchecked hash: the build's file dates do not survive signing and installing.
COMPILE_TREE = ('import importlib.util, pathlib, py_compile, sys\n'
                'root = pathlib.Path(sys.argv[1])\n'
                'for source in [source for name in sys.argv[2:] for source in (root / name).rglob("*.py")]:\n'
                '    py_compile.compile(str(source), importlib.util.cache_from_source(str(source)), source.relative_to(root).as_posix(),\n'
                '                       doraise=True, invalidation_mode=py_compile.PycInvalidationMode.UNCHECKED_HASH)\n')


def remove_empty_directories(root):
    for directory in sorted((path for path in root.rglob('*') if path.is_dir()), reverse=True):
        if not any(directory.iterdir()): directory.rmdir()


def zip_stdlib(python, stdlib, archive):
    """Move the .py files under stdlib, less _sysconfigdata_*.py and STDLIB_UNZIPPED, into archive as the .pyc the interpreter
    python compiles from each. Runs before site-packages is copied in; extension modules are no .py files."""
    sources = sorted(path.relative_to(stdlib) for path in stdlib.rglob('*.py'))
    sources = [relative for relative in sources
               if relative.parts[0] not in STDLIB_UNZIPPED and not relative.parts[0].startswith('_sysconfigdata_')]
    with tempfile.TemporaryDirectory(prefix='.stdlib-', dir=archive.parent) as temporary:
        temporary = Path(temporary)
        for relative in sources:
            (temporary / relative).parent.mkdir(parents=True, exist_ok=True)
            (stdlib / relative).rename(temporary / relative)
        subprocess.check_call([str(python), '-I', '-B', '-c', COMPILE_STDLIB, str(temporary)])
        with zipfile.ZipFile(archive, 'x') as packed:
            for relative in sources:
                name = relative.with_suffix('.pyc')
                packed.writestr(zipfile.ZipInfo(name.as_posix()), (temporary / name).read_bytes(), zipfile.ZIP_DEFLATED)
    remove_empty_directories(stdlib)


def compile_tree(python, root, packages=('.',)):
    subprocess.check_call([str(python), '-I', '-B', '-c', COMPILE_TREE, str(root), *packages])


def stage_site(prepared_site, site, platform):
    """Copy prepared_site, one of SITE_UNUSED, into site without its unused parts, test suites and SITE_UNUSED_FILES."""
    # pip --target puts console-script launchers in bin/; they name the build host's python by absolute path.
    shutil.copytree(prepared_site, site, symlinks=True, ignore=lambda directory, names: [
        *shutil.ignore_patterns('__pycache__', '*.pyc', 'tests', *SITE_UNUSED_FILES)(directory, names),
        *(['bin'] if Path(directory) == prepared_site else [])])
    unused = SITE_UNUSED[prepared_site.name]
    for pattern in unused['all'] + unused.get(platform, ()):
        found = list(site.glob(pattern))
        # A new version of the package moved it.
        if not found: raise ValueError(f'site_unused_path_missing: {pattern} in {prepared_site}')
        for path in found: shutil.rmtree(path) if path.is_dir() else path.unlink()
    remove_empty_directories(site)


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
    zip_stdlib(python / 'bin/python3', runtime / 'lib/python3.12', runtime / 'lib/python312.zip')
    runtime_site = runtime / 'lib/python3.12/site-packages'
    stage_site(prepared_site, runtime_site, 'macos-arm64')
    compile_tree(python / 'bin/python3', runtime_site, START_PACKAGES)
    wrapper = runtime / 'bin/agentic-complex-python'
    wrapper.write_text('#!/bin/sh\nexec "$(dirname "$0")/python3" -I -B "$@"\n', encoding='utf-8'); wrapper.chmod(0o755)
    return dict(id='runtime.python', version=version, entrypoints={'python': 'bin/agentic-complex-python'},
                provides={}, requires={})


# Base prefix parts a relocated python.exe does not run from; Scripts' launchers name the build host's python.exe by path.
# The Lib/ packages are ones agentd never imports, Tk's among them.
WINDOWS_PYTHON_SKIPPED = ('Doc', 'include', 'libs', 'Scripts', 'Tools', 'Lib/site-packages', 'Lib/test',
                          'Lib/ensurepip', 'Lib/venv', 'Lib/pydoc_data', 'Lib/lib2to3', 'tcl', 'Lib/tkinter', 'Lib/idlelib',
                          'Lib/turtledemo', 'DLLs/_tkinter.pyd', 'DLLs/tcl86t.dll', 'DLLs/tk86t.dll')
# The app icon's sources: the packagers take the icon from the UI art directory, and no page loads them.
UI_ART_SKIPPED = ('brand/AppIcon-1024.png', 'brand/AppIcon.icns')


def stage_runtime_python_windows(stage, *, python, prepared_site):
    """runtime.python from a Windows CPython base prefix: python.exe at the payload root and the locked site in
    Lib/site-packages, where site reads pywin32.pth; no wrapper, the shell passes -I -B itself."""
    python = python.resolve()
    version = python_version(python / 'python.exe')
    skipped = {python / relative for relative in WINDOWS_PYTHON_SKIPPED}
    runtime = stage / 'runtime.python/payload'
    shutil.copytree(python, runtime, ignore=lambda directory, names: [
        name for name in names if name == '__pycache__' or name.endswith('.pyc') or Path(directory, name) in skipped])
    zip_stdlib(python / 'python.exe', runtime / 'Lib', runtime / 'python312.zip')
    runtime_site = runtime / 'Lib/site-packages'
    stage_site(prepared_site, runtime_site, 'windows-x64')
    compile_tree(python / 'python.exe', runtime_site, START_PACKAGES)
    return dict(id='runtime.python', version=version, entrypoints={'python': 'python.exe'}, provides={}, requires={})


def cached_build(source, cache, engine, script, command, platform, files):
    """The directory holding files as source/<script> (run by command, its output directory last) builds them, kept in
    cache under the sha256 of source/lock.json, of the script and of source/patches/*.patch: it runs again only when one
    of them changes."""
    def key():
        inputs = [source / 'lock.json', source / script, *sorted((source / 'patches').glob('*.patch'))]
        return hashlib.sha256(b''.join(hashlib.sha256(path.read_bytes()).digest() for path in inputs)).hexdigest()
    cache.mkdir(parents=True, exist_ok=True)
    # The scripts share one work directory, which each run empties first.
    with open(cache / '.build.lock', 'ab') as lock, tempfile.TemporaryDirectory(prefix='.build-', dir=cache) as temporary:
        lock_file(lock)
        before = key()
        built = cache / (platform + '-' + before[:16])
        if all((built / name).is_file() for name in files): return built
        done = subprocess.run([*command, str(source / script), temporary])
        if done.returncode:
            raise ValueError(f'voice_{engine}_build_failed: {source / script} exited {done.returncode}; its output is above')
        if key() != before:
            raise ValueError(f'voice_{engine}_inputs_changed: {source} changed during the build; build again')
        built.mkdir(exist_ok=True)
        for name in files: os.replace(Path(temporary) / name, built / name)
    return built


def gsv_server_macos():
    """gsv_server as voice/gsv/build_mac.sh builds it, from cached_build's cache."""
    return cached_build(GSV, GSV_CACHE, 'gsv', 'build_mac.sh', ['bash'], 'macos-arm64', ('gsv_server',)) / 'gsv_server'


def gsv_server_windows():
    """The directory of gsv_server.exe and its ggml DLLs as voice/gsv/build_windows.py builds them (with Visual Studio's x64
    tools and the Vulkan SDK), from cached_build's cache."""
    return cached_build(GSV, GSV_CACHE, 'gsv', 'build_windows.py', [sys.executable, '-I'], 'windows-x64', GSV_WINDOWS_FILES)


def breeze_server_macos():
    """breeze-server as voice/breeze/build_mac.sh builds it (ggml and its Metal library linked in), from cached_build's cache."""
    return cached_build(BREEZE, BREEZE_CACHE, 'breeze', 'build_mac.sh', ['bash'], 'macos-arm64', ('breeze-server',)) / 'breeze-server'


def breeze_server_windows():
    """breeze-server.exe as voice/breeze/build_windows.py builds it (ggml linked in, with Visual Studio's x64 tools and the
    Vulkan SDK), from cached_build's cache."""
    return cached_build(BREEZE, BREEZE_CACHE, 'breeze', 'build_windows.py', [sys.executable, '-I'], 'windows-x64',
                        ('breeze-server.exe',)) / 'breeze-server.exe'


def visual_studios():
    """The installation directories of the Visual Studio instances vswhere.exe lists; none without vswhere."""
    vswhere = Path(os.environ.get('ProgramFiles(x86)', 'C:\\Program Files (x86)')) / 'Microsoft Visual Studio/Installer/vswhere.exe'
    if not vswhere.is_file(): return []
    listed = subprocess.check_output([str(vswhere), '-all', '-products', '*', '-property', 'installationPath'],
                                     text=True, encoding='utf-8')
    return [Path(line.strip()) for line in listed.splitlines() if line.strip()]


def vc_runtime(pin, engine):
    """{file name: path} of the VC++ runtime DLLs pin (voice/<engine>/lock.json's vc_runtime) names, from the x64 redist
    directory of its MSVC version in a Visual Studio vswhere lists; each must have its pinned sha256."""
    redist = next((path for path in (studio / 'VC/Redist/MSVC' / pin['redist'] / 'x64' for studio in visual_studios())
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


def stage_gsv(payload, platform, python_version, prepared, python):
    """voice.gsv in payload: gsv_server in bin/ (on Windows the exe built from source and its ggml DLLs, with the VC++ runtime
    beside them), the text sidecar runtime.python runs in text-frontend/, its own packages from prepared's voice-site in
    text-frontend/site/, compiled by python, and the licenses in LICENSES/; return its arguments for write_component."""
    payload = Path(payload); payload.mkdir(parents=True)
    lock = json.loads((GSV / 'lock.json').read_text(encoding='utf-8'))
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
    return dict(id='voice.gsv', version=lock['version'],
                entrypoints={'server': server, 'sidecar': 'text-frontend/tools/text_sidecar.py'},
                provides={}, requires={'runtime.python': python_version})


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


# Per C11 platform: the harness runtime's platform, runtime.python's staging, the fbx-motion file name, the music-decode
# file name (macOS decodes music with its own afconvert) and the file names of the LZFSE decoder library, the model importer's
# image library and its fbx-model.
PLATFORMS = {'macos-arm64': ('darwin-arm64', stage_runtime_python, 'fbx-motion', None, 'liblzfse-decode.dylib',
                             'libimage-decode.dylib', 'fbx-model'),
             'windows-x64': ('win32-x64', stage_runtime_python_windows, 'fbx-motion.exe', 'music-decode.exe', 'lzfse-decode.dll',
                             'image-decode.dll', 'fbx-model.exe')}


# Pi's examples (one a GPL build of doomgeneric) and doc images, which the app never reads; other packages keep theirs.
PI_UNSHIPPED = ('node_modules/@earendil-works/pi-coding-agent/examples', 'node_modules/@earendil-works/pi-coding-agent/docs/images')


def pi_runtime_ignore(source):
    def ignore(directory, names):
        relative = Path(directory).relative_to(source)
        return {name for name in names if name == '__pycache__' or (relative / name).as_posix() in PI_UNSHIPPED}
    return ignore


def stage_components(stage, *, python, harness_runtime, web_dist, ui_art,
                     build_version, fbx_tool, lzfse_lib, image_lib, fbx_model_tool, music_tool=None, platform='macos-arm64', game_ui=None,
                     props=None):
    """Fill a new empty stage with payloads and return the arguments for write_component of the app's components
    and of the DOWNLOADS; music_tool is Windows' music-decode,
    lzfse_lib the LZFSE decoder library build_lzfse.sh or .bat builds, image_lib and fbx_model_tool what model_import/native's
    build and build_fbx scripts build, props the card table's props package file."""
    stage, python, prepared = map(Path, (stage, python, harness_runtime))
    prepared = prepared.resolve()
    harness_platform, stage_python, fbx_name, music_name, lzfse_name, image_name, fbx_model_name = PLATFORMS[platform]
    # The release entry validated the prepared runtime.
    manifest = json.loads((prepared / 'manifest.json').read_text(encoding='utf-8'))
    component = stage_python(stage, python=python, prepared_site=prepared / 'python-site')
    python_version = component['version']
    components = [component]
    pi = stage / 'harness.pi/payload'
    node = LAYOUT[harness_platform]['node']
    (pi / node).parent.mkdir(parents=True); (pi / 'licenses').mkdir()
    shutil.copy2(prepared / node, pi / node)
    shutil.copy2(prepared / 'node/LICENSE', pi / 'licenses/Node-LICENSE')
    shutil.copytree(prepared / 'pi-runtime', pi / 'pi-runtime', symlinks=True, ignore=pi_runtime_ignore(prepared / 'pi-runtime'))
    downloads = [dict(id='harness.pi', version=manifest['pi_version'], entrypoints={'node': node}, provides={}, requires={}),
                 stage_gsv(stage / 'voice.gsv/payload', platform, python_version, prepared,
                           stage / 'runtime.python/payload' / component['entrypoints']['python'])]
    service = stage / 'agentd/payload'
    stage_agentd(service / 'agentd')
    stage_docs(service / 'agentd/docs')
    stage_mocap(service / 'services/mocap')
    runtime_python = stage / 'runtime.python/payload' / component['entrypoints']['python']
    compile_tree(runtime_python, service / 'agentd')
    (service / 'browser').mkdir()
    for relative in BROWSER_HOST_FILES: shutil.copy2(ROOT / relative, service / 'browser' / Path(relative).name)
    stage_content(service / 'content')
    (service / 'tools').mkdir(); shutil.copy2(fbx_tool, service / 'tools' / fbx_name)
    (service / 'licenses').mkdir(); shutil.copy2(UFBX_LICENSE, service / 'licenses/ufbx')
    # Windows' music-decode uses only Media Foundation, so no license comes with it.
    if music_name: shutil.copy2(music_tool, service / 'tools' / music_name)
    shutil.copy2(lzfse_lib, service / 'tools' / lzfse_name)
    shutil.copy2(LZFSE_LICENSE, service / 'licenses/lzfse')
    shutil.copy2(image_lib, service / 'tools' / image_name); shutil.copy2(fbx_model_tool, service / 'tools' / fbx_model_name)
    for name, path in IMAGE_LICENSES.items(): shutil.copy2(path, service / 'licenses' / name)
    # A public checkout has no renderer sources, so no meshoptimizer to license.
    if RENDERER_SOURCES.is_dir(): shutil.copy2(MESHOPTIMIZER_LICENSE, service / 'licenses/meshoptimizer')
    shutil.copy2(ROOT / 'app/Resources/agentd_launcher.py', service / 'agentd_launcher.py')
    components.append(dict(id='agentd', version=build_version,
        entrypoints={'launcher': 'agentd_launcher.py', 'hook_forwarder': 'agentd/codex_hook_forward.py',
                     'character_tool': 'agentd/character_tool.py', 'motion_tool': 'agentd/motion_tool.py',
                     'install_hooks': 'agentd/tools/install_hooks.py',
                     'fbx_tool': 'tools/' + fbx_name, 'lzfse_lib': 'tools/' + lzfse_name,
                     'image_lib': 'tools/' + image_name, 'fbx_model_tool': 'tools/' + fbx_model_name,
                     **({'music_tool': 'tools/' + music_name} if music_name else {})},
        provides={'C6': '1', 'C9': '1'}, requires={'runtime.python': python_version}))
    components.append(stage_breeze(stage / 'voice.breeze/payload', platform, build_version))
    stage_ui(web_dist, ui_art, stage / 'web-ui/payload', game_ui)
    components.append(dict(id='web-ui', version=build_version, entrypoints={'index': 'ui/main.html'},
                           provides={}, requires={}))
    if props and (component := stage_props(props, stage / 'props.cardtable/payload')): downloads.append(component)
    return components, downloads


def stage_electron_app(app, electron_dir, sdk_files, product_name, app_version):
    """Copy ELECTRON_APP_FILES and sdk_files from the built electron_dir into the host's resources app and write its
    package.json."""
    source = json.loads((Path(electron_dir) / 'package.json').read_text(encoding='utf-8'))
    if source['main'] not in ELECTRON_APP_FILES: raise ValueError('electron_main_not_built: ' + source['main'])
    for relative in ELECTRON_APP_FILES + sdk_files:
        (app / relative).parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(Path(electron_dir) / relative, app / relative)
    write_json(app / 'package.json', dict(name=source['name'], productName=product_name, version=app_version,
                                          private=True, type=source['type'], main=source['main']))


def place_components(stage, components, resources, root, move=False):
    """Put each staged component in resources/components/<id>: whole, or for one with placed paths its component.json there
    and each placed payload path at root/<placed>. move renames on the same volume instead of copying."""
    for component in components:
        source = Path(stage) / component['id']
        target = Path(resources) / 'components' / component['id']
        target.parent.mkdir(parents=True, exist_ok=True)
        if 'placed' not in component:
            if move: os.replace(source, target)
            else: shutil.copytree(source, target, symlinks=True)
            continue
        target.mkdir()
        (os.replace if move else shutil.copy2)(source / 'component.json', target / 'component.json')
        for relative, placed in component['placed'].items():
            path = source / 'payload' / relative; destination = Path(root) / placed
            destination.parent.mkdir(parents=True, exist_ok=True)
            if move: os.replace(path, destination)
            elif path.is_dir() and not path.is_symlink(): shutil.copytree(path, destination, symlinks=True)
            else: shutil.copy2(path, destination, follow_symlinks=False)


def write_manifests(stage, components, platform='macos-arm64'):
    """Check entrypoints and hash the current payload bytes after signing."""
    references = []
    for component in components:
        payload = (Path(stage) / component['id'] / 'payload').resolve()
        for relative in component['entrypoints'].values():
            path = (payload / relative).resolve()
            if not path.is_relative_to(payload) or not path.is_file():
                raise ValueError('component_entry_missing_or_escaping: ' + component['id'] + ': ' + relative)
        manifest = component_manifest.write_component(payload, **component, platform=platform)
        references.append({key: manifest[key] for key in ('id', 'version')})
    return references


def write_downloads(stage, components, out, platform='macos-arm64'):
    """Write the archives and the index entries of the staged and signed DOWNLOADS components to out; return the entries."""
    write_manifests(stage, components, platform)
    return [component_index.write_archive(Path(stage) / component['id'], out, *DOWNLOADS[component['id']]) for component in components]


def distribution(build_version, catalog):
    """The app's Resources/distribution.json, as app/electron/src/main/packaged.ts reads it."""
    return dict(schema='endfield-distribution/v3', id=DEFAULT_ID, layout='portable', port=DEFAULT_PORT,
                buildVersion=build_version, defaultCharacter=catalog.get('default_character'))
