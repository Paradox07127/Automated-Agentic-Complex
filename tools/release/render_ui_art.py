#!/usr/bin/env python3
"""Render app/packaging/ui-art-src/<path>.svg to app/packaging/ui-art/<path>.png at the viewBox size, and make
brand/AppIcon.icns and brand/AppIcon.ico from brand/AppIcon-1024.png (macOS: Google Chrome, iconutil, Pillow).
Usage: python3 -I tools/release/render_ui_art.py"""
import re, shutil, subprocess, tempfile
from pathlib import Path
from PIL import Image

ROOT = Path(__file__).resolve().parents[2]
SOURCE, ART = ROOT / 'app/packaging/ui-art-src', ROOT / 'app/packaging/ui-art'
CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'


def render(svg, out):
    w, h = (round(float(n)) for n in re.search(r'viewBox="0 0 ([\d.]+) ([\d.]+)"', svg.read_text(encoding='utf-8')).groups())
    with tempfile.TemporaryDirectory() as tmp:
        page, shot = Path(tmp) / 'p.html', Path(tmp) / 's.png'
        page.write_text(f'<!doctype html><style>html,body{{margin:0;background:transparent}}img{{display:block}}</style>'
                        f'<img src="{svg.as_uri()}" width="{w}" height="{h}">', encoding='utf-8')
        # The window is at least 500 px a side: headless Chrome clips smaller windows' screenshots.
        subprocess.run([CHROME, '--headless=new', '--disable-gpu', '--hide-scrollbars', '--force-device-scale-factor=1',
                        '--allow-file-access-from-files', '--default-background-color=00000000',
                        f'--window-size={max(w, 500)},{max(h, 500)}', f'--screenshot={shot}', page.as_uri()],
                       check=True, capture_output=True)
        out.parent.mkdir(parents=True, exist_ok=True)
        Image.open(shot).convert('RGBA').crop((0, 0, w, h)).save(out, optimize=True)


def icns(png, out, tmp):
    iconset = tmp / 'AppIcon.iconset'; iconset.mkdir()
    image = Image.open(png)
    for points in (16, 32, 128, 256, 512):
        for scale, suffix in ((1, ''), (2, '@2x')):
            image.resize((points * scale,) * 2, Image.LANCZOS).save(iconset / f'icon_{points}x{points}{suffix}.png')
    subprocess.run(['iconutil', '-c', 'icns', str(iconset), '-o', str(out)], check=True)


def ico(png, out):
    image = Image.open(png).resize((256, 256), Image.BOX)
    smaller = [image.resize((size, size), Image.BOX) for size in (64, 48, 32, 24, 16)]
    image.save(out, sizes=[each.size for each in (image, *smaller)], append_images=smaller)


def main():
    with tempfile.TemporaryDirectory() as tmp:
        made = Path(tmp) / 'ui-art'
        for svg in sorted(SOURCE.rglob('*.svg')):
            render(svg, made / svg.relative_to(SOURCE).with_suffix('.png'))
        icns(made / 'brand/AppIcon-1024.png', made / 'brand/AppIcon.icns', Path(tmp))
        ico(made / 'brand/AppIcon-1024.png', made / 'brand/AppIcon.ico')
        # Only once all of it is made.
        if ART.exists(): shutil.rmtree(ART)
        shutil.move(made, ART)
    print(sum(p.is_file() for p in ART.rglob('*')), 'files in', ART)


if __name__ == '__main__': main()
