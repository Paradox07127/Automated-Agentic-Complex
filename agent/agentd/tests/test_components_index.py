import argparse
import base64
import email.message
import io
import json
import threading
import unittest
import urllib.error

import support  # noqa: F401

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat

from components.index import Index
from daemon.main import component_key

INDEX_URL = "https://components.example/components-index.json"
HERE = "macos-arm64"


def raw_key(private):
    return private.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw)


def entry(id="engine.gsv", version="1.0.0", platform=HERE, **fields):
    return {"id": id, "version": version, "platform": platform, "kind": "engine", "title": "GSV",
            "description": "speech engine", "bytes": 10, "url": f"https://components.example/{id}-{version}.tar.gz",
            "sha256": "a" * 64, "tree_sha256": "b" * 64, "requires": {"runtime.python": "3.13.9"},
            "publisher": "test", **fields}


def signed(entries, private, url=INDEX_URL):
    """{url: index bytes, url.sig: its base64 signature} for FakeOpener."""
    raw = json.dumps({"schema": "endfield-component-index/v1", "generated_at": "2026-12-01T00:00:00Z",
                      "components": entries}).encode()
    return {url: raw, url + ".sig": base64.b64encode(private.sign(raw))}


class Response(io.BytesIO):
    def __init__(self, data):
        super().__init__(data)
        self.status = 200
        self.headers = email.message.Message()


class FakeOpener:
    """A urllib opener over {url: bytes}; an unknown url answers 404. gate: an Event a url in held waits for."""

    def __init__(self, files, held=(), gate=None):
        self.files, self.held, self.gate = dict(files), set(held), gate
        self.urls = []

    def open(self, request, timeout=None):
        url = request.full_url
        self.urls.append(url)
        if url in self.held:
            self.gate.wait(10)
        if url not in self.files:
            raise urllib.error.HTTPError(url, 404, "not found", email.message.Message(), io.BytesIO())
        return Response(self.files[url])


class IndexTest(unittest.TestCase):
    def setUp(self):
        self.private = Ed25519PrivateKey.generate()

    def index(self, files, keys=None, url=INDEX_URL):
        index = Index(url, [raw_key(self.private)] if keys is None else keys, HERE, FakeOpener(files))
        index.refresh()
        return index

    def test_good_index_is_ready(self):
        index = self.index(signed([entry(), entry("runtime.node", kind="runtime")], self.private))
        status = index.status()
        self.assertEqual((status["state"], status["reason"], status["url_set"]), ("ready", None, True))
        self.assertRegex(status["at"], r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$")
        self.assertEqual([e["id"] for e in index.entries()], ["engine.gsv", "runtime.node"])
        self.assertEqual(index.entries()[0], {**entry(), "revoked": None})
        self.assertTrue(index.installable(index.entry("engine.gsv", "1.0.0")))

    def test_bad_signature_fails_and_keeps_the_last_good_index(self):
        files = signed([entry()], self.private)
        index = self.index(files)
        files[INDEX_URL + ".sig"] = base64.b64encode(Ed25519PrivateKey.generate().sign(files[INDEX_URL]))
        index._opener = FakeOpener(files)
        index.refresh()
        self.assertEqual((index.status()["state"], index.status()["reason"]), ("failed", "signature"))
        self.assertEqual([e["id"] for e in index.entries()], ["engine.gsv"])

    def test_changed_index_bytes_fail_the_signature(self):
        files = signed([entry()], self.private)
        files[INDEX_URL] = files[INDEX_URL].replace(b'"bytes": 10', b'"bytes": 11')
        index = self.index(files)
        self.assertEqual((index.status()["state"], index.status()["reason"]), ("failed", "signature"))
        self.assertEqual(index.entries(), [])

    def test_missing_signature_fails(self):
        files = signed([entry()], self.private)
        del files[INDEX_URL + ".sig"]
        self.assertEqual(self.index(files).status()["reason"], "fetch")
        files[INDEX_URL + ".sig"] = b"not base64!"
        self.assertEqual(self.index(files).status()["reason"], "signature")

    def test_no_trusted_key_fails(self):
        index = self.index(signed([entry()], self.private), keys=())
        self.assertEqual((index.status()["state"], index.status()["reason"]), ("failed", "no_trusted_key"))
        self.assertEqual(index.entries(), [])

    def test_a_bad_entry_fails_the_whole_index(self):
        for bad, reason in ((entry(url="http://components.example/x.tar.gz"), "entry:engine.gsv"),
                            (entry(sha256="A" * 64), "entry:engine.gsv"),
                            (entry(version="1.0-beta"), "entry:engine.gsv"),
                            (entry(platform="linux-x64"), "entry:engine.gsv"),
                            (entry(id="Engine"), "entry:Engine"),
                            ({k: v for k, v in entry().items() if k != "id"}, "entry:1"),
                            (entry(revoked=""), "entry:engine.gsv")):
            with self.subTest(reason=reason, bad=bad):
                index = self.index(signed([entry("runtime.node"), bad], self.private))
                self.assertEqual((index.status()["state"], index.status()["reason"]), ("failed", reason))
                self.assertEqual(index.entries(), [])

    def test_revoked_and_other_platform_entries_are_not_installable(self):
        index = self.index(signed([entry(revoked="crashes on start"), entry("runtime.node", platform="windows-x64")],
                                  self.private))
        self.assertEqual(index.status()["state"], "ready")
        self.assertFalse(index.installable(index.entry("engine.gsv", "1.0.0")))
        self.assertFalse(index.installable(index.entry("runtime.node", "1.0.0")))

    def test_entry_prefers_this_platform(self):
        index = self.index(signed([entry(platform="windows-x64"), entry()], self.private))
        self.assertEqual(index.entry("engine.gsv", "1.0.0")["platform"], HERE)
        self.assertIsNone(index.entry("engine.gsv", "2.0.0"))

    def test_without_url_the_index_is_absent(self):
        opener = FakeOpener({})
        index = Index(None, [raw_key(self.private)], HERE, opener)
        index.refresh()
        self.assertEqual(index.status(), {"state": "absent", "reason": None, "at": None, "url_set": False})
        self.assertEqual(opener.urls, [])

    def test_state_is_loading_while_fetching(self):
        gate = threading.Event()
        index = Index(INDEX_URL, [raw_key(self.private)], HERE,
                      FakeOpener(signed([entry()], self.private), held={INDEX_URL}, gate=gate))
        thread = threading.Thread(target=index.refresh)
        thread.start()
        support.until(self, lambda: index.status()["state"] == "loading")
        gate.set()
        thread.join(5)
        self.assertEqual(index.status()["state"], "ready")

    def test_component_key_argument(self):
        key = raw_key(self.private)
        self.assertEqual(component_key(key.hex()), key)
        for bad in ("zz" * 32, key.hex()[:-2], key.hex() + "00"):
            with self.subTest(bad=bad), self.assertRaises(argparse.ArgumentTypeError):
                component_key(bad)


if __name__ == "__main__":
    unittest.main()
