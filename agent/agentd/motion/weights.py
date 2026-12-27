"""The HY-Motion models as components the app itself lists: every file comes from its publisher, there is no archive of ours."""
from motion.installed import WEIGHTS

VERSION = "1.0"
HUB = "https://huggingface.co/"
TENCENT = HUB + "tencent/HY-Motion-1.0/resolve/620dd559f8d964aac2f82f1204fe6a35ad8ad14d/"
QWEN = HUB + "Qwen/Qwen3-8B-AWQ/resolve/4da05a8edb55c6046cce958586c33b61da07bb79/"
# (name in the payload, which motion/server.py HYMOTION_FILES reads; url; sha256; bytes). Of Qwen the first file has all that is used;
# CLIP's weights are the text half of OpenAI's; joints.bin, the rest pose of the body the models move, is only in Tencent's code.
SHARED = (
    ("qwen/model.safetensors", QWEN + "model-00001-of-00002.safetensors",
     "6e112429856bc65e3837a9f38d6f6b71ffdda832cb46299a12f4fa8f6352516e", 4853922024),
    ("qwen/tokenizer.json", QWEN + "tokenizer.json", "aeb13307a71acd8fe81861d94ad54ab689df773318809eed3cbe794b4492dae4", 11422654),
    ("clip/model.safetensors", HUB + "comfyanonymous/flux_text_encoders/resolve/6af2a98e3f615bdfa612fbd85da93d1ed5f69ef5/clip_l.safetensors",
     "660c6f5b1abae9dc498ac2d21e1347d2abdb0cf6c0c0c8576cd796491d9a6cdd", 246144152),
    ("clip/tokenizer.json", HUB + "openai/clip-vit-large-patch14/resolve/32bd64288804d66eefd0ccbe215aa642df71cc41/tokenizer.json",
     "a83e0809aa4c3af7208b2df632a7a69668c6d48775b3c3fe4e1b1199d1f8b8f4", 2224003),
    ("joints.bin", "https://media.githubusercontent.com/media/Tencent-Hunyuan/HY-Motion-1.0/c71ea6c694d8f221c742ff435d9447fa88f91707/"
     "scripts/gradio/static/assets/dump_wooden/j_template.bin", "4f488cc9d0b650a816f5a8eda49eda7bc796f490e9130a6e0dec5be137d7b929", 624),
)
MODELS = {
    "hymotion": ("HY-Motion 1.0", ("motion.ckpt", TENCENT + "HY-Motion-1.0/latest.ckpt",
                                   "4fa91c6085f30c49bccda150b28d6c8d0887dc07e6d5d4ec0055482732635f10", 4171703514)),
    "hymotion-lite": ("HY-Motion 1.0 Lite", ("motion.ckpt", TENCENT + "HY-Motion-1.0-Lite/latest.ckpt",
                                             "d83f118f8d74db76249db86dcf9982a8229f43ef4e9fa11f683019d6230dd486", 1843542538)),
}


def entries(platform):
    """Their index entries for this machine's platform."""
    out = []
    for model, (title, motion) in MODELS.items():
        files = [dict(zip(("name", "url", "sha256", "bytes"), file)) for file in (motion, *SHARED)]
        size = sum(file["bytes"] for file in files)
        out.append({"id": WEIGHTS[model], "version": VERSION, "platform": platform, "kind": "weights", "title": title, "description": "",
                    "bytes": size, "installed_bytes": size, "requires": {}, "publisher": "Tencent", "revoked": None, "files": files})
    return out
