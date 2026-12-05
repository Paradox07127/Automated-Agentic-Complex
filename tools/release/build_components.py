"""Stage component payloads before signing, then write their C11 manifests."""
import copy
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import shutil
import subprocess
import sys
import tempfile
import urllib.request
import zipfile

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / 'agent/agentd'))
from character_library import Library, Package, json_bytes
from resource_store import digest
import component_manifest
import local_paths
import pool_codec
from harness_runtime import LAYOUT, copy_python_site, python_pins, validate_runtime
from release import check_no_imported_appearance
from source_fingerprint import BROWSER_HOST_FILES, CONTENT_PACKAGES, CONTENT_SOURCES

UFBX_LICENSE = ROOT / 'characters/agentic_complex_build/motion_import/native/UFBX-LICENSE'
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
# voice.gsv's sources: lock.json, build_mac.sh, stage_frontend.py (the text sidecar) and LICENSES/ (windows/ on Windows only).
GSV = ROOT / 'voice/gsv'
# The macOS gsv_server per build key and the Windows release zip; tools/qa/gate_daemon.py links it into each checkout.
GSV_CACHE = ROOT / '.local/cache/gsv-server'
# What the pinned Windows release zip holds, at its top.
GSV_WINDOWS_FILES = ('gsv_server.exe', 'ggml.dll', 'ggml-base.dll', 'ggml-cpu.dll', 'ggml-vulkan.dll')


def check_manifest_file(source, name, what):
    """Raise unless name is a relative path whose file lies inside source with no symlink on the way."""
    relative = PurePosixPath(name)
    if (not name or relative.is_absolute() or '..' in relative.parts or '\\' in name or ':' in name
            or (source.resolve() / relative).resolve() != source.resolve() / relative):
        raise ValueError(what + ' file outside its directory: ' + name)


def copy_ui_art(source, target, skipped=()):
    """Copy the files art-manifest.json lists but skipped after checking each SHA-256; web pages load them from ui/art/."""
    manifest_path = source / 'art-manifest.json'
    manifest = json.loads(manifest_path.read_text(encoding='utf-8'))
    for entry in manifest['files']: check_manifest_file(source, entry['file'], 'UI art')
    files = [entry['file'] for entry in manifest['files'] if entry['file'] not in skipped]
    for entry in manifest['files']:
        if digest(source / entry['file']) != entry['sha256']: raise ValueError('UI art hash mismatch: ' + entry['file'])
    for file in files:
        (target / file).parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(source / file, target / file)
    return dict(files=len(files), manifest_sha256=digest(manifest_path))


def stage_ui(web_dist, ui_art, target, skipped_art=()):
    """Copy ui/ and ui-bridge/ into target; return the UI art receipt."""
    ui = target / 'ui'
    shutil.copytree(web_dist, ui)
    ui_art_receipt = copy_ui_art(ui_art, ui / 'art', skipped_art) if ui_art else None
    (target / 'ui-bridge').mkdir()
    shutil.copy2(ROOT / 'protocol/ui-bridge/routes.json', target / 'ui-bridge/routes.json')
    return ui_art_receipt


def stage_agentd(service):
    """Copy the files git tracks in agent/agentd (no tests or caches) into service."""
    service.mkdir(parents=True)
    tracked = subprocess.check_output(['git', 'ls-files', '-z', '--', 'agent/agentd'], cwd=ROOT, text=True).split('\0')[:-1]
    for name in sorted(tracked):
        path = ROOT / name
        relative = path.relative_to(ROOT / 'agent/agentd')
        if any(p in ('tests', '__pycache__') for p in relative.parts): continue
        if path.suffix not in ('.py', '.json', '.txt', '.md', '.mjs', '.lock'): continue
        target = service / relative; target.parent.mkdir(parents=True, exist_ok=True); shutil.copy2(path, target)
    return service


def stage_content(content):
    """Copy the motion importers into content; its caller supplies the import roots."""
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


