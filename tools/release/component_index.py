#!/usr/bin/env python3
"""Pack C11 component directories into archives agentd's component store installs, and write the signed
components-index.json that lists them. Needs cryptography: run it with agentd's python.

  keygen --out <path>                   an Ed25519 key pair: the private key as PKCS#8 PEM, the public key on stdout
  pack <component dir> --out <dir>      <id>-<version>-<platform>.tar.gz; its index entry without url on stdout
  index --entry <json> ... --base-url <https url> --key <pem> --out <dir>
                                        components-index.json and components-index.json.sig
"""
import argparse
import base64
from datetime import datetime, timezone
import gzip
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import sys
import tarfile

from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

sys.path.insert(0, str(Path(__file__).resolve().parent))
from component_manifest import EXCLUDED, _tree, c11

# agentd/components/index.py's rules, which this tool cannot import; tests/test_component_index.py keeps them equal.
SCHEMA = "endfield-component-index/v1"
ID = re.compile(r"[a-z][a-z0-9._-]{0,63}")
INTERFACE = re.compile(r"[A-Z][A-Za-z0-9.-]{0,63}")
VERSION = re.compile(r"[0-9]+(?:\.[0-9]+)*")
SHA256 = re.compile(r"[0-9a-f]{64}")
PLATFORMS = ("macos-arm64", "windows-x64")
KINDS = ("engine", "runtime", "weights")
TEXT_FIELDS = ("title", "description", "publisher")
INDEX = "components-index.json"


def archive_name(doc):
    return f"{doc['id']}-{doc['version']}-{doc['platform']}.tar.gz"


