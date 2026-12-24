"""A component index and an opener that serves it, for the component tests."""
import email.message
import io
import json
import urllib.error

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
    def __init__(self, data, start=0):
        super().__init__(data[start:])
        self.status = 206 if start else 200
        self.headers = email.message.Message()
        self.headers["Content-Range"] = f"bytes {start}-{len(data) - 1}/{len(data)}"


class FakeOpener:
    """A urllib opener over {url: bytes}; an unknown url answers 404. gate: an Event a url in held waits for. cut: the first
    answer ends after so many bytes and none follows."""

    def __init__(self, files, held=(), gate=None, cut=None):
        self.files, self.held, self.gate, self.cut = dict(files), set(held), gate, cut
        self.urls, self.starts = [], []

    def open(self, request, timeout=None):
        url = request.full_url
        self.urls.append(url)
        if url in self.held:
            self.gate.wait(10)
        if url not in self.files:
            raise urllib.error.HTTPError(url, 404, "not found", email.message.Message(), io.BytesIO())
        start = int(request.get_header("Range", "bytes=0-")[len("bytes="):-1])
        self.starts.append(start)
        if self.cut is not None:
            return Response(self.files.pop(url)[:self.cut])
        return Response(self.files[url], start)
