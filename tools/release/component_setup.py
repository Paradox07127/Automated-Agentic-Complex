"""payload/setup/setup.py of service.motion and service.mocap (build_mocap_component.py puts it there). agentd's component store runs it
with the payload's own Python once the entry's files are beside it, and removes setup/ when it is done. Offline, it makes the
installed layout of what is in setup/: wheels/*.whl, <folder>.zip and projection/*.pt."""
import compileall
import importlib
import json
from pathlib import Path
import re
import sys
import zipfile

# What compiling against torch needs; the longest paths of all, over what Windows takes.
TORCH_UNUSED = re.compile(r'torch/(include/.*|lib/[^/]*\.lib)')


def unpack_wheel(wheel, packages):
    """As pip does, whose own files would be too long for Windows here; without what it puts outside the packages (scripts, headers)."""
    with zipfile.ZipFile(wheel) as z:
        for info in z.infolist():
            info.filename = re.sub(r'^[^/]+\.data/(purelib|platlib)/', '', info.filename)
            if not (info.is_dir() or info.filename.split('/')[0].endswith('.data') or TORCH_UNUSED.fullmatch(info.filename)):
                z.extract(info, packages)


def main():
    setup = Path(__file__).resolve().parent
    if sys.platform == 'win32':
        setup = Path(f'\\\\?\\{setup}')
    payload = setup.parent
    packages = next(payload.glob('python/**/site-packages'))
    for wheel in sorted(setup.glob('wheels/*.whl')):
        print(f'unpacking {wheel.name}', flush=True)
        unpack_wheel(wheel, packages)
    for archive in setup.glob('*.zip'):
        print(f'unpacking {archive.name}', flush=True)
        with zipfile.ZipFile(archive) as z:
            z.extractall(payload / archive.stem)
    for library in packages.glob('nvidia/**/*.dll'):  # those of onnxruntime, which looks in one folder
        (payload / 'cuda').mkdir(exist_ok=True)
        library.rename(payload / 'cuda' / library.name)
    for tensors in setup.glob('projection/*.pt'):
        print(f'converting {tensors.name}', flush=True)
        importlib.invalidate_caches()
        import torch
        from safetensors.torch import save_file
        (payload / 'projection').mkdir()
        save_file(torch.load(tensors, weights_only=True), payload / 'projection' / f'{tensors.stem}.safetensors')
    # The service runs with -B and writes none itself.
    print('compiling', flush=True)
    compileall.compile_dir(payload / 'python', quiet=2, workers=0)
    manifest = payload.parent / 'component.json'
    files = [path for path in payload.rglob('*') if path.is_file() and setup not in path.parents]
    doc = json.loads(manifest.read_text(encoding='utf-8'))
    doc.update(files=len(files), bytes=sum(path.stat().st_size for path in files))
    manifest.write_text(json.dumps(doc, indent=2) + '\n', encoding='utf-8')


if __name__ == '__main__':
    main()
