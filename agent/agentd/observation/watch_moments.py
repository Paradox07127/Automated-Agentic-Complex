import numpy as np

GRID = 8  # cells per side
CELL_CHANGE = 10  # mean gray levels, of 255, between two frames
BUSY_SHARE = .25  # share of cells changing in one frame; up to this the picture is calm
STIR = 2  # mean gray levels in one cell from which something moves, as a line of words that comes
SCENE_SHARE = .6  # share of cells that changed at least once before the picture settled
SETTLE_S = 1  # seconds of calm


class WatchMoments:
    """Finds the moments when most of the picture has changed and then come to rest."""

    def __init__(self):
        self.previous = None
        self.changed = np.zeros((GRID, GRID), dtype=bool)
        self.busy_at = None
        self.moving, self.stirred = 0.0, True  # share of the cells changing in the last frame; whether anything moved in it

    def see(self, frame, now):
        """Take the next small grayscale frame (uint8, always the same size) and its time in seconds."""
        frame = frame.astype(np.int16)
        previous, self.previous = self.previous, frame
        if previous is None:
            return False
        cells = np.array([[cell.mean() for cell in np.array_split(row, GRID, axis=1)]
                          for row in np.array_split(np.abs(frame - previous), GRID)])
        changing = cells > CELL_CHANGE
        self.moving, self.stirred = float(changing.mean()), bool(cells.max() > STIR)
        if changing.mean() > BUSY_SHARE:
            self.changed |= changing
            self.busy_at = now
            return False
        if self.busy_at is None or now - self.busy_at < SETTLE_S:
            return False
        settled = self.changed.mean() >= SCENE_SHARE
        self.changed[:] = False
        self.busy_at = None
        return bool(settled)
