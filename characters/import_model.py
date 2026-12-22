"""Make a character package of a user's own model (VRM, PMX, glTF or FBX), drawn by the shaders and moved by the motions of an installed character.

  import_model.py <model file, folder or ZIP> [--member <the model file in it>] --library <library> --base <character id> --id <new id> --name <display name> --persona <card.json> --out <file.acchar>

The model must be the user's to change: its licence fields are in the report the last stdout line holds. Install the package with
character_tool.py install."""
import argparse
import json
import os
from pathlib import Path
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT/'characters'), str(ROOT/'characters/packaging'), str(ROOT/'agent/agentd')]
from agentic_complex_build.model_import import build, formats
from character_library import ID, SUFFIX, Library, Package, need, read_json
from model_tool import taken


def main(argv=None):
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("model", type=Path)
    p.add_argument("--member")
    for name in ("library", "persona", "out"): p.add_argument("--" + name, type=Path, required=True)
    for name in ("base", "id", "name"): p.add_argument("--" + name, required=True)
    a = p.parse_args(argv)
    need(a.out.suffix.lower() == SUFFIX, "unsupported_package_file: %s" % a.out); need(not os.path.lexists(a.out), "output_already_exists: %s" % a.out)
    library = Library(a.library); need(ID.fullmatch(a.id) and a.id not in taken(library), "invalid_character_id: " + a.id)
    installed = library.package(a.base); need(installed is not None, "unknown_character: " + a.base)
    a.out.parent.mkdir(parents=True, exist_ok=True)
    # The base's own package file: the user's imports on it stay with it.
    with tempfile.TemporaryDirectory(prefix=".import-", dir=a.out.parent) as folder:
        report = build.write(Package(installed.path), formats.read(a.model, a.member), a.id, a.name, read_json(a.persona), part := Path(folder) / ("package" + SUFFIX))
        Package(part)
        # The name is taken first: replace would write over a file another run made since the check.
        try: a.out.open("xb").close()
        except FileExistsError: need(False, "output_already_exists: %s" % a.out)
        try: os.replace(part, a.out)
        except BaseException:
            a.out.unlink(missing_ok=True)
            raise
    print(json.dumps(report, ensure_ascii=False))


if __name__ == "__main__":
    main()
