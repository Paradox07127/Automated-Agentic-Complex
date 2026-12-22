"""Open installed applications by display name, or a web page in the user's default browser."""
import json
import os
from pathlib import Path
import plistlib
import re
import subprocess
import sys
from xml.parsers.expat import ExpatError


def applications():
    if sys.platform == "win32":
        # Start's localized application IDs, including Store apps. Never interpolate the requested name.
        system = Path(os.environ["SystemRoot"]) / "System32"
        ps = system / "WindowsPowerShell/v1.0/powershell.exe"
        result = subprocess.run([str(ps), "-NoProfile", "-NonInteractive", "-Command",
                                 "[Console]::OutputEncoding=[Text.UTF8Encoding]::new();"
                                 "Get-StartApps | ConvertTo-Json -Compress"], capture_output=True,
                                creationflags=subprocess.CREATE_NO_WINDOW, check=True, timeout=8)
        apps = json.loads(result.stdout.decode("utf-8-sig"))
        for item in apps if isinstance(apps, list) else [apps]:
            if item and item.get("Name") and item.get("AppID"):
                yield item["Name"], item["AppID"], item["AppID"]
    elif sys.platform == "darwin":
        # Launch Services receives only an installed bundle path. Include system utilities and user installs.
        for root in (Path("/System/Applications"), Path("/Applications"), Path.home() / "Applications"):
            for pattern in ("*.app", "*/*.app"):
                for app in root.glob(pattern):
                    if not app.is_dir() or app.parent.suffix == ".app":
                        continue
                    try:
                        with (app / "Contents/Info.plist").open("rb") as f:
                            info = plistlib.load(f)
                        bundle = info.get("CFBundleIdentifier")
                        yield app.stem, str(app), bundle
                        for key in ("CFBundleDisplayName", "CFBundleName"):
                            if isinstance(info.get(key), str):
                                yield info[key], str(app), bundle
                    except (OSError, ValueError, AttributeError, plistlib.InvalidFileException, ExpatError):
                        continue
                    for name in _localized_names(app / "Contents/Resources"):
                        yield name, str(app), bundle


_LANGUAGES = ("zh_CN", "zh-Hans", "zh_TW", "zh-Hant", "zh_HK", "ja", "en", "Base")
_KEYS = ("CFBundleDisplayName", "CFBundleName")
_STRINGS_ENTRY = re.compile(r'^[ \t]*"?(CFBundleDisplayName|CFBundleName)"?[ \t]*=[ \t]*"((?:[^"\\]|\\.)*)"[ \t]*;', re.M)


def _localized_names(resources):
    """Finder's names in Chinese, Japanese and English: InfoPlist.loctable, else <lang>.lproj/InfoPlist.strings."""
    tables = []
    try:
        loctable = plistlib.loads((resources / "InfoPlist.loctable").read_bytes())
        tables = [loctable.get(lang) for lang in _LANGUAGES]
    except (OSError, ValueError, AttributeError, plistlib.InvalidFileException, ExpatError):
        pass
    for lang in _LANGUAGES:
        try:
            raw = (resources / f"{lang}.lproj/InfoPlist.strings").read_bytes()
            if raw.startswith(b"bplist"):
                tables.append(plistlib.loads(raw))
            else:
                text = raw.decode("utf-16" if raw[:2] in (b"\xff\xfe", b"\xfe\xff") else "utf-8-sig")
                tables.append({key: value.replace('\\"', '"').replace("\\\\", "\\")
                               for key, value in _STRINGS_ENTRY.findall(text)})
        except (OSError, ValueError, AttributeError, plistlib.InvalidFileException, ExpatError):
            continue
    for table in tables:
        for key in _KEYS:
            value = table.get(key) if isinstance(table, dict) else None
            if isinstance(value, str) and value.strip():
                yield value.strip()


def launch(target, *, website):
    if sys.platform == "win32":
        os.startfile(target if website else "shell:AppsFolder\\" + target)
    elif sys.platform == "darwin":
        subprocess.run(["/usr/bin/open", target] if website else ["/usr/bin/open", "-a", target],
                       check=True, timeout=5, capture_output=True)
    else:
        raise OSError("unsupported platform")
