"""Whether a generated motion that goes somewhere stays on the desktop stage from where she stands, and where to send one
that would leave it. stage, from the renderer's body_state: {x (metres right of the middle of her display), depth (metres
behind the front line), near, far (the depths she may stand at), width (the ground's width at depth 0, metres), z0 (the
camera's distance to depth 0), least (her shortest walk)} and, while she is kept in place, within (metres she may go from where she stands); the
ground she sees widens with depth as z0 + depth. A path [[x, z], ...] is the motion's
travel in metres from where it starts, +x her right and +z her front as she faces the viewer: her right is screen left."""
import math
import re

SIDE_MARGIN_M = 0.25  # her torso's half width
WAY_MARGIN_M = 0.1  # how far inside the stage a way is laid: a motion passes its points by some centimetres
SHORTEST = 0.3  # the least share of its own way a motion is shortened to
TURNS = (0, 30, -30, 60, -60, 90, -90, 120, -120, 150, -150, 180)  # degrees a way is turned by, the first that fits
# Words that say which way she goes: such a motion is shortened only, never turned.
_DIRECTED = re.compile(r"\b(?:left|right|back|backwards?|away|toward|towards|closer|sideways|side)\b", re.IGNORECASE)


def inside(stage, x, z):
    if max(abs(x), abs(z)) > stage.get("within", math.inf):
        return False
    depth = stage["depth"] - z
    half = stage["width"] / 2 * (stage["z0"] + depth) / stage["z0"] - SIDE_MARGIN_M
    return stage["near"] - 1e-6 <= depth <= stage["far"] + 1e-6 and abs(stage["x"] - x) <= half


def fits(stage, path):
    """Whether every point of path is on the stage, or no farther off it than where she stands."""
    return all(inside(stage, x, z) for x, z in path) or not inside(stage, 0, 0) and max(math.hypot(x, z) for x, z in path) < 0.1


def apart(stage, target):
    """Metres from where she stands to a short_walk's stage target {across, depth}, each kept when it is left out."""
    depth = target.get("depth", stage["depth"])
    x = target["across"] * stage["width"] / 2 * (stage["z0"] + depth) / stage["z0"] if "across" in target else stage["x"]
    return math.hypot(x - stage["x"], depth - stage["depth"])


def way_for(stage, path, text):
    """path turned and shortened, the nearest to it that stays WAY_MARGIN_M inside the stage all along; None when there is
    none. text: what the motion was asked as."""
    turns = TURNS[:1] if _DIRECTED.search(text) else TURNS
    tight = {**stage, "near": stage["near"] + WAY_MARGIN_M, "far": stage["far"] - WAY_MARGIN_M,
             "width": stage["width"] - 2 * WAY_MARGIN_M}
    for turned in turns:
        c, s = math.cos(math.radians(turned)), math.sin(math.radians(turned))
        for share in (1.0, 0.8, 0.6, SHORTEST):
            way = [[(x * c + z * s) * share, (-x * s + z * c) * share] for x, z in path]
            if all(inside(tight, x, z) or math.hypot(x, z) < WAY_MARGIN_M for x, z in way):
                return way
    return None