def apply_content_overrides(payloads, overrides):
    """Copy each {'<component id>/<path in its payload>': source} over payloads ({component id: payload directory});
    return the (component id, path) pairs in order."""
    applied = []
    for relative, source in overrides.items():
        component, _, inner = relative.partition('/')
        payload = Path(payloads[component]).resolve() if component in payloads else None
        target = (payload / inner).resolve() if payload is not None else None
        if target is None or target == payload or not target.is_relative_to(payload):
            raise ValueError('content_override_outside_component: ' + relative)
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(source, target)
        applied.append((component, target.relative_to(payload).as_posix()))
    return applied


def stage_release_content(payloads, overrides, library):
    """apply_content_overrides, then refuse a library that holds a local absolute path or an imported appearance; return
    the applied pairs."""
    applied = apply_content_overrides(payloads, overrides)
    local_paths.require_none(library)
    # An empty directory is a library without characters.
    catalog = Path(library) / 'current.json'
    if catalog.is_file(): check_no_imported_appearance(catalog)
    return applied


def python_version(executable):
    return subprocess.check_output([str(executable), '-I', '-B', '-c', 'import platform; print(platform.python_version())'],
                                   text=True).strip()


# Standard library left out of python312.zip: getpath finds the prefix by os.py, and venv copies the scripts beside its __file__.
STDLIB_UNZIPPED = ('os.py', 'venv')
# Each .pyc names its source by its path in the zip, not the build host's. A timestamp .pyc would not match the .py's zip
# date, and zipimport would compile the .py again on every start.
COMPILE_STDLIB = ('import pathlib, py_compile, sys\n'
                  'root = pathlib.Path(sys.argv[1])\n'
                  'for source in root.rglob("*.py"):\n'
                  '    py_compile.compile(str(source), str(source.with_suffix(".pyc")), source.relative_to(root).as_posix(),\n'
                  '                       doraise=True, invalidation_mode=py_compile.PycInvalidationMode.UNCHECKED_HASH)\n')
# Dist-info files neither an import nor importlib.metadata reads.
DIST_INFO_UNUSED = ('RECORD', 'INSTALLER', 'REQUESTED', 'WHEEL')


def zip_stdlib(python, stdlib, archive):
    """Move the .py files under stdlib, less _sysconfigdata_*.py and STDLIB_UNZIPPED, into archive, each with the .pyc the
    interpreter python compiles from it. Runs before site-packages is copied in; extension modules are no .py files."""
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
                for name in (relative, relative.with_suffix('.pyc')):
                    packed.writestr(zipfile.ZipInfo(name.as_posix()), (temporary / name).read_bytes(), zipfile.ZIP_DEFLATED)
    for directory in sorted((path for path in stdlib.rglob('*') if path.is_dir()), reverse=True):
        if not any(directory.iterdir()): directory.rmdir()


def strip_python_site(site):
    """Remove test suites, type stubs and DIST_INFO_UNUSED from site; nothing in the runtime loads them."""
    for tests in sorted(site.rglob('tests')):
        if tests.is_dir(): shutil.rmtree(tests)
    for stub in [*site.rglob('*.pyi'), *site.rglob('py.typed')]: stub.unlink()
    for info in site.glob('*.dist-info'):
        for name in DIST_INFO_UNUSED: (info / name).unlink(missing_ok=True)


def stage_runtime_python(stage, *, python, prepared_site, pins):
    """Stage the stripped CPython prefix with its standard library in lib/python312.zip, and locked site-packages."""
    stage, python, prepared_site = map(Path, (stage, python, prepared_site))
    prepared_site = prepared_site.resolve()
    version = python_version(python.resolve() / 'bin/python3')
    runtime = stage / 'runtime.python/payload'
    python = python.resolve()
    skipped = {python / relative for relative in PYTHON_SKIPPED}
    # __pycache__: the build host's own runs compiled it, and each .pyc names its source by the host's path.
    shutil.copytree(python, runtime, symlinks=True, ignore=lambda directory, names: [
        name for name in names if Path(directory, name) in skipped or name == '__pycache__'
        or name.startswith(PYTHON_SKIPPED_PREFIXES.get(Path(directory).relative_to(python).as_posix(), ()))])
    # The installer rewrote the build prefixes to its install path; /install is the prefix python-build-standalone builds with.
    for sysconfig in (runtime / 'lib/python3.12').glob('_sysconfigdata_*.py'):
        sysconfig.write_text(sysconfig.read_text().replace(str(python), '/install'))
    zip_stdlib(python / 'bin/python3', runtime / 'lib/python3.12', runtime / 'lib/python312.zip')
    runtime_site = runtime / 'lib/python3.12/site-packages'
    copy_python_site(prepared_site, runtime_site)
    strip_python_site(runtime_site)
    wrapper = runtime / 'bin/agentic-complex-python'
    wrapper.write_text('#!/bin/sh\nexec "$(dirname "$0")/python3" -I -B "$@"\n'); wrapper.chmod(0o755)
    shutil.copytree(prepared_site / ('numpy-' + pins['numpy'] + '.dist-info/licenses'), runtime / 'licenses/numpy')
    return dict(id='runtime.python', version=version, entrypoints={'python': 'bin/agentic-complex-python'},
                provides={}, requires={})


