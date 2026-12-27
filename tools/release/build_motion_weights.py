#!/usr/bin/env python3
"""Write the components motion.hymotion and motion.hymotion-lite, the HY-Motion models that service.motion runs, for both platforms.
It uploads nothing and downloads only the small files whose sha256 their publisher does not list.

usage: python3 -I build_motion_weights.py --version 1.0 --out DIR
Writes DIR/<id>-<version>-<platform>.tar.gz and its index entry, DIR/<id>-<platform>.json. The archive holds a notice alone; the entry
lists the models, which the app downloads from their publishers."""
import argparse
import hashlib
import json
from pathlib import Path
import sys
import tempfile
import urllib.request

sys.path.insert(0, str(Path(__file__).resolve().parent))
import component_index  # noqa: E402
from component_manifest import write_component  # noqa: E402

PLATFORMS = ('macos-arm64', 'windows-x64')
MODELS = {'motion.hymotion': 'HY-Motion-1.0', 'motion.hymotion-lite': 'HY-Motion-1.0-Lite'}
TENCENT = ('tencent/HY-Motion-1.0', '620dd559f8d964aac2f82f1204fe6a35ad8ad14d')
QWEN = ('Qwen/Qwen3-8B-AWQ', '4da05a8edb55c6046cce958586c33b61da07bb79')
# {the name in the component, which motion/server.py HYMOTION_FILES reads: (repository, revision, file)} on Hugging Face. Of Qwen the
# first file has all that is used; CLIP's weights are the text half of OpenAI's.
SHARED = {'qwen/model.safetensors': (*QWEN, 'model-00001-of-00002.safetensors'), 'qwen/tokenizer.json': (*QWEN, 'tokenizer.json'),
          'qwen/LICENSE': (*QWEN, 'LICENSE'), 'LICENSE.txt': (*TENCENT, 'LICENSE.txt'),
          'clip/model.safetensors': ('comfyanonymous/flux_text_encoders', '6af2a98e3f615bdfa612fbd85da93d1ed5f69ef5', 'clip_l.safetensors'),
          'clip/tokenizer.json': ('openai/clip-vit-large-patch14', '32bd64288804d66eefd0ccbe215aa642df71cc41', 'tokenizer.json')}
# The rest pose of the body the models move, which only their code has.
JOINTS = ('https://media.githubusercontent.com/media/Tencent-Hunyuan/HY-Motion-1.0/c71ea6c694d8f221c742ff435d9447fa88f91707/'
          'scripts/gradio/static/assets/dump_wooden/j_template.bin')
NOTICE = """The HY-Motion models for the motion generation component of Agentic Complex.

motion.ckpt, joints.bin     Tencent HY-Motion 1.0, https://huggingface.co/tencent/HY-Motion-1.0
                            Tencent HY-MOTION 1.0 Community License, LICENSE.txt. It does not cover the European Union, the United
                            Kingdom and South Korea, and the motions may not be used to improve another AI model.
qwen/                       Qwen3-8B-AWQ, https://huggingface.co/Qwen/Qwen3-8B-AWQ, Apache License 2.0, qwen/LICENSE
clip/                       CLIP ViT-L/14 by OpenAI, https://huggingface.co/openai/clip-vit-large-patch14, MIT License; its text half as
                            https://huggingface.co/comfyanonymous/flux_text_encoders publishes it
"""


def read(url):
    with urllib.request.urlopen(url, timeout=60) as response:
        return response.read()


def listed(name, url, known):
    """The entry's record of url; known: its (sha256, bytes) as its publisher lists them, None when it does not."""
    if known is None:
        data = read(url)
        known = hashlib.sha256(data).hexdigest(), len(data)
    return dict(name=name, url=url, sha256=known[0], bytes=known[1])


def on_hugging_face(files):
    """The records of files, as SHARED has them."""
    repos = {(repo, revision): json.loads(read(f'https://huggingface.co/api/models/{repo}/revision/{revision}?blobs=true'))['siblings']
             for repo, revision, _ in files.values()}
    known = {(repo, file['rfilename']): (file['lfs']['sha256'], file['size']) for (repo, _), listing in repos.items() for file in listing if file.get('lfs')}
    return [listed(name, f'https://huggingface.co/{repo}/resolve/{revision}/{file}', known.get((repo, file)))
            for name, (repo, revision, file) in files.items()]


def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument('--version', required=True)
    p.add_argument('--out', type=Path, required=True)
    args = p.parse_args()
    shared = [*on_hugging_face(SHARED), listed('joints.bin', JOINTS, None)]
    for id, model in MODELS.items():
        files = [*on_hugging_face({'motion.ckpt': (*TENCENT, f'{model}/latest.ckpt')}), *shared]
        for platform in PLATFORMS:
            with tempfile.TemporaryDirectory() as scratch:
                payload = Path(scratch) / 'component/payload'
                payload.mkdir(parents=True)
                (payload / 'NOTICE.txt').write_text(NOTICE, encoding='utf-8')
                doc = write_component(payload, id, args.version, {}, {}, {'motion-hymotion': '1'}, platform=platform)
                doc.update(files=doc['files'] + len(files), bytes=doc['bytes'] + sum(file['bytes'] for file in files))
                (payload.parent / 'component.json').write_text(json.dumps(doc, indent=2) + '\n', encoding='utf-8')
                entry = component_index.write_archive(payload.parent, args.out, 'weights', model, 'Makes motions from text with service.motion.', files)
            print(f'{id} {platform}: {entry["bytes"] / 1e9:.2f} GB to download')


if __name__ == '__main__':
    main()
