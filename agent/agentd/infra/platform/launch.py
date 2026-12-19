"""Open installed applications by display name, or a web page in the user's default browser."""
import json
import os
from pathlib import Path
import plistlib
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


def launch(target, *, website):
    if sys.platform == "win32":
        os.startfile(target if website else "shell:AppsFolder\\" + target)
    elif sys.platform == "darwin":
        subprocess.run(["/usr/bin/open", target] if website else ["/usr/bin/open", "-a", target],
                       check=True, timeout=5, capture_output=True)
    else:
        raise OSError("unsupported platform")
