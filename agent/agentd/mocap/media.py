"""Safe URL validation and bounded video fetching (direct stream, yt-dlp, or HTML video extraction) for agentd mocap."""
import html.parser
import ipaddress
import re
import shutil
import socket
import subprocess
import tempfile
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

from mocap.service import MAX_VIDEO_BYTES, MIN_SECONDS, MAX_SECONDS, ServiceError

MAX_URL_LEN = 2048
ALLOWED_SCHEMES = {"http", "https"}
DIRECT_VIDEO_EXTS = (".mp4", ".mov", ".webm", ".mkv", ".m4v", ".m3u8")
HTML_LIMIT = 512 * 1024
HTTP_TIMEOUT = 15.0
FFMPEG_TIMEOUT = 90.0
YTDLP_TIMEOUT = 30.0
USER_AGENT = "AgenticComplexMocap/1.0"


def _blocked_ip(ip_obj):
    return (
        ip_obj.is_private
        or ip_obj.is_loopback
        or ip_obj.is_link_local
        or ip_obj.is_multicast
        or ip_obj.is_reserved
        or ip_obj.is_unspecified
    )


def validate_video_url(raw_url):
    """Return normalized http(s) URL after SSRF IP check, or raise ServiceError('invalid_url' | 'url_blocked')."""
    if not isinstance(raw_url, str):
        raise ServiceError("invalid_url")
    url = raw_url.strip()
    if not url or len(url) > MAX_URL_LEN:
        raise ServiceError("invalid_url")
    parsed = urllib.parse.urlsplit(url)
    if parsed.scheme.lower() not in ALLOWED_SCHEMES or not parsed.hostname or parsed.username or parsed.password:
        raise ServiceError("invalid_url")
    host = parsed.hostname
    if host.lower() == "localhost":
        raise ServiceError("url_blocked")
    try:
        ip_literal = ipaddress.ip_address(host)
        if _blocked_ip(ip_literal):
            raise ServiceError("url_blocked")
    except ValueError:
        try:
            infos = socket.getaddrinfo(host, parsed.port or (443 if parsed.scheme.lower() == "https" else 80), type=socket.SOCK_STREAM)
        except OSError as exc:
            raise ServiceError("video_download_failed") from exc
        if not infos:
            raise ServiceError("video_download_failed")
        for _, _, _, _, sockaddr in infos:
            addr = sockaddr[0].split("%", 1)[0]
            try:
                if _blocked_ip(ipaddress.ip_address(addr)):
                    raise ServiceError("url_blocked")
            except ValueError:
                pass
    return url


def _find_tool(name, mac_fallbacks=()):
    hit = shutil.which(name)
    if hit:
        return hit
    for p in mac_fallbacks:
        if Path(p).is_file():
            return p
    return None


class _VideoHtmlParser(html.parser.HTMLParser):
    def __init__(self):
        super().__init__()
        self.candidates = []

    def handle_starttag(self, tag, attrs):
        d = {k.lower(): (v or "").strip() for k, v in attrs if k}
        t = tag.lower()
        if t == "meta":
            key = (d.get("property") or d.get("name") or "").lower()
            if key in ("og:video", "og:video:url", "og:video:secure_url", "twitter:player:stream") and d.get("content"):
                self.candidates.append(d["content"])
        elif t in ("video", "source") and d.get("src"):
            self.candidates.append(d["src"])


def extract_video_url_from_html(html_text, base_url):
    """Extract first plausible direct video URL embedded in HTML markup, else None."""
    parser = _VideoHtmlParser()
    parser.feed(html_text)
    for raw in parser.candidates:
        resolved = urllib.parse.urljoin(base_url, raw)
        if urllib.parse.urlsplit(resolved).scheme.lower() in ALLOWED_SCHEMES:
            return resolved
    for m in re.finditer(r"""https?://[^\s"'<>\\]+?\.(?:mp4|m3u8|webm|mov)(?:\?[^\s"'<>\\]*)?""", html_text, re.I):
        return m.group(0).replace("\\u0026", "&")
    return None


