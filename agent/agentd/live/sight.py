"""Whether a place on the screen still shows what the model aimed at."""
import base64
from functools import lru_cache
import io

import numpy as np
from PIL import Image

LABEL = 24, 8  # half pixels around the point: inside the smallest button, whose edge a change of colour would draw anew
ARROW = (-1, -2), (3, -4)  # half pixels from the tip of a mouse pointer: how far down a part of it begins and how far to the left it reaches
FLAT = 3  # of 255: less contrast than this is no writing
UNLIKE = .1  # of 1: two labels of two letters differ by .12 or more, the same one in other colours by .09 at most


@lru_cache(maxsize=4)
def _gray(jpeg):
    """The picture at half its size. Smaller, the letters of a small button are gone."""
    picture = Image.open(io.BytesIO(base64.b64decode(jpeg)))
    picture.draft("L", (picture.width // 2, picture.height // 2))
    return np.asarray(picture, np.float32)


def _unlike(a, b):
    """Whether two patches show other shapes. Other colours of the same shapes do not count, nor dark for light."""
    a, b = a - a.mean(), b - b.mean()
    contrast = a.std(), b.std()
    if min(contrast) < FLAT:
        return max(contrast) >= 2 * FLAT
    return 1 - abs((a * b).mean()) / (contrast[0] * contrast[1]) > UNLIKE


def _runs(changed, gap):
    """Where what changed stands together, as (first, last), with at most `gap` unchanged between."""
    at = np.flatnonzero(changed)
    return [(run[0], run[-1]) for run in np.split(at, np.flatnonzero(np.diff(at) > gap + 1) + 1) if len(run)]


def replaced(before, after, x, y, width, *, pointers, row, moving, seen=()):
    """Whether (x, y) of the picture `after` no longer shows what it showed in `before`: its label is another one or, with `row`, so is
    what stands in its row, where every row has the same button. width: of the large view, in pixels. pointers: where the mouse pointer
    lies in either. moving: the squares of the row that moved in `before` too, as a video. seen: earlier pictures; what none of them
    showed there does not count."""
    a, b, *old = map(_gray, (before, after, *seen))
    if any(picture.shape != b.shape for picture in (a, *old)):
        return True
    x, y = int(x) // 2, int(y) // 2
    top = max(0, y - LABEL[1] // 2)
    a, b, *old = (picture[top:y + LABEL[1] // 2, :width // 2] for picture in (a, b, *old))
    shown = np.ones(b.shape, bool)
    for px, py in pointers:
        for down, left in ARROW:
            shown[max(0, int(py) // 2 + down - top):max(0, int(py) // 2 + 11 - top), max(0, int(px) // 2 + left):int(px) // 2 + 7] = False

    def other(first, last):
        part = np.s_[:, max(0, first):last]
        mask = shown[part]
        if not mask.any():
            return False
        now = b[part][mask]
        return _unlike(a[part][mask], now) and not (old and all(_unlike(picture[part][mask], now) for picture in old))

    if other(x - LABEL[0] // 2, x + LABEL[0] // 2):
        return True
    if not row:
        return False
    change = b - a
    changed = (np.abs(change - np.median(change)) > 30) & shown  # the whole row in another colour is the same row
    for n in moving:
        changed[:, n * 16:(n + 1) * 16] = False
    for first, last in _runs(changed.any(axis=0), 3):  # two letters stand closer than that
        if changed[:, first:last + 1].sum() < 3:
            continue  # noise of the compression
        edge = 2 if last - first > 12 else 0  # a button in another colour stands out from the page in another way
        if other(first + edge, last + 1 - edge):
            return True
    return False