# Base prefix parts a relocated python.exe does not run from; Scripts' launchers name the build host's python.exe by path.
# The Lib/ packages are ones agentd never imports.
WINDOWS_PYTHON_SKIPPED = ('Doc', 'include', 'libs', 'Scripts', 'Tools', 'Lib/site-packages', 'Lib/test',
                          'Lib/ensurepip', 'Lib/venv', 'Lib/pydoc_data', 'Lib/lib2to3')
# The app icon's sources: the Windows exe and Setup.exe take their icon from the UI art directory, and no page loads them.
WINDOWS_UI_ART_SKIPPED = ('brand/AppIcon-1024.png', 'brand/AppIcon.icns')


def stage_runtime_python_windows(stage, *, python, prepared_site, pins):
    """runtime.python from a Windows CPython base prefix: python.exe at the payload root and the locked site in
    Lib/site-packages, where site reads pywin32.pth; no wrapper, the shell passes -I -B itself."""
    stage, python, prepared_site = map(Path, (stage, python, prepared_site))
    python = python.resolve(); prepared_site = prepared_site.resolve()
    version = python_version(python / 'python.exe')
    skipped = {python / relative for relative in WINDOWS_PYTHON_SKIPPED}
    runtime = stage / 'runtime.python/payload'
    shutil.copytree(python, runtime, ignore=lambda directory, names: [
        name for name in names if name == '__pycache__' or name.endswith('.pyc') or Path(directory, name) in skipped])
    zip_stdlib(python / 'python.exe', runtime / 'Lib', runtime / 'python312.zip')
    runtime_site = runtime / 'Lib/site-packages'
    copy_python_site(prepared_site, runtime_site)
    strip_python_site(runtime_site)
    # pywin32's Pythonwin IDE and help file: nothing in the runtime loads them.
    shutil.rmtree(runtime_site / 'pythonwin')
    (runtime_site / 'PyWin32.chm').unlink()
    shutil.copytree(prepared_site / ('numpy-' + pins['numpy'] + '.dist-info/licenses'), runtime / 'licenses/numpy')
    return dict(id='runtime.python', version=version, entrypoints={'python': 'python.exe'}, provides={}, requires={})


def stage_character(package, target, platform):
    """Copy package to target. A macOS payload leaves out the Vulkan frame table and its blobs, which only the Windows
    renderer reads, stores its pool files compressed where that is smaller, and is sealed again: its character.json and
    native bundle differ from the library's. A Windows payload leaves out the Metal program artifacts and keeps their manifests,
    and is sealed again when it had any."""
    for name in ('character.json', *package.inventory):
        destination = target / name
        destination.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(package.root / name, destination)
    expected = package.sha256
    package = Package(target)
    if package.sha256 != expected: raise ValueError('definition_sha_mismatch')
    if not package.render_enabled: return
    if platform == 'windows-x64':
        prefix = PurePosixPath(package.native_ref['file']).parent
        artifacts = set()
        for field in ('library', 'library_ssaa1'):
            if field not in package.native_entry: continue
            manifest = PurePosixPath(package.native_entry[field]['file'])
            programs = json.loads((target / prefix / manifest).read_bytes())['programs']
            artifacts |= {str(manifest.parent / program[kind]['file']) for program in programs
                          for kind in ('library', 'msl', 'air', 'reflection') if program.get(kind)}
        dropped = {ref['file'] for ref in package.native['files'] if ref['file'] in artifacts}
        if not dropped: return
        for file in dropped: (target / prefix / file).unlink()
        native = dict(package.native, files=[ref for ref in package.native['files'] if ref['file'] not in dropped])
        seal(package, target, native, {}, {str(prefix / file) for file in dropped})
        return
    if 'vulkan_frame' in package.native_entry:
        prefix = PurePosixPath(package.native_ref['file']).parent
        folder = PurePosixPath(package.native_entry['vulkan_frame']['file']).parent
        dropped = {ref['file'] for ref in package.native['files'] if PurePosixPath(ref['file']).is_relative_to(folder)}
        native = dict(package.native, files=[ref for ref in package.native['files'] if ref['file'] not in dropped],
                      characters=[{key: value for key, value in package.native_entry.items() if key != 'vulkan_frame'}])
        shutil.rmtree(target / prefix / folder)
        seal(package, target, native, {}, {str(prefix / file) for file in dropped})
    compress_pool(target)


