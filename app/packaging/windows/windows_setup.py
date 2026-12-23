"""Build the product's Velopack Setup and Update.exe and give them to a copy of the pinned vpk; the shared installation stays."""
from contextlib import contextmanager
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import tarfile
import tempfile
import urllib.request

SOURCES = Path(__file__).resolve().parent
LOCK = SOURCES.parent / 'velopack.lock.json'
RUSTUP_URL = 'https://static.rust-lang.org/rustup/archive/1.28.2/x86_64-pc-windows-msvc/rustup-init.exe'
RUSTUP_SHA256 = '88d8258dcf6ae4f7a80c7d1088e1f36fa7025a1cfd1343731b4ee6f385121fc0'
RUST_VERSION = '1.100.0'
TARGET = 'x86_64-pc-windows-msvc'
# What is built, and the vpk template it takes the place of.
TEMPLATES = {'setup.exe': 'setup_x64.exe', 'update.exe': 'update_x64.exe'}


def digest(path):
    with path.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def download(url, path, expected):
    if path.is_file() and digest(path) == expected:
        return
    partial = path.with_suffix('.part')
    try:
        with urllib.request.urlopen(url, timeout=60) as source, partial.open('wb') as target:
            shutil.copyfileobj(source, target)
        if digest(partial) != expected:
            raise RuntimeError(f'unexpected SHA-256 for {path.name}')
        partial.replace(path)
    finally:
        partial.unlink(missing_ok=True)


def build(cache):
    import msvcrt

    cache = Path(cache).resolve()
    cache.mkdir(parents=True, exist_ok=True)
    with (cache / 'build.lock').open('a+b') as handle:
        handle.seek(0)
        msvcrt.locking(handle.fileno(), msvcrt.LK_LOCK, 1)
        return build_locked(cache)


def build_locked(cache):
    lock = json.loads(LOCK.read_text(encoding='utf-8'))
    version = lock['version']
    patch, options = SOURCES / 'velopack-setup.patch', SOURCES / 'setup_options.rs'
    source_stamp = hashlib.sha256(
        version.encode() + RUST_VERSION.encode() + Path(__file__).read_bytes() + patch.read_bytes() + options.read_bytes()
    ).hexdigest()[:16]
    checkout = cache / f'velopack-{version}'
    stamp = cache / 'setup-source.txt'
    outputs = [cache / name for name in TEMPLATES]
    if all(output.is_file() for output in outputs) and stamp.is_file() and stamp.read_text(encoding='ascii') == source_stamp:
        return outputs

    print(f'Building the Windows Setup and Update.exe from Velopack {version}', flush=True)
    archive = cache / f'velopack-{version}.tar.gz'
    download(f'https://codeload.github.com/velopack/velopack/tar.gz/refs/tags/{version}',
             archive, lock['windows_setup_source_sha256'])
    env = dict(os.environ, CARGO_HOME=str(cache / 'cargo'), RUSTUP_HOME=str(cache / 'rustup'))
    env['RUSTFLAGS'] = '-C target-feature=+crt-static'
    # MSVC's resource paths are absolute and Cargo caches the build-script
    # output. Keep the checkout path stable across edits and retries.
    env['CARGO_TARGET_DIR'] = str(cache / 'target-msvc')
    cargo = cache / 'cargo/bin/cargo.exe'
    if not cargo.is_file():
        installer = cache / 'rustup-init.exe'
        download(RUSTUP_URL, installer, RUSTUP_SHA256)
        subprocess.run([str(installer), '-y', '--no-modify-path', '--profile', 'minimal',
                        '--default-toolchain', RUST_VERSION], env=env, check=True, timeout=600)
    env['PATH'] = str(cargo.parent) + os.pathsep + env.get('PATH', '')
    with tempfile.TemporaryDirectory(prefix='src-', dir=cache) as temporary:
        with tarfile.open(archive, 'r:gz') as bundle:
            bundle.extractall(temporary, filter='data')
        prepared = Path(temporary) / checkout.name
        # Isolate git apply from the parent product checkout. Git can otherwise
        # skip every path when invoked from a subdirectory of that worktree.
        subprocess.run(['git', 'init', '--quiet'], cwd=prepared, check=True)
        subprocess.run(['git', 'apply', '--whitespace=nowarn', str(patch)], cwd=prepared, check=True)
        for name in ('Cargo.toml', 'Cargo.lock'):  # what Update.exe shows as its version
            text = (prepared / name).read_text(encoding='utf-8')
            (prepared / name).write_text(text.replace('"0.0.0-local"', f'"{version}"'), encoding='utf-8', newline='\n')
        commands = prepared / 'src/bins/src/commands'
        shutil.copy2(options, commands / 'setup_options.rs')
        if checkout.exists():
            shutil.rmtree(checkout)
        prepared.replace(checkout)
    subprocess.run([str(cargo), '+' + RUST_VERSION, 'build', '--locked', '--release', '--target', TARGET,
                    '-p', 'velopack_bins', '--bin', 'setup', '--bin', 'update', '--features', 'windows'],
                   cwd=checkout, env=env, check=True, timeout=1200)
    # The tests make folders in TEMP, and Setup refuses most folders under LocalAppData, where TEMP usually is.
    test_temp = cache / 'test-temp'
    test_temp.mkdir(exist_ok=True)
    subprocess.run([str(cargo), '+' + RUST_VERSION, 'test', '--locked', '--target', TARGET,
                    '-p', 'velopack_bins', '--lib', '--features', 'windows', 'setup_options'],
                   cwd=checkout, env=dict(env, TEMP=str(test_temp), TMP=str(test_temp)), check=True, timeout=1200)
    stamp.unlink(missing_ok=True)
    for output in outputs:
        temporary_output = output.with_suffix('.tmp')
        shutil.copy2(cache / 'target-msvc' / TARGET / 'release' / output.name, temporary_output)
        temporary_output.replace(output)
    stamp.write_text(source_stamp, encoding='ascii')
    return outputs


@contextmanager
def tool_with_setup(vpk, cache):
    vpk = Path(vpk).resolve()
    lock = json.loads(LOCK.read_text(encoding='utf-8'))
    version = lock['version']
    framework = lock['dotnet_sdk']['version'].split('.')[0]
    package_root = vpk.parent / f'.store/vpk/{version}/vpk/{version}'
    tool = Path(f'tools/net{framework}.0/any')
    entrypoint = tool / 'vpk.dll'
    if not all((package_root / path).is_file() for path in (entrypoint, *(f'vendor/{name}' for name in TEMPLATES.values()))):
        raise FileNotFoundError(f'The locked vpk tool installation is incomplete: {package_root}')
    dotnet_root = os.environ.get('DOTNET_ROOT')
    dotnet = str(Path(dotnet_root) / 'dotnet.exe') if dotnet_root else 'dotnet.exe'
    outputs = build(cache)
    with tempfile.TemporaryDirectory(prefix='vpk-', dir=cache) as temporary:
        isolated = Path(temporary) / 'tool'
        shutil.copytree(package_root / tool, isolated / tool)
        shutil.copytree(package_root / 'vendor', isolated / 'vendor')
        for output in outputs:
            shutil.copy2(output, isolated / 'vendor' / TEMPLATES[output.name])
        # The dotnet tool shim can keep pointing at the original installation.
        # Start the copied CLI directly so its own vendor directory is used.
        yield (dotnet, str(isolated / entrypoint))
