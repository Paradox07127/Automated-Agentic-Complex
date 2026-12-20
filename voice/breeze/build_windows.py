"""build_windows.py OUT_DIR: builds breeze-server.exe for Windows x64 (Vulkan + CPU, ggml linked statically, no MP3
encoder) from the sources and patches pinned in lock.json, and writes OUT_DIR/breeze-server.exe.

Needs git, Visual Studio's x64 C++ tools (found by vswhere; their CMake and Ninja build) and a Vulkan SDK (headers,
vulkan-1.lib, glslc, SPIRV-Headers) at VULKAN_SDK, else at vulkan-sdk-<lock.json's vulkan_sdk> in the directory that holds
the running Python's directory (the build host's tools directory). Sources are cached in .local/cache/breeze-build/; the
build tree is a temporary directory in TEMP.
"""
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tarfile
import tempfile

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
CACHE = ROOT / '.local/cache/breeze-build'
WORK = CACHE / 'work'
LOCK = json.loads((HERE / 'lock.json').read_text(encoding='utf-8'))
# breeze-server.exe alone: ggml is linked into it, so nothing beside it can clash with gsv_server's ggml DLLs.
FILES = ('breeze-server.exe',)
# Keeps git (git apply, ggml's commit probe) from finding the repository that holds the cache; the third-party trees keep LF.
GIT = {'GIT_CEILING_DIRECTORIES': str(CACHE)}