def seal(package, target, native, stored, dropped=()):
    """Write native as target's bundle.json, then target's character.json from package's: the new bundle.json, the files
    of stored ({path in the package: {sha256, byte_count}}) as they are now stored, and no inventory entry for dropped."""
    bundle = package.native_ref['file']
    data = json_bytes(native)
    (target / bundle).write_bytes(data)
    sealed = dict(file=bundle, sha256=hashlib.sha256(data).hexdigest(), byte_count=len(data))
    document = copy.deepcopy(package.document)
    document['components']['render']['native_bundle'] = sealed
    document['inventory'] = [sealed if ref['file'] == bundle else dict(ref, **stored.get(ref['file'], {}))
                             for ref in document['inventory'] if ref['file'] not in dropped]
    (target / 'character.json').write_bytes(json_bytes(document))


def compress_pool(target):
    """Replace each pool file bundle.json lists in the package at target (Files/ beside its source manifest) by its
    pool_codec container where that is smaller, seal the package again and check it; return the files replaced. A file
    already stored as the container of its raw identity (its name) stays as it is."""
    package = Package(target, deep=False)
    prefix = PurePosixPath(package.native_ref['file']).parent
    pool = PurePosixPath(package.native_entry['source']['file']).parent / 'Files'
    stored = {}
    for ref in package.native['files']:
        if PurePosixPath(ref['file']).parent != pool: continue
        path = target / prefix / ref['file']
        try: raw_sha256 = pool_codec.raw_identity(path, ref['byte_count'])[0]
        except ValueError: raw_sha256 = None
        if raw_sha256 == PurePosixPath(ref['file']).stem: continue
        container = pool_codec.encode(path.read_bytes())
        if container is None: continue
        path.write_bytes(container)
        stored[ref['file']] = dict(sha256=hashlib.sha256(container).hexdigest(), byte_count=len(container))
    if stored:
        native = dict(package.native, files=[dict(ref, **stored.get(ref['file'], {})) for ref in package.native['files']])
        seal(package, target, native, {str(prefix / file): identity for file, identity in stored.items()})
    Package(target)
    return len(stored)


def stage_fbx_tool(fbx_tool, service, name='fbx-motion'):
    """Copy the fbx-motion executable to service/tools/<name> and ufbx's license to service/licenses/ufbx."""
    (service / 'tools').mkdir(); shutil.copy2(fbx_tool, service / 'tools' / name)
    (service / 'licenses').mkdir(); shutil.copy2(UFBX_LICENSE, service / 'licenses/ufbx')


def stage_music_tool(music_tool, service, name='music-decode.exe'):
    """Copy the Windows music-decode executable to service/tools/<name>, beside fbx-motion; it uses only Windows' own Media
    Foundation, so no license comes with it."""
    shutil.copy2(music_tool, service / 'tools' / name)


def gsv_server_macos():
    """gsv_server as voice/gsv/build_mac.sh builds it, kept in GSV_CACHE under the sha256 of lock.json (which pins every
    patch) and of the build script: it is built again only when one of them changes."""
    key = hashlib.sha256(b''.join(hashlib.sha256((GSV / name).read_bytes()).digest()
                                  for name in ('lock.json', 'build_mac.sh'))).hexdigest()
    built = GSV_CACHE / ('macos-arm64-' + key[:16]) / 'gsv_server'
    if built.is_file(): return built
    GSV_CACHE.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix='.build-', dir=GSV_CACHE) as temporary:
        done = subprocess.run(['bash', str(GSV / 'build_mac.sh'), temporary])
        if done.returncode:
            raise ValueError(f'voice_gsv_build_failed: {GSV / "build_mac.sh"} exited {done.returncode}; its output is above')
        built.parent.mkdir(exist_ok=True)
        os.replace(Path(temporary) / 'gsv_server', built)
    return built


