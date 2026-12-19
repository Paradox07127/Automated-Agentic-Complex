import email.message
import io
import json
import threading
import unittest
import urllib.error

import support  # noqa: F401

from components.index import Index

INDEX_URL = "https://components.example/components-index.json"
HERE = "macos-arm64"


def entry(id="engine.gsv", version="1.0.0", platform=HERE, **fields):
    return {"id": id, "version": version, "platform": platform, "kind": "engine", "title": "GSV",
            "description": "speech engine", "bytes": 10, "url": f"https://components.example/{id}-{version}.tar.gz",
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

    def test_good_index_is_ready(self):
        index = self.index(listing([entry(), entry("runtime.node", kind="runtime")]))
        status = index.status()
        self.assertEqual((status["state"], status["reason"], status["url_set"]), ("ready", None, True))
        self.assertRegex(status["at"], r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$")
        self.assertEqual([e["id"] for e in index.entries()], ["engine.gsv", "runtime.node"])
        self.assertEqual(index.entries()[0], {**entry(), "revoked": None})
        self.assertTrue(index.installable(index.entry("engine.gsv", "1.0.0")))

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

    def test_an_index_the_server_does_not_have_is_unpublished_and_a_lost_connection_is_fetch(self):
        files = listing([entry()])
        index = self.index(files)
        index._opener = FakeOpener({})
        index.refresh()
        self.assertEqual((index.status()["state"], index.status()["reason"]), ("failed", "unpublished"))
        self.assertEqual([e["id"] for e in index.entries()], ["engine.gsv"])

        class Offline:
            def open(self, request, timeout=None):
                raise urllib.error.URLError("no route")
        index._opener = Offline()
        index.refresh()
        self.assertEqual((index.status()["state"], index.status()["reason"]), ("failed", "fetch"))

    def test_a_bad_entry_fails_the_whole_index(self):
        for bad, reason in ((entry(url="http://components.example/x.tar.gz"), "entry:engine.gsv"),
                            (entry(sha256="A" * 64), "entry:engine.gsv"),
                            (entry(version="1.0-beta"), "entry:engine.gsv"),
                            (entry(platform="linux-x64"), "entry:engine.gsv"),
                            (entry(id="Engine"), "entry:Engine"),
                            ({k: v for k, v in entry().items() if k != "id"}, "entry:1"),
                            (entry(revoked=""), "entry:engine.gsv")):
            with self.subTest(reason=reason, bad=bad):
                index = self.index(listing([entry("runtime.node"), bad]))
                self.assertEqual((index.status()["state"], index.status()["reason"]), ("failed", reason))
                self.assertEqual(index.entries(), [])

    def test_revoked_and_other_platform_entries_are_not_installable(self):
        index = self.index(listing([entry(revoked="crashes on start"), entry("runtime.node", platform="windows-x64")]))
        self.assertEqual(index.status()["state"], "ready")

    def test_oversized_index_fails_as_fetch(self):
        from components.index import MAX_INDEX_BYTES
        index = self.index({INDEX_URL: b"{" + b" " * MAX_INDEX_BYTES})
        self.assertEqual((index.status()["state"], index.status()["reason"]), ("failed", "fetch"))
        self.assertFalse(index.installable(index.entry("engine.gsv", "1.0.0")))
        self.assertFalse(index.installable(index.entry("runtime.node", "1.0.0")))

    def test_entry_prefers_this_platform(self):
        index = self.index(listing([entry(platform="windows-x64"), entry()]))
        self.assertEqual(index.entry("engine.gsv", "1.0.0")["platform"], HERE)
        self.assertIsNone(index.entry("engine.gsv", "2.0.0"))

    def test_without_url_the_index_is_absent(self):
        opener = FakeOpener({})
        index = Index(None, HERE, opener)
        index.refresh()
        self.assertEqual(index.status(), {"state": "absent", "reason": None, "at": None, "url_set": False})
        self.assertEqual(opener.urls, [])

    def test_state_is_loading_while_fetching(self):
        gate = threading.Event()
        index = Index(INDEX_URL, HERE, FakeOpener(listing([entry()]), held={INDEX_URL}, gate=gate))
        thread = threading.Thread(target=index.refresh)
        thread.start()
        support.until(self, lambda: index.status()["state"] == "loading")
        gate.set()
        thread.join(5)
        self.assertEqual(index.status()["state"], "ready")

    def test_oversized_index_fails_as_fetch(self):
        from components.index import MAX_INDEX_BYTES
        index = self.index({INDEX_URL: b"{" + b" " * MAX_INDEX_BYTES})
        self.assertEqual((index.status()["state"], index.status()["reason"]), ("failed", "fetch"))


if __name__ == "__main__":
    unittest.main()
