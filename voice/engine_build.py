"""What gsv/build.py and breeze/build.py share: a speech engine built for this system from the sources and patches its
lock.json pins. Standard library only.

macOS needs git, cmake and Xcode with the Metal toolchain. Windows needs git, Visual Studio's x64 C++ tools (their CMake and
Ninja build) and a Vulkan SDK (headers, vulkan-1.lib, glslc, SPIRV-Headers) at VULKAN_SDK, else at
vulkan-sdk-<lock.json's vulkan_sdk> in the directory that holds the running Python's directory (the build host's tools
directory). Sources are cached in .local/cache/<engine>-build/.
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

WINDOWS = sys.platform == 'win32'
CPP_TOOLS = 'Microsoft.VisualStudio.Component.VC.Tools.x86.x64'


def visual_studios(*wanted):
    """The installation directories of the Visual Studio instances vswhere.exe lists for wanted; none without vswhere."""
    vswhere = Path(os.environ.get('ProgramFiles(x86)', 'C:\\Program Files (x86)')) / 'Microsoft Visual Studio/Installer/vswhere.exe'
    if not vswhere.is_file(): return []
    listed = subprocess.check_output([str(vswhere), *wanted, '-products', '*', '-property', 'installationPath'],
                                     text=True, encoding='utf-8')
    return [Path(line.strip()) for line in listed.splitlines() if line.strip()]


def msvc_env(start):
    """os.environ after vcvars64.bat of the newest Visual Studio with the x64 C++ tools, its CMake and Ninja first on PATH."""
    studio = next(iter(visual_studios('-latest', '-requires', CPP_TOOLS)), None)
    if studio is None: sys.exit('vswhere found no Visual Studio with the x64 C++ tools')
    # VSCMD_START_DIR: vcvars64 would otherwise change to %USERPROFILE%\source when that exists.
    # cmd writes set's listing in the OEM code page.
    listed = subprocess.check_output(f'cmd /d /s /c ""{studio / "VC/Auxiliary/Build/vcvars64.bat"}" >nul && set"', text=True,
                                     encoding='oem', env=dict(os.environ, VSCMD_START_DIR=str(start)))
    env = dict(line.split('=', 1) for line in listed.splitlines() if '=' in line)
    tools = studio / 'Common7/IDE/CommonExtensions/Microsoft/CMake'
    env['PATH'] = os.pathsep.join([str(tools / 'CMake/bin'), str(tools / 'Ninja'), env['PATH']])
    return env


class Engine:
    """The engine whose build.py, at script, runs with OUT_DIR as its one argument."""

    def __init__(self, script):
        if len(sys.argv) != 2: sys.exit('usage: build.py OUT_DIR')
        self.here = Path(script).resolve().parent
        self.name = self.here.name
        self.lock = json.loads((self.here / 'lock.json').read_text(encoding='utf-8'))
        self.cache = self.here.parents[1] / f'.local/cache/{self.name}-build'
        self.work = self.cache / 'work'
        # GIT_CEILING_DIRECTORIES keeps git (git apply, ggml's commit probe) from finding the repository that holds the cache.
        self.env = dict(os.environ, GIT_CEILING_DIRECTORIES=str(self.cache), ZERO_AR_DATE='1')
        shutil.rmtree(self.work, ignore_errors=True)
        self.work.mkdir(parents=True)
        if WINDOWS:
            sdk = Path(os.environ.get('VULKAN_SDK')
                       or Path(sys.executable).resolve().parents[1] / ('vulkan-sdk-' + self.lock['vulkan_sdk']))
            if not (sdk / 'Bin/glslc.exe').is_file(): sys.exit(f'no Vulkan SDK at {sdk} (Bin/glslc.exe); set VULKAN_SDK')
            self.env = dict(msvc_env(self.cache), VULKAN_SDK=str(sdk), GIT_CEILING_DIRECTORIES=str(self.cache))

    def run(self, *argv, **options):
        # CreateProcess looks a bare program name up on this process's PATH, not on env's.
        argv = [shutil.which(argv[0], path=self.env['PATH']) or argv[0], *map(str, argv[1:])]
        return subprocess.run(argv, env=self.env, **{'check': True, **options})

    def logged(self, log, *argv):
        log = self.work / log
        with log.open('w', encoding='utf-8') as out:
            failed = self.run(*argv, check=False, stdout=out, stderr=subprocess.STDOUT).returncode
        if failed:
            print(*log.read_text(encoding='utf-8', errors='replace').splitlines()[-40:], sep='\n')
            sys.exit(f'{argv[0]} failed; its log is {log}')

    def fetch(self, name, into=''):
        """A clean export of name's pinned commit in the work directory's name/into."""
        url, commit = self.lock[name]['url'], self.lock[name]['commit']
        repo = self.cache / 'src' / f'{name}-{commit}'
        if not (repo / '.git').is_dir():
            partial = repo.with_name(repo.name + '.tmp')
            shutil.rmtree(partial, ignore_errors=True)
            self.run('git', 'init', '-q', partial)
            self.run('git', '-C', partial, 'fetch', '-q', '--depth', '1', url, commit)
            partial.rename(repo)
        head = self.run('git', '-C', repo, 'rev-parse', 'FETCH_HEAD', capture_output=True, text=True).stdout.strip()
        if head != commit: sys.exit(f'commit mismatch in {repo}')
        target = self.work / (into or name)
        target.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryFile() as archive:  # the third-party trees keep LF
            self.run('git', '-c', 'core.autocrlf=false', '-C', repo, 'archive', commit, stdout=archive)
            archive.seek(0)
            with tarfile.open(fileobj=archive) as tree: tree.extractall(target, filter='data')
        return target

    def patch(self, name):
        """Applies the patches lock.json lists for name to its tree."""
        for patch in self.lock['patches'][name]:
            self.run('git', 'apply', self.here / patch['file'], cwd=self.work / name)

    def build(self, source, target, files, flags, mac=(), windows=(), delayed=()):
        """Configures source with flags and this system's, builds target and puts files in OUT_DIR. delayed: DLLs that must be
        delay loaded."""
        out = Path(sys.argv[1]).resolve(); out.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(prefix=self.name + '-') as temporary:
            # Both Vulkan shader generators nest a second CMake build. Under a worktree its objects exceed cl's MAX_PATH.
            build = Path(temporary) if WINDOWS else self.work / 'build'
            system = ['-G', 'Ninja', *windows] if WINDOWS else [
                '-DCMAKE_OSX_ARCHITECTURES=arm64', '-DCMAKE_OSX_DEPLOYMENT_TARGET=15.0', *mac]
            self.logged('configure.log', 'cmake', '-S', source, '-B', build, '-DCMAKE_BUILD_TYPE=Release', *system, *flags)
            self.logged('build.log', 'cmake', '--build', build, '--target', target,
                        *([] if WINDOWS else ['-j', os.cpu_count()]))
            built = {path.name: path for path in build.rglob('*') if path.name in files and path.is_file()}
            if sorted(built) != sorted(files): sys.exit(f'built {", ".join(sorted(built))}, not {", ".join(files)}')
            self.check_linked(built.values(), delayed)
            for name in files:
                shutil.copy2(built[name], out / name)
                print(f'{hashlib.sha256((out / name).read_bytes()).hexdigest()}  {(out / name).stat().st_size} bytes  {out / name}')

    def prefix_map(self):
        """Keeps this checkout's path out of the binary."""
        return f'-ffile-prefix-map={self.work}=/{self.name}-build'

    def check_linked(self, binaries, delayed):
        """Exit unless each binary loads only what macOS has, or on Windows what ships beside it (the other binaries and the
        VC++ runtime lock.json pins) or Windows has."""
        system = Path(os.environ.get('SystemRoot', r'C:\Windows')) / 'System32'
        shipped = {path.name.lower() for path in (*binaries, *map(Path, self.lock['vc_runtime']['files']))}
        for binary in binaries:
            if WINDOWS:
                listed = self.run('dumpbin', '/nologo', '/dependents', binary, capture_output=True, text=True).stdout
                # The DLL names follow "Image has the following dependencies:", then those of
                # "Image has the following delay load dependencies:", up to "Summary".
                now, _, later = listed.split('following dependencies:', 1)[1].split('Summary', 1)[0].partition(
                    'Image has the following delay load dependencies:')
                now, later = ([line.strip().lower() for line in part.splitlines() if line.strip()] for part in (now, later))
                if early := set(now) & set(delayed): sys.exit(f'{binary.name} imports {", ".join(early)} without /DELAYLOAD')
                bad = [name for name in now + later
                       if name not in shipped and not name.startswith('api-ms-win-') and not (system / name).is_file()]
            else:
                listed = self.run('otool', '-L', binary, capture_output=True, text=True).stdout
                bad = [line.split()[0] for line in listed.splitlines()[1:]
                       if not line.split()[0].startswith(('/usr/lib/', '/System/Library/'))]
            if bad: sys.exit(f'{binary.name} loads what neither ships beside it nor comes with the system: {", ".join(bad)}')