def gsv_windows_release(release):
    """The Windows release zip lock.json's windows entry pins, from GSV_CACHE, where it is downloaded when absent."""
    archive = GSV_CACHE / ('gsv.cpp-windows-x64-' + release['sha256'] + '.zip')
    if archive.is_file() and digest(archive) == release['sha256']: return archive
    GSV_CACHE.mkdir(parents=True, exist_ok=True)
    partial = archive.with_name(archive.name + '.part')
    with urllib.request.urlopen(release['url'], timeout=120) as response, partial.open('wb') as out:
        shutil.copyfileobj(response, out)
    if digest(partial) != release['sha256']:
        partial.unlink()
        raise ValueError('voice_gsv_release_sha256_mismatch: ' + release['url'])
    os.replace(partial, archive)
    return archive


def visual_studios():
    """The installation directories of the Visual Studio instances vswhere.exe lists; none without vswhere."""
    vswhere = Path(os.environ.get('ProgramFiles(x86)', 'C:\\Program Files (x86)')) / 'Microsoft Visual Studio/Installer/vswhere.exe'
    if not vswhere.is_file(): return []
    listed = subprocess.check_output([str(vswhere), '-all', '-products', '*', '-property', 'installationPath'],
                                     text=True, encoding='utf-8')
    return [Path(line.strip()) for line in listed.splitlines() if line.strip()]


def vc_runtime(pin):
    """{file name: path} of the VC++ runtime DLLs pin (lock.json's vc_runtime) names, from the x64 redist directory of its
    MSVC version in a Visual Studio vswhere lists; each must have its pinned sha256."""
    redist = next((path for path in (studio / 'VC/Redist/MSVC' / pin['redist'] / 'x64' for studio in visual_studios())
                   if path.is_dir()), None)
    if redist is None:
        raise ValueError('voice_gsv_vc_runtime_missing: ' + pin['redist'] + ', the MSVC redist voice/gsv/lock.json pins, '
                         'is in no Visual Studio vswhere.exe lists')
    found = {}
    for relative, sha256 in pin['files'].items():
        path = redist / relative
        if not path.is_file() or digest(path) != sha256: raise ValueError('voice_gsv_vc_runtime_mismatch: ' + str(path))
        found[PurePosixPath(relative).name] = path
    return found


def stage_text_frontend(target):
    """voice/gsv/stage_frontend.py's text sidecar in target: tools/text_sidecar.py, the frontend/ it imports and LICENSES/."""
    script = GSV / 'stage_frontend.py'
    if not script.is_file():
        raise ValueError(f'voice_gsv_frontend_missing: {script} stages the text sidecar the app speaks with')
    subprocess.run([sys.executable, '-I', str(script), str(target)], check=True)


def stage_gsv(payload, platform, python_version):
    """voice.gsv in payload: gsv_server in bin/ (on Windows the pinned release's exe and ggml DLLs, with the VC++ runtime
    beside them), the text sidecar runtime.python runs in text-frontend/ and the licenses in LICENSES/; return its
    arguments for write_component."""
    payload = Path(payload); payload.mkdir(parents=True)
    lock = json.loads((GSV / 'lock.json').read_text(encoding='utf-8'))
    stage_text_frontend(payload / 'text-frontend')
    binaries = payload / 'bin'; binaries.mkdir()
    licenses = [path for path in sorted((GSV / 'LICENSES').iterdir()) if path.is_file()]
    if platform == 'windows-x64':
        with zipfile.ZipFile(gsv_windows_release(lock['windows'])) as packed:
            if sorted(packed.namelist()) != sorted(GSV_WINDOWS_FILES):
                raise ValueError('voice_gsv_release_files: ' + ', '.join(sorted(packed.namelist())))
            for name in GSV_WINDOWS_FILES: (binaries / name).write_bytes(packed.read(name))
        for name, path in vc_runtime(lock['vc_runtime']).items(): shutil.copy2(path, binaries / name)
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


