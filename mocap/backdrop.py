"""How the background of a picture moved since the one before: what the camera did, whoever moves in front of it."""
import numpy as np

SIDE = 256  # longer side, in pixels, of the pictures compared
LEAST = 6  # background points that have to agree
AROUND = 0.06  # of the picture's height, left out around the person


class Backdrop:
    def __init__(self):
        self._before = None

    def __call__(self, bgr, region, box):
        """The 2x3 matrix from where a point of the background was to where it is, both in heights of the whole picture from its
        top left; None when too little of it shows. `region` is the part of the whole picture that `bgr` shows and `box` the person's
        place, both in fractions of the whole."""
        import cv2
        region = np.asarray(region, float)
        sides = region[2:] - region[:2]
        k = SIDE / max(bgr.shape[:2])
        w, h = max(1, round(bgr.shape[1] * k)), max(1, round(bgr.shape[0] * k))
        gray = cv2.resize(bgr[..., 1], (w, h), interpolation=cv2.INTER_AREA)
        to = np.array([w, h]) / sides  # pixels here to a fraction of the whole
        margin = AROUND * to[1]
        x0, y0, x1, y1 = np.r_[(box[:2] - region[:2]) * to - margin, (box[2:] - region[:2]) * to + margin].round().astype(int)
        free = np.full((h, w), 255, np.uint8)
        free[max(y0, 0):max(y1, 0), max(x0, 0):max(x1, 0)] = 0
        before, self._before = self._before, (gray, free, region, to)
        if before is None:
            return None
        old, was_free, old_region, old_to = before
        if old.shape != gray.shape or (old_region != region).any():
            scale, shift = to / old_to, (old_region[:2] - region[:2]) * to
            place = np.array([[scale[0], 0, shift[0]], [0, scale[1], shift[1]]])
            old, was_free = (cv2.warpAffine(x, place, (w, h), flags=f) for x, f in ((old, cv2.INTER_LINEAR), (was_free, cv2.INTER_NEAREST)))
        points = cv2.goodFeaturesToTrack(old, 60, 0.004, 7, mask=cv2.erode(free & was_free, np.ones((7, 7), np.uint8)))
        if points is None or len(points) < LEAST:
            return None
        now, tracked, _ = cv2.calcOpticalFlowPyrLK(old, gray, points, None, winSize=(15, 15), maxLevel=2)
        tracked = tracked[:, 0] == 1
        if tracked.sum() < LEAST:
            return None
        moved, agree = cv2.estimateAffinePartial2D(points[tracked], now[tracked], ransacReprojThreshold=0.7)
        if moved is None or agree.sum() < max(LEAST, 0.6 * len(agree)):
            return None
        unit = 1 / to[1]
        origin = np.array([region[0] * to[0], region[1] * to[1]]) * unit
        return np.column_stack([moved[:, :2], origin - moved[:, :2] @ origin + unit * moved[:, 2]])