def keygen(out):
    """Writes a new private key to out (0600, never over an existing file); returns the raw public key as hex."""
    key = Ed25519PrivateKey.generate()
    pem = key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8,
                            serialization.NoEncryption())
    try:
        fd = os.open(out, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    except FileExistsError:
        raise ValueError(f"{out} exists; keygen never overwrites a key") from None
    with os.fdopen(fd, "wb") as stream:
        os.fchmod(stream.fileno(), 0o600)
        stream.write(pem)
    return key.public_key().public_bytes(serialization.Encoding.Raw, serialization.PublicFormat.Raw).hex()


def load_key(path):
    key = serialization.load_pem_private_key(Path(path).read_bytes(), password=None)
    if not isinstance(key, Ed25519PrivateKey):
        raise ValueError(f"{path} is not an Ed25519 private key")
    return key


def _members(component):
    """(archive path below the top, file path) of component.json, payload/ and what payload/ holds, in UTF-8 byte
    order; ValueError for a symlink or anything but a regular file or directory, which the store's unpack refuses."""
    found = [("component.json", component / "component.json"), ("payload", component / "payload")]
    for directory, dirnames, filenames in os.walk(component / "payload", followlinks=False):
        dirnames[:] = [name for name in dirnames if name not in EXCLUDED]
        for name in dirnames + filenames:
            path = Path(directory, name)
            relative = path.relative_to(component).as_posix()
            if name not in EXCLUDED and relative != "payload/component.json":
                found.append((relative, path))
    for relative, path in found:
        mode = path.lstat().st_mode
        if stat.S_ISLNK(mode):
            raise ValueError(f"{relative} is a symlink; the component store accepts no links")
        if not (stat.S_ISREG(mode) or stat.S_ISDIR(mode)):
            raise ValueError(f"{relative} is not a regular file or directory")
        if "\\" in relative:
            raise ValueError(f"{relative} has a backslash in its name")
    return sorted(found, key=lambda item: item[0].encode("utf-8"))


def _info(name, path):
    """A TarInfo with fixed time and owners; 0755 for directories and executables, else 0644."""
    info = tarfile.TarInfo(name)
    mode = path.lstat().st_mode
    info.type = tarfile.DIRTYPE if stat.S_ISDIR(mode) else tarfile.REGTYPE
    info.mode = 0o755 if stat.S_ISDIR(mode) or mode & 0o111 else 0o644
    info.size = 0 if stat.S_ISDIR(mode) else path.lstat().st_size
    info.mtime, info.uid, info.gid, info.uname, info.gname = 0, 0, 0, "", ""
    return info


def pack(component, out, kind=None, title=None, description=None, publisher=None):
    """Writes component's archive into out and returns its index entry without url."""
    component = Path(component).resolve()
    try:
        doc = json.loads((component / "component.json").read_bytes())
    except (OSError, ValueError) as error:
        raise ValueError(f"{component / 'component.json'}: {error}") from None
    if error := c11.check_component(doc):
        raise ValueError(error)
    if not (component / "payload").is_dir():
        raise ValueError(f"{component / 'payload'} is not a directory")
    members = _members(component)
    if _tree(component / "payload") != (doc["tree_sha256"], doc["files"], doc["bytes"]):
        raise ValueError("payload/ does not match component.json's tree_sha256, files and bytes")
    name = archive_name(doc)
    top = name.removesuffix(".tar.gz")
    out = Path(out)
    out.mkdir(parents=True, exist_ok=True)
    partial = out / (name + ".partial")
    with open(partial, "wb") as raw, gzip.GzipFile(filename="", mode="wb", fileobj=raw, mtime=0) as compressed, \
            tarfile.open(fileobj=compressed, mode="w", format=tarfile.PAX_FORMAT) as archive:
        archive.addfile(_info(top, component))
        for relative, path in members:
            info = _info(f"{top}/{relative}", path)
            if info.isdir():
                archive.addfile(info)
            else:
                with open(path, "rb") as stream:
                    archive.addfile(info, stream)
    os.replace(partial, out / name)
    data = (out / name).read_bytes()
    entry = {"id": doc["id"], "version": doc["version"], "platform": doc["platform"]}
    for key, value in (("kind", kind), ("title", title), ("description", description), ("publisher", publisher)):
        if value is not None:
            entry[key] = value
    return {**entry, "bytes": len(data), "sha256": hashlib.sha256(data).hexdigest(),
            "tree_sha256": doc["tree_sha256"], "requires": doc["requires"]}


def _check(doc):
    """The first field agentd's index would reject in doc, None when it takes it."""
    text = lambda key: isinstance(doc.get(key), str)  # noqa: E731
    url, requires = doc.get("url"), doc.get("requires")
    checks = (
        ("id", text("id") and ID.fullmatch(doc["id"])),
        ("version", text("version") and VERSION.fullmatch(doc["version"])),
        ("platform", doc.get("platform") in PLATFORMS),
        ("kind", doc.get("kind") in KINDS),
        *((key, text(key)) for key in TEXT_FIELDS),
        ("bytes", type(doc.get("bytes")) is int and doc["bytes"] > 0),
        ("url", isinstance(url, str) and url.startswith("https://") and url.endswith(".tar.gz")),
        ("sha256", text("sha256") and SHA256.fullmatch(doc["sha256"])),
        ("tree_sha256", text("tree_sha256") and SHA256.fullmatch(doc["tree_sha256"])),
        ("requires", isinstance(requires, dict)
         and all(isinstance(k, str) and (INTERFACE.fullmatch(k) or ID.fullmatch(k))
                 and isinstance(v, str) and VERSION.fullmatch(v) for k, v in requires.items())),
        ("revoked", doc.get("revoked") is None or isinstance(doc["revoked"], str) and doc["revoked"]),
    )
    return next((key for key, ok in checks if not ok), None)


def index(entries, base_url, key, out):
    """Writes out/components-index.json listing the entry files' entries, each at base_url + its archive name, and its
    signature out/components-index.json.sig by the private key file key."""
    if not base_url.startswith("https://"):
        raise ValueError(f"--base-url {base_url!r} is not https")
    base_url = base_url if base_url.endswith("/") else base_url + "/"
    components, seen = [], set()
    for path in entries:
        doc = json.loads(Path(path).read_bytes())
        if not isinstance(doc, dict):
            raise ValueError(f"{path}: not an object")
        if all(isinstance(doc.get(key), str) for key in ("id", "version", "platform")):
            doc["url"] = base_url + archive_name(doc)
        if field := _check(doc):
            raise ValueError(f"{path}: entry {doc.get('id')!r}: field {field} is missing or malformed")
        identity = (doc["id"], doc["version"], doc["platform"])
        if identity in seen:
            raise ValueError(f"{path}: {'-'.join(identity)} is listed twice")
        seen.add(identity)
        components.append(doc)
    components.sort(key=lambda doc: (doc["id"], doc["version"]))
    raw = (json.dumps({"schema": SCHEMA, "generated_at": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
                       "components": components}, ensure_ascii=False, indent=2) + "\n").encode("utf-8")
    signature = base64.b64encode(load_key(key).sign(raw)).decode("ascii") + "\n"
    out = Path(out)
    out.mkdir(parents=True, exist_ok=True)
    (out / INDEX).write_bytes(raw)
    (out / (INDEX + ".sig")).write_text(signature, encoding="ascii")


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    commands = parser.add_subparsers(dest="command", required=True)
    command = commands.add_parser("keygen", help="write a new Ed25519 private key and print its raw public key")
    command.add_argument("--out", type=Path, required=True, help="the private key file to create")
    command = commands.add_parser("pack", help="archive a C11 component directory and print its index entry")
    command.add_argument("component", type=Path, help="a directory holding component.json and payload/")
    command.add_argument("--out", type=Path, required=True, help="where the archive is written")
    command.add_argument("--kind", choices=KINDS)
    for name in TEXT_FIELDS:
        command.add_argument(f"--{name}")
    command = commands.add_parser("index", help="write and sign components-index.json")
    command.add_argument("--entry", type=Path, action="extend", nargs="+", required=True,
                         help="a JSON file holding one entry pack printed")
    command.add_argument("--base-url", required=True, help="the https URL the archives are published under")
    command.add_argument("--key", type=Path, required=True, help="the private key file keygen wrote")
    command.add_argument("--out", type=Path, required=True)
    args = parser.parse_args(argv)
    try:
        if args.command == "keygen":
            print(keygen(args.out))
        elif args.command == "pack":
            print(json.dumps(pack(args.component, args.out, args.kind, args.title, args.description, args.publisher),
                             ensure_ascii=False))
        else:
            index(args.entry, args.base_url, args.key, args.out)
    except (OSError, ValueError) as error:
        sys.exit(f"{args.command}: {error}")


if __name__ == "__main__":
    main()