# Per C11 platform: the harness runtime's platform, runtime.python's staging, the fbx-motion file name and the music-decode
# file name (macOS decodes music with its own afconvert).
PLATFORMS = {'macos-arm64': ('darwin-arm64', stage_runtime_python, 'fbx-motion', None),
             'windows-x64': ('win32-x64', stage_runtime_python_windows, 'fbx-motion.exe', 'music-decode.exe')}


def stage_components(stage, *, python, harness_runtime, web_dist, ui_art, library,
                     build_version, fbx_tool, music_tool=None, platform='macos-arm64'):
    """Fill a new empty stage with payloads and return the arguments for write_component; music_tool is Windows' music-decode."""
    stage, python, prepared, library = map(Path, (stage, python, harness_runtime, library))
    prepared = prepared.resolve(); library = library.resolve()
    harness_platform, stage_python, fbx_name, music_name = PLATFORMS[platform]
    manifest = validate_runtime(prepared, platform=harness_platform)
    pins = python_pins()
    packages = Library(library).packages()
    prepared_site = prepared / 'python-site'
    component = stage_python(stage, python=python, prepared_site=prepared_site, pins=pins)
    python_version = component['version']
    components = [component]
    pi = stage / 'harness.pi/payload'
    node = LAYOUT[harness_platform]['node']
    (pi / node).parent.mkdir(parents=True); (pi / 'licenses').mkdir()
    shutil.copy2(prepared / node, pi / node)
    shutil.copy2(prepared / 'node/LICENSE', pi / 'licenses/Node-LICENSE')
    shutil.copytree(prepared / 'pi-runtime', pi / 'pi-runtime', symlinks=True, ignore=shutil.ignore_patterns('__pycache__'))
    components.append(dict(id='harness.pi', version=manifest['pi_version'], entrypoints={'node': node},
                           provides={}, requires={}))
    service = stage / 'agentd/payload'
    stage_agentd(service / 'agentd')
    (service / 'browser').mkdir()
    for relative in BROWSER_HOST_FILES: shutil.copy2(ROOT / relative, service / 'browser' / Path(relative).name)
    stage_content(service / 'content')
    stage_fbx_tool(fbx_tool, service, fbx_name)
    if music_name: stage_music_tool(music_tool, service, music_name)
    shutil.copy2(ROOT / 'app/Resources/agentd_launcher.py', service / 'agentd_launcher.py')
    components.append(dict(id='agentd', version=build_version,
        entrypoints={'launcher': 'agentd_launcher.py', 'hook_forwarder': 'agentd/codex_hook_forward.py',
                     'character_tool': 'agentd/character_tool.py', 'motion_tool': 'agentd/motion_tool.py',
                     'install_hooks': 'agentd/tools/install_hooks.py', 'distribution_seed': 'agentd/distribution_seed.py',
                     'fbx_tool': 'tools/' + fbx_name, **({'music_tool': 'tools/' + music_name} if music_name else {})},
        provides={'C6': '1', 'C9': '1'}, requires={'runtime.python': python_version}))
    components.append(stage_gsv(stage / 'voice.gsv/payload', platform, python_version))
    stage_ui(web_dist, ui_art, stage / 'web-ui/payload', WINDOWS_UI_ART_SKIPPED if platform == 'windows-x64' else ())
    components.append(dict(id='web-ui', version=build_version, entrypoints={'index': 'ui/main.html'},
                           provides={}, requires={}))
    for package in packages:
        id = 'characters.' + package.id
        stage_character(package, stage / id / 'payload', platform)
        components.append(dict(id=id, version=package.version, entrypoints={}, provides={}, requires={}))
    return components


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
        references.append({key: manifest[key] for key in ('id', 'version', 'tree_sha256')})
    return references


def distribution(identity, layout, port, build_version, catalog):
    """The app's Resources/distribution.json, as app/electron/src/main/packaged.ts reads it."""
    return dict(schema='endfield-distribution/v3', id=identity, layout=layout, port=port, buildVersion=build_version,
                defaultCharacter=catalog.get('default_character'))
