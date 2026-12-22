"""C12 platform-helper examples and ops.json (protocol/C12-platform-helper)."""
from pathlib import Path
import base64
import copy
import json
import random
import re
import subprocess
import sys
import unittest

C12 = Path(__file__).resolve().parents[2] / "C12-platform-helper"
CLIENT = Path(__file__).resolve().parents[3] / "app" / "electron" / "src" / "main" / "helper" / "client.ts"
sys.path.insert(0, str(C12))

from validate import check, check_spec, expand, fits, load_spec  # noqa: E402

# Feeds each [op, result JSON] to the shell's HelperConnection as the answer to a request of that op, on one connection
# until it breaks; prints [ok, error code, broke, whether the reply carries the result as sent] for each.
SHELL = """
const { HelperConnection } = await import(process.argv[1]);
let input = '';
for await (const chunk of process.stdin) input += chunk;
const out = [];
let connection = null, broke = true, id = 0;
for (const [op, result] of JSON.parse(input)) {
  if (broke) [connection, broke, id] = [new HelperConnection({ write: () => {}, onBroken: () => { broke = true; } }), false, 0];
  const reply = connection.request(op);
  connection.feed(Buffer.from(`{"v":1,"id":${++id},"ok":true,"result":${result}}\\n`));
  const r = await reply;
  out.push([r.ok, r.ok ? null : r.error.code, broke, r.ok && JSON.stringify(r.result) === JSON.stringify(JSON.parse(result))]);
}
process.stdout.write(JSON.stringify(out));
"""
SEEDS = range(8)
VALID = 4
# One value of each JSON kind. The shell leaves minimum, minLength and base64 to the helper, so these keep within every
# one ops.json sets; 7.5 is not whole, as JSON.parse reads 7.0 as the integer 7.
OTHERS = [None, True, 7, 7.5, "QUJD", [], {}]
TEXTS = ["a", "名前", "x y\n", "\u0000", "🙂" * 3, "C:\\Program Files\\工具"]


def read(path):
    return path.read_text(encoding="utf-8").splitlines(keepends=True)


def build(node, rng, depth=0):
    """A value that fits node, an expanded ops.json schema."""
    if "enum" in node:
        return rng.choice(node["enum"])
    kinds = node["type"] if isinstance(node["type"], list) else [node["type"]]
    kind = rng.choice(kinds)
    low = node.get("minimum", 0)
    if kind == "null":
        return None
    if kind == "boolean":
        return rng.random() < 0.5
    if kind == "integer":
        return rng.choice([low, rng.randint(low, 5000), 2 ** 60])
    if kind == "number":
        return rng.choice([low, low + rng.random() * 1e4, float(low + 3)])
    if kind == "string":
        return base64.b64encode(rng.randbytes(rng.randint(1, 5))).decode() if "contentEncoding" in node else rng.choice(TEXTS)
    if kind == "array":
        return [build(node["items"], rng, depth + 1) for _ in range(rng.randint(0, 3 if depth < 3 else 0))] if "items" in node else []
    required = node.get("required", [])
    return {key: build(child, rng, depth + 1) for key, child in node.get("properties", {}).items()
            if key in required or rng.random() < 0.5}


def places(value, node, path=()):
    """(path, schema, value) of value and of each value inside it that node describes."""
    yield path, node, value
    if isinstance(value, dict):
        for key, item in value.items():
            if key in node.get("properties", {}):
                yield from places(item, node["properties"][key], path + (key,))
    elif isinstance(value, list) and "items" in node:
        for index, item in enumerate(value):
            yield from places(item, node["items"], path + (index,))


def kinds(node):
    """The non-null kinds node takes, or its enum values."""
    if "enum" in node:
        return node["enum"]
    return [k for k in (node["type"] if isinstance(node["type"], list) else [node["type"]]) if k != "null"] or ["null"]


def full(node, turn):
    """A value that fits node with every optional key and one item in each array, of the turn-th kind at each place."""
    here = kinds(node)
    kind = here[turn % len(here)]
    if "enum" in node:
        return kind
    if kind == "null":
        return None
    low = node.get("minimum", 0)
    if kind == "array":
        return [full(node["items"], turn)] if "items" in node else []
    if kind == "object":
        return {key: full(child, turn) for key, child in node.get("properties", {}).items()}
    return {"boolean": True, "integer": low + 1, "number": low + 1.5, "string": "QUJD"}[kind]


def put(value, path, other):
    """A copy of value with other at path."""
    if not path:
        return copy.deepcopy(other)
    value = copy.deepcopy(value)
    parent = value
    for step in path[:-1]:
        parent = parent[step]
    parent[path[-1]] = copy.deepcopy(other)
    return value


