"""build_windows.py OUT_DIR: builds gsv_server.exe for Windows x64 (Vulkan + CPU, ggml as DLLs beside it) from the sources
and patches pinned in lock.json, and writes OUT_DIR/gsv_server.exe and the ggml DLLs it loads.

Needs git, Visual Studio's x64 C++ tools (found by vswhere; their CMake and Ninja build) and a Vulkan SDK (headers,
vulkan-1.lib, glslc, SPIRV-Headers) at VULKAN_SDK, else at vulkan-sdk-<lock.json's vulkan_sdk> in the directory that holds
the running Python's directory (the build host's tools directory). Sources are cached in .local/cache/gsv-build/.
"""
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tarfile

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
CACHE = ROOT / '.local/cache/gsv-build'
WORK = CACHE / 'work'
LOCK = json.loads((HERE / 'lock.json').read_text(encoding='utf-8'))
# gsv_server.exe and the ggml DLLs it loads from its own directory.
FILES = ('gsv_server.exe', 'ggml.dll', 'ggml-base.dll', 'ggml-cpu.dll', 'ggml-vulkan.dll')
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


def fetch(name, env):
    """A clean export of NAME's pinned commit in WORK/NAME."""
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
    (WORK / name).mkdir(parents=True)
    with subprocess.Popen([shutil.which('git', path=env['PATH']), '-c', 'core.autocrlf=false', '-C', str(repo), 'archive', commit],
                          stdout=subprocess.PIPE, env=env) as archive:
        with tarfile.open(fileobj=archive.stdout, mode='r|') as tree: tree.extractall(WORK / name, filter='data')
    if archive.returncode: sys.exit(f'git archive failed in {repo}')


def check_imports(binaries, env):
    """Exit unless each of binaries loads only FILES, the VC++ runtime lock.json pins and DLLs Windows has."""
    shipped = {name.lower() for name in (*FILES, *(Path(file).name for file in LOCK['vc_runtime']['files']))}
    system = Path(os.environ.get('SystemRoot', r'C:\Windows')) / 'System32'
    for binary in binaries:
        listed = run(['dumpbin', '/nologo', '/dependents', binary], env, capture_output=True, text=True).stdout
        # The DLL names are the lines between "Image has the following dependencies:" and "Summary".
        names = [line.strip() for line in listed.split('dependencies:', 1)[1].split('Summary', 1)[0].splitlines() if line.strip()]
        bad = [name for name in names if name.lower() not in shipped and not name.lower().startswith('api-ms-win-')
               and not (system / name).is_file()]
        if bad: sys.exit(f'{binary.name} loads DLLs that neither ship beside it nor come with Windows: {", ".join(bad)}')


def main():
    if len(sys.argv) != 2: sys.exit('usage: build_windows.py OUT_DIR')
    out = Path(sys.argv[1]).resolve(); out.mkdir(parents=True, exist_ok=True)
    sdk = Path(os.environ.get('VULKAN_SDK') or Path(sys.executable).resolve().parents[1] / ('vulkan-sdk-' + LOCK['vulkan_sdk']))
    if not (sdk / 'Bin/glslc.exe').is_file(): sys.exit(f'no Vulkan SDK at {sdk} (Bin/glslc.exe); set VULKAN_SDK')
    env = dict(msvc_env(), VULKAN_SDK=str(sdk), **GIT)
    shutil.rmtree(WORK, ignore_errors=True)
    for name in ('gsv.cpp', 'llama.cpp'): fetch(name, env)

    upstream = WORK / 'gsv.cpp' / LOCK['gsv.cpp']['upstream_patch']['path']
    check_sha(upstream, LOCK['gsv.cpp']['upstream_patch']['sha256'])
    run(['git', 'apply', upstream], env, cwd=WORK / 'llama.cpp')
    for tree in ('llama.cpp', 'gsv.cpp'):
        for patch in LOCK['patches'][tree]:
            check_sha(HERE / patch['file'], patch['sha256'])
            run(['git', 'apply', HERE / patch['file']], env, cwd=WORK / tree)

    build = WORK / 'build'
    logged(['cmake', '-S', WORK / 'gsv.cpp', '-B', build, '-G', 'Ninja', '-DCMAKE_BUILD_TYPE=Release',
            f'-DGSV_LLAMA_DIR={(WORK / "llama.cpp").as_posix()}', '-DGSV_GGML_LIB_DIR=', '-DGSV_BUILD_TESTS=OFF',
            '-DBUILD_SHARED_LIBS=ON', '-DGGML_NATIVE=OFF', '-DGGML_AVX2=ON', '-DGGML_FMA=ON', '-DGGML_F16C=ON',
            '-DGGML_VULKAN=ON'], env, WORK / 'configure.log')
    logged(['cmake', '--build', build, '--target', 'gsv_server'], env, WORK / 'build.log')

    built = {path.name: path for path in build.rglob('*') if path.name in FILES}
    if sorted(built) != sorted(FILES): sys.exit(f'built {", ".join(sorted(built))}, not {", ".join(FILES)}')
    check_imports(built.values(), env)
    for name in FILES:
        shutil.copy2(built[name], out / name)
        print(f'{sha256(out / name)}  {(out / name).stat().st_size} bytes  {out / name}')


if __name__ == '__main__':
    main()
