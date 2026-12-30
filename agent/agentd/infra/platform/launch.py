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
        # Never interpolate the requested name.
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
        core = Path("/System/Library/CoreServices")
        roots = Path("/System/Applications"), core / "Applications", Path("/Applications"), Path.home() / "Applications"
        for app in (core / "Finder.app", *(app for root in roots for pattern in ("*.app", "*/*.app") for app in root.glob(pattern))):
            if not app.is_dir() or app.parent.suffix == ".app":
                continue
            try:
                with (app / "Contents/Info.plist").open("rb") as f:
                    info = plistlib.load(f)
                bundle = info.get("CFBundleIdentifier")
                yield app.stem, str(app), bundle
                for key in _KEYS:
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
    else:
        subprocess.run(["/usr/bin/open", target] if website else ["/usr/bin/open", "-a", target],
                       check=True, timeout=5, capture_output=True)


# maa-cli: the names its packages give the program (winget: maa-cli), and its connections to a game on this system, the usual one first.
MAA_NAMES = ("maa", "maa-cli") if sys.platform == "win32" else ("maa",)
MAA_PRESETS = ("ADB", "Androws") if sys.platform == "win32" else ("PlayCover", "MuMuPro", "ADB")


def program_in(folder, name):
    """The program `name` in folder, or None."""
    if sys.platform == "win32":
        program = inner = Path(folder) / f"{name}.exe"
    else:
        program = Path(folder) / f"{name}.app"
        inner = program / "Contents/MacOS" / name
    return program if inner.is_file() else None


def mxu_home(program):
    """Where MXU looks for interface.json, which its task files are named from."""
    if sys.platform == "win32":
        return program.parent
    inner = program / "Contents/MacOS"
    return inner if (inner / "interface.json").is_file() else program.parent


def open_program(program, arguments):
    """As if the user had opened it: it outlives agentd, and on macOS the system asks for its permissions in its own name."""
    if sys.platform == "win32":
        os.startfile(program, "open", subprocess.list2cmdline(arguments), str(program.parent))
    else:
        subprocess.run(["/usr/bin/open", "-g", "-a", str(program), "--args", *arguments], check=True, timeout=30, capture_output=True)


def mxu_data(folder):
    """Where MXU, which MaaEnd in folder is built on, keeps its settings and its history."""
    return Path(folder) if sys.platform == "win32" else Path.home() / "Library/Application Support/MXU"
