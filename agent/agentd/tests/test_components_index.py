import email.message
import io
import json
import unittest
import urllib.error

import support  # noqa: F401

from components.index import Index

INDEX_URL = "https://components.example/components-index.json"
HERE = "macos-arm64"


def entry(id="engine.gsv", version="1.0.0", platform=HERE, **fields):
    return {"id": id, "version": version, "platform": platform, "kind": "engine", "title": "GSV",
            "description": "speech engine", "bytes": 10, "installed_bytes": 10, "url": f"https://components.example/{id}-{version}.tar.gz",
            "sha256": "a" * 64, "requires": {"runtime.python": "3.13.9"},
            "publisher": "test", **fields}


def listing(entries, url=INDEX_URL):
    """{url: index bytes} for FakeOpener."""
    return {url: json.dumps({"schema": "endfield-component-index/v1", "generated_at": "2026-12-01T00:00:00Z",
                             "components": entries}).encode()}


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
    def index(self, files, url=INDEX_URL):
        index = Index(url, HERE, FakeOpener(files))
        index.refresh()
        return index

    def test_a_failed_fetch_or_bad_document_keeps_the_last_good_index(self):
        files = listing([entry()])
        index = self.index(files)
        for broken, reason in (({}, "unpublished"), ({INDEX_URL: b"{"}, "document"),
                               ({INDEX_URL: files[INDEX_URL].replace(b"endfield-component-index/v1", b"other")},
                                "document")):
            with self.subTest(reason=reason):
                index._opener = FakeOpener(broken)
                index.refresh()
                self.assertEqual((index.status()["state"], index.status()["reason"]), ("failed", reason))
                self.assertEqual([e["id"] for e in index.entries()], ["engine.gsv"])

    def test_revoked_and_other_platform_entries_are_not_installable(self):
        index = self.index(listing([entry(revoked="crashes on start"), entry("runtime.node", platform="windows-x64"),
                                    entry("runtime.python")]))
        self.assertEqual(index.status()["state"], "ready")
        self.assertEqual([(e["id"], index.installable(e)) for e in index.entries()],
                         [("engine.gsv", False), ("runtime.node", False), ("runtime.python", True)])

    def test_oversized_index_fails_as_fetch(self):
        from components.index import MAX_INDEX_BYTES
        index = self.index({INDEX_URL: b"{" + b" " * MAX_INDEX_BYTES})
        self.assertEqual((index.status()["state"], index.status()["reason"]), ("failed", "fetch"))


if __name__ == "__main__":
    unittest.main()