def changes(value, node):
    """(how, value changed in one place) for every place in value: each of OTHERS there, each required key dropped,
    an unknown key or an item of each of OTHERS added."""
    for path, here_node, here in list(places(value, node)):
        for other in OTHERS:
            yield f"{path} -> {other!r}", put(value, path, other)
        if isinstance(here, dict):
            for key in here_node.get("required", []):
                yield f"{path} without {key}", put(value, path, {k: v for k, v in here.items() if k != key})
            for key in ("extra", "__proto__", "constructor"):
                for other in OTHERS:
                    yield f"{path} plus {key}: {other!r}", put(value, path, {**here, key: other})
        elif isinstance(here, list):
            for other in OTHERS:
                yield f"{path} plus {other!r}", put(value, path, [*here, other])


class C12Test(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.spec = load_spec()

    def test_spec_is_consistent(self):
        self.assertIsNone(check_spec(self.spec))

    def test_valid_examples_pass(self):
        paths = sorted(C12.glob("examples/ok-*.ndjson"))
        for path in paths:
            with self.subTest(path.name):
                self.assertIsNone(check(read(path), self.spec))

    def test_invalid_examples_are_refused(self):
        names = sorted(p.name for p in C12.glob("examples/bad-*.ndjson"))
        for name in names:
            with self.subTest(name):
                err = check(read(C12 / "examples" / name), self.spec)
                self.assertIsNotNone(err)

    def test_secure_names_follow_the_keywords_and_cover_each(self):
        keywords = self.spec["secure_keywords"]
        cases = json.loads((C12 / "examples" / "secure-names.json").read_text(encoding="utf-8"))["cases"]
        hit = set()
        for case in cases:
            names = f'{case.get("title", "")} {case.get("description", "")}'.lower()
            held = {k for k in keywords["substrings"] if k in names}
            held |= {w for w in keywords["words"] if re.search(f"(?<![a-z0-9]){w}(?![a-z0-9])", names)}
            hit |= held
            with self.subTest(names):
                self.assertEqual(bool(held), case["secure"])
        self.assertEqual(hit, set(keywords["substrings"]) | set(keywords["words"]))

    def test_the_shell_takes_exactly_the_results_validate_takes(self):
        """Every op result, from the examples, generated, or whole and changed in each place, gets the same verdict
        from the shell's HelperConnection as from validate.py; one it refuses answers that request alone with
        protocol_error."""
        ops, types = self.spec["ops"], self.spec["types"]
        cases = []  # (label, op, value)
        for path in sorted(C12.glob("examples/*.ndjson")):
            asked = {}
            for n, line in enumerate(read(path)):
                msg = json.loads(line)
                if "op" in msg:
                    asked[msg["id"]] = msg["op"]
                elif msg.get("ok") is True and asked.get(msg["id"]) in ops:
                    cases.append((f"{path.name}:{n}", asked[msg["id"]], msg.get("result")))
        for op, spec_op in ops.items():
            schema = expand(spec_op["result"], types)
            turns = max(len(kinds(node)) for _, node, _ in places(full(schema, 0), schema))
            for turn in range(turns):
                whole = full(schema, turn)
                cases.append((f"full {turn}", op, whole))
                cases.extend((f"full {turn} {how}", op, changed) for how, changed in changes(whole, schema))
        for seed in SEEDS:
            rng = random.Random(seed)
            for op, spec_op in ops.items():
                schema = expand(spec_op["result"], types)
                for _ in range(VALID):
                    cases.append((f"seed {seed} fitting", op, build(schema, rng)))
        texts = [json.dumps(value, ensure_ascii=False) for _, _, value in cases]
        run = subprocess.run(["node", "--input-type=module", "-e", SHELL, CLIENT.as_uri()],
                             input=json.dumps([[op, text] for (_, op, _), text in zip(cases, texts)]),
                             capture_output=True, text=True, encoding="utf-8")
        self.assertEqual(run.returncode, 0, run.stderr)
        verdicts = json.loads(run.stdout)
        self.assertEqual(len(verdicts), len(cases))
        seen = {op: set() for op in ops}
        for (label, op, _), text, (ok, code, broke, same) in zip(cases, texts, verdicts):
            value = json.loads(text)
            problem = fits(ops[op]["result"], value, f"{op}.result", types)
            seen[op].add(problem is None)
            where = f"{label} {op} {text}: validate.py says {problem or 'fits'}, the shell {code or 'ok'}"
            self.assertEqual(ok, problem is None, where)
            self.assertEqual(code, None if ok else "protocol_error", where)
            self.assertEqual(same, ok, where)
            if isinstance(value, dict):
                self.assertFalse(broke, where)
        self.assertEqual([op for op, verdicts in seen.items() if verdicts != {True, False}], [],
                         f"{len(ops)} ops x {len(SEEDS)} seeds: each op needs results taken and refused")

if __name__ == "__main__":
    unittest.main()