def sha256(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def check_sha(path, expected):
    if sha256(path) != expected: sys.exit(f'sha256 mismatch: {path}')


def msvc_env():
    """os.environ after vcvars64.bat of the newest Visual Studio with the x64 C++ tools, its CMake and Ninja first on PATH."""
    vswhere = Path(os.environ.get('ProgramFiles(x86)', r'C:\Program Files (x86)')) / 'Microsoft Visual Studio/Installer/vswhere.exe'
    studio = subprocess.check_output([str(vswhere), '-latest', '-products', '*', '-requires',
                                      'Microsoft.VisualStudio.Component.VC.Tools.x86.x64', '-property', 'installationPath'],
                                     text=True, encoding='utf-8').strip()
    if not studio: sys.exit('vswhere found no Visual Studio with the x64 C++ tools')
    vcvars = Path(studio) / 'VC/Auxiliary/Build/vcvars64.bat'
    # VSCMD_START_DIR: vcvars64 would otherwise change to %USERPROFILE%\source when that exists.
    # cmd writes set's listing in the OEM code page.
    listed = subprocess.check_output(f'cmd /d /s /c ""{vcvars}" >nul && set"', text=True, encoding='oem',
                                     env=dict(os.environ, VSCMD_START_DIR=str(CACHE)))
    env = dict(line.split('=', 1) for line in listed.splitlines() if '=' in line)
    tools = Path(studio) / 'Common7/IDE/CommonExtensions/Microsoft/CMake'
    env['PATH'] = os.pathsep.join([str(tools / 'CMake/bin'), str(tools / 'Ninja'), env['PATH']])
    return env


def run(argv, env, **kwargs):
    # CreateProcess looks a bare program name up on this process's PATH, not on env's.
    argv = [shutil.which(argv[0], path=env['PATH']) or argv[0], *map(str, argv[1:])]
    return subprocess.run(argv, env=env, check=True, **kwargs)


def logged(argv, env, log):
    """run with its output in log; exits with the log's end printed when it fails."""
    with log.open('w', encoding='utf-8') as out:
        argv = [shutil.which(argv[0], path=env['PATH']) or argv[0], *map(str, argv[1:])]
        failed = subprocess.run(argv, env=env, stdout=out, stderr=subprocess.STDOUT).returncode
    if failed:
        print(*log.read_text(encoding='utf-8', errors='replace').splitlines()[-40:], sep='\n')
        sys.exit(f'{Path(argv[0]).name} failed; its log is {log}')


def fetch(name, target, env):
    """A clean export of NAME's pinned commit in target."""
    url, commit = LOCK[name]['url'], LOCK[name]['commit']
    repo = CACHE / 'src' / f'{name}-{commit}'
    if not (repo / '.git').is_dir():
        partial = repo.with_name(repo.name + '.tmp')
        shutil.rmtree(partial, ignore_errors=True)
        run(['git', 'init', '-q', partial], env)
        run(['git', '-C', partial, 'fetch', '-q', '--depth', '1', url, commit], env)
        partial.rename(repo)
    head = run(['git', '-C', repo, 'rev-parse', 'FETCH_HEAD'], env, capture_output=True, text=True).stdout.strip()
    if head != commit: sys.exit(f'commit mismatch in {repo}')
    target.mkdir(parents=True, exist_ok=True)
    with subprocess.Popen([shutil.which('git', path=env['PATH']), '-c', 'core.autocrlf=false', '-C', str(repo), 'archive', commit],
                          stdout=subprocess.PIPE, env=env) as archive:
        with tarfile.open(fileobj=archive.stdout, mode='r|') as tree: tree.extractall(target, filter='data')
    if archive.returncode: sys.exit(f'git archive failed in {repo}')


def check_imports(binaries, env):
    """Exit unless each of binaries loads only FILES, the VC++ runtime lock.json pins and DLLs Windows has, and
    vulkan-1.dll only delay loaded: a PC whose GPU driver brings no Vulkan would not start it otherwise."""
    shipped = {name.lower() for name in (*FILES, *(Path(file).name for file in LOCK['vc_runtime']['files']))}
    system = Path(os.environ.get('SystemRoot', r'C:\Windows')) / 'System32'
    for binary in binaries:
        listed = run(['dumpbin', '/nologo', '/dependents', binary], env, capture_output=True, text=True).stdout
        # The DLL names are the lines after "Image has the following dependencies:", up to the
        # "Image has the following delay load dependencies:" list, whose names follow up to "Summary".
        imported, _, delayed = listed.split('following dependencies:', 1)[1].split('Summary', 1)[0].partition(
            'Image has the following delay load dependencies:')
        imported, delayed = ([line.strip() for line in part.splitlines() if line.strip()] for part in (imported, delayed))
        if 'vulkan-1.dll' in map(str.lower, imported): sys.exit(f'{binary.name} imports vulkan-1.dll without /DELAYLOAD')
        bad = [name for name in imported + delayed if name.lower() not in shipped and not name.lower().startswith('api-ms-win-')
               and not (system / name).is_file()]
        if bad: sys.exit(f'{binary.name} loads DLLs that neither ship beside it nor come with Windows: {", ".join(bad)}')


def main():
    if len(sys.argv) != 2: sys.exit('usage: build_windows.py OUT_DIR')
    out = Path(sys.argv[1]).resolve(); out.mkdir(parents=True, exist_ok=True)
    sdk = Path(os.environ.get('VULKAN_SDK') or Path(sys.executable).resolve().parents[1] / ('vulkan-sdk-' + LOCK['vulkan_sdk']))
    if not (sdk / 'Bin/glslc.exe').is_file(): sys.exit(f'no Vulkan SDK at {sdk} (Bin/glslc.exe); set VULKAN_SDK')
    env = dict(msvc_env(), VULKAN_SDK=str(sdk), **GIT)
    shutil.rmtree(WORK, ignore_errors=True)
    source = WORK / 'Breeze-TTS-2.cpp'
    fetch('Breeze-TTS-2.cpp', source, env)
    # ggml is a submodule of Breeze-TTS-2.cpp, which git archive leaves empty.
    fetch('ggml', source / LOCK['ggml']['path'], env)
    for patch in LOCK['patches']['Breeze-TTS-2.cpp']:
        check_sha(HERE / patch['file'], patch['sha256'])
        run(['git', 'apply', HERE / patch['file']], env, cwd=source)

    # The build tree is in TEMP: under the cache, the objects of ggml-vulkan's shader generator project
    # (build\third_party\ggml\src\ggml-vulkan\vulkan-shaders-gen-prefix\...) pass MAX_PATH, which cl.exe cannot open.
    with tempfile.TemporaryDirectory(prefix='breeze-') as build:
        build = Path(build)
        # vulkan-1.dll delay loaded: patch 0009 registers the Vulkan backend only when System32 has it.
        logged(['cmake', '-S', source, '-B', build, '-G', 'Ninja', '-DCMAKE_BUILD_TYPE=Release',
                '-DCMAKE_EXE_LINKER_FLAGS=/DELAYLOAD:vulkan-1.dll delayimp.lib',
                '-DBREEZE_VULKAN=ON', '-DBREEZE_MP3=OFF', '-DBREEZE_BUILD_SHARED=OFF', '-DBREEZE_BUILD_CLI=OFF',
                '-DBUILD_SHARED_LIBS=OFF', '-DGGML_NATIVE=OFF', '-DGGML_AVX2=ON', '-DGGML_FMA=ON', '-DGGML_F16C=ON'],
               env, WORK / 'configure.log')
        logged(['cmake', '--build', build, '--target', 'breeze-server'], env, WORK / 'build.log')

        built = {path.name: path for path in build.rglob('*') if path.name in FILES}
        if sorted(built) != sorted(FILES): sys.exit(f'built {", ".join(sorted(built))}, not {", ".join(FILES)}')
        check_imports(built.values(), env)
        for name in FILES:
            shutil.copy2(built[name], out / name)
            print(f'{sha256(out / name)}  {(out / name).stat().st_size} bytes  {out / name}')


if __name__ == '__main__':
    main()
