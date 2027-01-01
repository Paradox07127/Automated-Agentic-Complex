#!/usr/bin/env python3
"""Build the service.motion component the app installs for motion generation, on the machine it is for: an Apple Silicon Mac,
or a Windows PC with an NVIDIA GPU. It uploads nothing.

usage: python3 -I build_motion_component.py --version 1.2 --out DIR
Writes DIR/service.motion-<version>-<platform>.tar.gz and its index entry, DIR/service.motion-<platform>.json.
The archive holds Python, ARDY and the other wheels that have to be built, and component_setup.py; the entry lists the other wheels
and the models, which the app downloads from their publishers.
The build installs its own entry as the app does, and the models make one short motion; one that does not run on the GPU fails.
Downloads stay in DIR/work.
"""
from pathlib import Path
import subprocess
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
# First: it sets the path up for motion.setup_windows.
from build_mocap_component import PYTHON_PATH, ROOT, build, fail, fetch, listed, pinned, stage_python  # noqa: E402
from motion.setup_windows import ARDY_CODE, ARDY_MODEL, ENCODER, TORCH_INDEX, hf_files, hf_url  # noqa: E402

ID = 'service.motion'
# (repository, revision, the files the service reads and the terms they come with; stats/ is a folder), each in
# payload/models/<the repository's name>.
MODELS = ((*ARDY_MODEL, ('config.yaml', 'denoiser.safetensors', 'tokenizer.safetensors', 'stats/')),
          (*ENCODER, ('config.json', 'encoder.json', 'model.safetensors', 'tokenizer.json', 'LICENSE', 'LICENSE-LLAMA-3.txt', 'NOTICE')))
NOTICE = """The motion generation component of Agentic Complex.

ARDY (code), https://github.com/nv-tlabs/ardy          Apache License 2.0, its *.dist-info
python/                                                Python Software Foundation License; each package's license is in its *.dist-info
torch (Windows only) with its CUDA libraries           BSD 3-Clause; NVIDIA CUDA Toolkit and cuDNN, https://docs.nvidia.com/cuda/eula/

Models the app downloads from https://huggingface.co/<name> into models/:
nvidia/ARDY-SOMA-RP-30FPS-KimodoRep-Horizon60          NVIDIA Open Model License Agreement, the repository's LICENSE
Iridium-193/Multilingual-kimodo                        CC BY-NC 4.0, for non-commercial use only; a modified version of
                                                       jinaai/jina-embeddings-v5-text-nano-text-matching by Jina AI; its LICENSE,
                                                       LICENSE-LLAMA-3.txt and NOTICE are beside it
"""
# A Chinese prompt runs all the models. A text encoder that loads wrong does not tell a walk from an act on the spot.
TRY = """import sys
import numpy as np
sys.path.insert(0, sys.argv[1])
from backend_ardy import ArdyBackend
from text_encoder import LazyTextEncoder
gpu, encoder = sys.argv[2:]
backend = ArdyBackend(gpu, LazyTextEncoder(encoder, gpu))
device = next(backend.model.parameters()).device.type
print('the motion model runs on', device)
arms, walk = '\\u4e3e\\u8d77\\u53cc\\u624b', '\\u5411\\u524d\\u8d70'
motion, encode_ms, generate_ms = backend.generate([(arms, 60)], 0, backend.default_steps, backend.default_weights, [])
joints = motion['posed_joints']
print(f'{joints.shape[1]} frames in {generate_ms:.0f} ms')
sys.exit(device == 'cpu' or joints.shape[1] != 60 or not np.isfinite(joints).all()
         or backend.text.goes(arms) or not backend.text.travels(walk))"""


def stage(payload, work, platform):
    if platform == 'windows-x64':
        lock = ['--extra-index-url', TORCH_INDEX, '-r', ROOT / 'motion/requirements-windows.lock']
    else:
        lock = ['-r', ROOT / 'motion/requirements-mac.lock']
    # The locks hold ARDY's dependencies; its own pins would take numpy back below 2.
    files = stage_python(payload, work, platform, ('packages', ['--require-hashes', *lock], {}),
                         ('ardy', [ARDY_CODE], {'ARDY_SKIP_MOTION_CORRECTION': '1'}))
    (payload / 'licenses').mkdir()
    (payload / 'licenses/NOTICE.txt').write_text(NOTICE, encoding='utf-8')
    models = pinned(work, 'models', MODELS)
    for repo, revision, names in MODELS:
        found, folder = hf_files(repo, revision), repo.split('/')[1]
        if lacking := set(names) - {name for file in found for name in (file, file.split('/')[0] + '/')}:
            fail(f'{repo} has no {", ".join(sorted(lacking))} at {revision}')
        for name in sorted(name for name in found if name in names or name.split('/')[0] + '/' in names):
            fetch(hf_url(repo, revision, name), models / folder / name, found[name])
            files.append(listed(f'models/{folder}/{name}', hf_url(repo, revision, name), models / folder / name))
    return files


def trial(payload, env, platform):
    models = payload / 'models'
    env = {**env, 'CHECKPOINTS_DIR': str(models), 'HF_HUB_OFFLINE': '1', 'PYTORCH_ENABLE_MPS_FALLBACK': '1'}
    if subprocess.run([payload / PYTHON_PATH[platform], '-I', '-B', '-X', 'utf8', '-c', TRY, ROOT / 'motion',
                       'cuda' if platform == 'windows-x64' else 'mps', models / ENCODER[0].split('/')[1]],
                      env=env).returncode != 0:
        fail('the models do not load or make no motion, or not on the GPU (see the output above)')


def main():
    build(ID, __doc__, 'Motion generation service', 'Makes motions from text on this machine.', stage, trial,
          {'motion-encoder': '1'})


if __name__ == '__main__':
    main()
