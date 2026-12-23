"""What the generators share: their checked tables, and the writing or checking of what they render."""
from collections import Counter
import json
from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "agent" / "agentd"))

from infra import schema  # noqa: E402

TEXT = {"type": "string"}
TEXTS = {"type": "array", "items": TEXT}


def strict(**fields):
    """The schema of an object with exactly these fields."""
    return {"type": "object", "properties": fields, "required": list(fields), "additionalProperties": False}


def repeated(values):
    return [value for value, count in Counter(values).items() if count > 1]


def table(path, shape, more=lambda value: []):
    """The JSON of the file at path under ROOT, which fits the schema shape; `more` lists what a schema cannot say."""
    value = json.loads((ROOT / path).read_text(encoding="utf-8"))
    problems = [f"{where}: {what}" for where, what in schema.problems(shape, value)] or more(value)
    if problems:
        sys.exit("\n".join(f"{path}: {problem}" for problem in problems))
    return value


def run(*generators):
    """--write or --check the files of each generator, which returns their texts by path under ROOT."""
    if sys.argv[1:] not in (["--write"], ["--check"]):
        sys.exit(f"usage: python3 -I protocol/tools/{Path(sys.argv[0]).name} --write | --check")
    stale = []
    for generator in generators:
        for path, text in generator().items():
            file = ROOT / path
            if file.is_file() and file.read_text(encoding="utf-8") == text:
                continue
            if sys.argv[1] == "--write":
                file.write_text(text, encoding="utf-8", newline="\n")
            else:
                stale.append(f"stale: {path}; run python3 -I protocol/tools/gen_all.py --write")
    if stale:
        sys.exit("\n".join(stale))
