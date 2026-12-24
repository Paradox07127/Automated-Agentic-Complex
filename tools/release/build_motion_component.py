#!/usr/bin/env python3
"""Build the service.motion component the app installs for motion generation, on the machine it is for: an Apple Silicon Mac,
or a Windows PC with an NVIDIA GPU. It uploads nothing.

usage: python3 -I build_motion_component.py --version 1.0 --out DIR
Writes DIR/service.motion-<version>-<platform>.tar.gz and its index entry, DIR/service.motion-<platform>.json.
The archive holds Python, its packages and ARDY's code (on Windows also llama.cpp and the text projection). The models are not in
it: the entry lists them as files the app downloads from Hugging Face.
The models are loaded and make one short motion; a build that does not run on the GPU fails. Downloads stay in DIR/work.
"""
import hashlib
import json
from pathlib import Path
import shutil
import subprocess
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
# First: it sets the path up for the two motion modules.
from build_mocap_component import ROOT, SITE_PACKAGES, build, child_environment, fail, fetch, pinned, stage_python  # noqa: E402
from motion.setup_mac import ADAPTER, EMBEDDING  # noqa: E402
from motion.setup_windows import (ARDY_CODE, ARDY_MODEL, GGUF, LLAMA, PROJECTION, TORCH, fetch_llama, fetch_projection,  # noqa: E402
                                  hf_files, hf_url)

ID = 'service.motion'
# setup_mac.py's translator, converted to MLX by its publisher.
TRANSLATOR = ('mlx-community/Qwen3.5-2B-8bit', '562fb8ea19bbe7565a3ddf5b7d49899ea2c88d2b')
ARDY_FILES = ('config.yaml', 'denoiser.safetensors', 'tokenizer.safetensors', 'stats/')
# (repository, revision, the files the service reads; stats/ is a folder), each in payload/models/<the repository's name>.
MODELS = {
    'macos-arm64': ((*ARDY_MODEL, ARDY_FILES),
                    (*EMBEDDING, ('config.json', 'model.safetensors', 'tokenizer.json', 'tokenizer_config.json')),
                    (*ADAPTER, ('adapter.safetensors', 'config.json')),
                    (*TRANSLATOR, ('chat_template.jinja', 'config.json', 'model.safetensors', 'tokenizer.json', 'tokenizer_config.json'))),
    'windows-x64': ((*ARDY_MODEL, ARDY_FILES), (*GGUF, ('Qwen3-8B-Q4_K_M.gguf',))),
}
NOTICE = """The motion generation component of Agentic Complex.

ARDY (code), https://github.com/nv-tlabs/ardy          Apache License 2.0, its *.dist-info
python/                                                Python Software Foundation License; each package's license is in its *.dist-info
torch (Windows only) with its CUDA libraries           BSD 3-Clause; NVIDIA CUDA Toolkit and cuDNN, https://docs.nvidia.com/cuda/eula/
llama.cpp/ (Windows only)                              MIT, https://github.com/ggml-org/llama.cpp
projection/ (Windows only)                             Apache License 2.0, https://huggingface.co/Qian2501/kimodo-qwen3-projection

Models the app downloads from https://huggingface.co/<name> into models/:
nvidia/ARDY-SOMA-RP-30FPS-KimodoRep-Horizon60          NVIDIA Open Model License Agreement, the repository's LICENSE
Qwen/Qwen3-Embedding-0.6B (macOS only)                 Apache License 2.0
ubaada/kimodo-qwen3-0.6b-adapter (macOS only)          Apache License 2.0
mlx-community/Qwen3.5-2B-8bit (macOS only)             Apache License 2.0
Qwen/Qwen3-8B-GGUF (Windows only)                      Apache License 2.0
"""
# A Chinese prompt runs all the models. A translator that loads wrong answers without the hands.
TRY = """import json, sys
import numpy as np
sys.path.insert(0, sys.argv[1])
from backend_ardy import ArdyBackend
backend = ArdyBackend(**json.loads(sys.argv[2]))
device = next(backend.model.parameters()).device.type
print('the motion model runs on', device)
english = backend.english('\\u4e3e\\u8d77\\u53cc\\u624b')
motion, encode_ms, generate_ms = backend.generate([(english, 60)], 0, backend.default_steps, backend.default_weights, [], [])
joints = motion['posed_joints']
print(f'{english} {joints.shape[1]} frames in {generate_ms:.0f} ms')
sys.exit(device == 'cpu' or joints.shape[1] != 60 or not np.isfinite(joints).all()
         or not any(word in english.lower() for word in ('hand', 'arm')))"""


