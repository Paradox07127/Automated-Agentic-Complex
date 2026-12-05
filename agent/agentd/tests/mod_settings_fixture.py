"""A package with a mod appearance and its mod settings table, the fixture the mod-settings route and outfit tool tests read."""
import hashlib
import json
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
sys.path.insert(0, str(Path(__file__).resolve().parent))
from test_character_library import fixture

MESH = "outfit:mod_a/S_actor_x_cloth_01_lod0"
IB = "1" * 64
SPEC = {"name": "T_cloth_01_D", "width": 512, "height": 512, "mip_count": 10, "rd_format_name": "BC7_SRGB_BLOCK",
        "storage_color_space_raw": 1}


def draw(pass_name, mesh=MESH, indices=IB, index_count=6000):
    return {"mesh": mesh, "pass_name": pass_name, "index_count": index_count, "index_component_bytes": 2,
            "indices": {"file": "Files/" + indices + ".bytes", "sha256": indices, "byte_count": index_count * 2},
            "resources": [{"set": 1, "binding": 1, "category": "separate_images", "names": ["_BaseMap"],
                           "reflected_type": "texture2D", "texture": SPEC, "file": "Files/" + "2" * 64 + ".bytes",
                           "sha256": "2" * 64, "byte_count": 64},
                          {"set": 0, "binding": 47, "category": "separate_images", "names": ["_CameraDepthTexture"],
                           "reflected_type": "texture2D"}]}


DRAWS = [draw("PreGBuffer"), draw("ForwardLit"), draw("PreGBuffer", "body", "3" * 64, 300)]
VARIANTS = [{"id": "mod_a/cloth_01/_BaseMap/1", "mesh": MESH, "resource_names": ["_BaseMap"], "texture": SPEC},
            {"id": "mod_a/cloth_01/_BaseMap/2", "mesh": MESH, "resource_names": ["_BaseMap"], "texture": SPEC}]
TABLE = {"schema": "endfield-mod-settings/v1", "appearances": {"mod_a": {
    "settings": [
        {"id": "coat", "name": "外套", "category": "clothing", "default": 0, "values": [{"value": 0, "name": "穿"}, {"value": 1, "name": "脱"}],
         "origin": {"section": "KeySwap_0", "variable": "$swapkey0", "key": "VK_F1", "type": "cycle"}},
        {"id": "color", "name": "配色", "default": 0,
         "values": [{"value": 0, "name": "1"}, {"value": 1, "name": "2"}, {"value": 2, "name": "3"}]}],
    "segments": [
        {"mesh": MESH, "indices_sha256": IB, "first": 0, "count": 3000, "visible_when": {"coat": [0]},
         "origin": {"section": "TextureOverride_Component1", "condition": "if $swapkey0 == 0"}},
        {"mesh": MESH, "indices_sha256": IB, "first": 3000, "count": 1200, "visible_when": {"coat": [1]}},
        {"mesh": MESH, "indices_sha256": IB, "first": 4200, "count": 1800, "visible_when": {}}],
    "textures": [
        {"mesh": MESH, "resource": "_BaseMap",
         "variants": [{"variant": "mod_a/cloth_01/_BaseMap/1", "when": {"color": [1]}},
                      {"variant": "mod_a/cloth_01/_BaseMap/2", "when": {"color": [2], "coat": [0, 1]}}]}]}}}


def modded(root, table=TABLE, variants=VARIANTS, draws=DRAWS, store=None):
    """The weapon fixture with a real source manifest, a mod_a appearance and, unless table is None, mod-settings.json.
    store, when given, turns each variant's raw bytes into the bytes its file stores."""
    fixture(root, weapon=True)
    def rewrite(path, value):
        data = value if isinstance(value, bytes) else (json.dumps(value, ensure_ascii=False, sort_keys=True) + "\n").encode()
        (root / path).parent.mkdir(parents=True, exist_ok=True); (root / path).write_bytes(data)
        return dict(file=path.removeprefix("runtime/"))
    bundle = json.loads((root / "runtime/bundle.json").read_text(encoding="utf-8"))
    pack = json.loads((root / "runtime/pack.json").read_text(encoding="utf-8"))
    rows = []
    for i, variant in enumerate(variants or []):
        raw = b"variant %d" % i if store is None else b"variant %d " % i * 2000
        blob = rewrite("runtime/Files/variant%d.bytes" % i, raw if store is None else store(raw))
        rows.append(dict(blob, sha256=hashlib.sha256(raw).hexdigest(), byte_count=len(raw), **variant))
    manifest = {"schema": "endfield-native-character-manifest-v1", "draws": draws}
    if variants is not None: manifest["texture_variants"] = rows
    source = rewrite("runtime/source.json", manifest)
    graph = json.loads((root / "runtime/graph.json").read_text(encoding="utf-8"))
    graph["manifest_sha256"] = hashlib.sha256((root / "runtime/source.json").read_bytes()).hexdigest()
    graph = rewrite("runtime/graph.json", graph)
    pack["render"]["manifest"] = source
    pack["appearances"] = pack["appearances"] + [{"id": "mod_a", "name": "mod"}]
    if table is not None:
        rewrite("runtime/interaction/mod-settings.json", table)
        pack["interaction"] = {"data": [dict(file="mod-settings.json")]}
    presentation = rewrite("runtime/pack.json", pack)
    bundle["characters"][0].update(presentation=presentation, source=source, graph=graph)
    rewrite("runtime/bundle.json", bundle)