def _probe_content_type(url):
    path_lower = urllib.parse.urlsplit(url).path.lower()
    if any(path_lower.endswith(ext) for ext in DIRECT_VIDEO_EXTS):
        return "video/direct", None
    req = urllib.request.Request(url, method="GET", headers={"User-Agent": USER_AGENT})
    try:
        with urllib.request.urlopen(req, timeout=HTTP_TIMEOUT) as resp:
            ctype = (resp.headers.get("Content-Type") or "").split(";", 1)[0].strip().lower()
            if ctype.startswith("video/") or "mpegurl" in ctype or ctype == "application/octet-stream":
                return ctype, None
            if "html" in ctype or not ctype:
                raw = resp.read(HTML_LIMIT)
                return "text/html", raw.decode("utf-8", errors="replace")
            return ctype, None
    except urllib.error.HTTPError as exc:
        if exc.code in (401, 403, 404, 410):
            raise ServiceError("video_download_failed") from exc
        return "", None
    except Exception:
        return "", None


def _clip_with_ffmpeg(ffmpeg_bin, media_url, out_path, max_seconds):
    dur = f"{min(max(float(max_seconds), MIN_SECONDS), MAX_SECONDS) + 0.5:.2f}"
    cmd = [
        ffmpeg_bin,
        "-y",
        "-loglevel", "error",
        "-t", dur,
        "-i", media_url,
        "-an",
        "-c:v", "libx264",
        "-preset", "ultrafast",
        "-crf", "24",
        "-vf", "scale=min(960\\,iw):-2",
        "-r", "30",
        "-movflags", "+faststart",
        str(out_path),
    ]
    res = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=FFMPEG_TIMEOUT)
    if res.returncode != 0 or not out_path.is_file() or out_path.stat().st_size <= 0:
        raise ServiceError("video_download_failed")


def fetch_video_url(url, *, max_seconds=15.0, max_bytes=MAX_VIDEO_BYTES):
    """Resolve and transcode-clip a remote web/video URL into bounded MP4 bytes."""
    clean_url = validate_video_url(url)
    ffmpeg_bin = _find_tool("ffmpeg", ("/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg"))
    if not ffmpeg_bin:
        raise ServiceError("ffmpeg_missing")

    ctype, html_snippet = _probe_content_type(clean_url)
    stream_url = None
    if ctype.startswith("video/") or "mpegurl" in ctype or ctype == "application/octet-stream":
        stream_url = clean_url
    else:
        ytdlp_bin = _find_tool("yt-dlp", ("/opt/homebrew/bin/yt-dlp", "/usr/local/bin/yt-dlp"))
        if ytdlp_bin:
            proc = subprocess.run(
                [
                    ytdlp_bin,
                    "--no-playlist",
                    "-f", "best[height<=720][ext=mp4]/bestvideo[height<=720]/best",
                    "--get-url",
                    clean_url,
                ],
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=YTDLP_TIMEOUT,
            )
            if proc.returncode == 0:
                lines = [ln.strip() for ln in proc.stdout.splitlines() if ln.strip().startswith(("http://", "https://"))]
                if lines:
                    stream_url = validate_video_url(lines[0])
        if stream_url is None and html_snippet:
            extracted = extract_video_url_from_html(html_snippet, clean_url)
            if extracted:
                stream_url = validate_video_url(extracted)
        if stream_url is None:
            raise ServiceError("yt_dlp_required" if not ytdlp_bin else "video_download_failed")

    with tempfile.TemporaryDirectory(prefix="mocap-url-") as tmp_dir:
        out_path = Path(tmp_dir) / "clip.mp4"
        try:
            _clip_with_ffmpeg(ffmpeg_bin, stream_url, out_path, max_seconds)
        except subprocess.TimeoutExpired as exc:
            raise ServiceError("timeout") from exc
        data = out_path.read_bytes()
    if not data or len(data) > max_bytes:
        raise ServiceError("invalid_video_size")
    return data, ".mp4"