def fetch_models(root, platform):
    """Downloads the platform's models into root; returns them as the entry's files."""
    files = []
    for repo, revision, names in MODELS[platform]:
        listed = hf_files(repo, revision)
        for name in sorted(name for name in listed if name in names or name.split('/')[0] + '/' in names):
            path, url = root / repo.split('/')[1] / name, hf_url(repo, revision, name)
            fetch(url, path, listed[name])
            sha256 = listed[name]
            if sha256 is None:
                sha256 = hashlib.sha256(path.read_bytes()).hexdigest()
            files.append({'name': f'models/{path.relative_to(root).as_posix()}', 'url': url, 'sha256': sha256, 'bytes': path.stat().st_size})
    return files


def stage(payload, trial, work, platform):
    ardy = {'ARDY_SKIP_MOTION_CORRECTION': '1'}
    if platform == 'windows-x64':
        installs = (('torch', [TORCH[0], '--index-url', TORCH[1]], {}), ('ardy', [ARDY_CODE], ardy))
    else:
        installs = (('packages', ['--require-hashes', '--no-deps', '-r', ROOT / 'motion/requirements-mac.lock'], {}),
                    ('ardy', ['--no-deps', ARDY_CODE], ardy))
    python = stage_python(payload, work, platform, *installs)
    # What compiling against torch needs; the longest paths of all, over what Windows takes.
    torch = payload / SITE_PACKAGES[platform] / 'torch'
    shutil.rmtree(torch / 'include')
    for library in torch.glob('lib/*.lib'):
        library.unlink()
    (payload / 'licenses').mkdir()
    (payload / 'licenses/NOTICE.txt').write_text(NOTICE, encoding='utf-8')
    models = pinned(work, 'models', MODELS[platform])
    files = fetch_models(models, platform)

    if platform == 'windows-x64':
        projection = pinned(work, 'projection', PROJECTION) / 'qwen3_8b_projection.safetensors'
        fetch_projection(python, projection)
        llama = pinned(work, 'llama', LLAMA)
        fetch_llama(llama)
        (payload / 'projection').mkdir()
        shutil.copy2(projection, payload / 'projection' / projection.name)
        shutil.copytree(llama, payload / 'llama.cpp')
        server = payload / 'llama.cpp/llama-server.exe'
        if 'Vulkan' not in subprocess.run([server, '--list-devices'], capture_output=True, encoding='utf-8').stdout:
            fail('llama-server lists no Vulkan GPU')
        options = {'device': 'cuda', 'text_encoder': 'llama', 'text_model': models / 'Qwen3-8B-GGUF/Qwen3-8B-Q4_K_M.gguf',
                   'text_projection': payload / 'projection' / projection.name, 'llama_server': server}
    else:
        options = {'device': 'mps', 'text_encoder': 'adapter', 'text_model': models / 'Qwen3-Embedding-0.6B',
                   'text_projection': models / 'kimodo-qwen3-0.6b-adapter/adapter.safetensors',
                   'translate_model': models / 'Qwen3.5-2B-8bit'}
    (trial / 'tmp').mkdir()
    env = {**child_environment(trial / 'tmp'), 'CHECKPOINTS_DIR': str(models), 'HF_HUB_OFFLINE': '1', 'PYTORCH_ENABLE_MPS_FALLBACK': '1'}
    if subprocess.run([python, '-I', '-B', '-X', 'utf8', '-c', TRY, ROOT / 'motion', json.dumps(options, default=str)], env=env).returncode != 0:
        fail('the models do not load or make no motion, or not on the GPU (see the output above)')
    return files


def main():
    build(ID, __doc__, 'Motion generation service', 'Makes motions from text on this machine.', stage)


if __name__ == '__main__':
    main()
