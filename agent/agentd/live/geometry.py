"""A frame maps a window or a strip of fully disjoint views onto native coordinates, including negative origins."""


def contains(rect, x, y, width=0, height=0):
    return rect and rect["x"] <= x < rect["x"] + rect["width"] and rect["y"] <= y < rect["y"] + rect["height"] \
        and x + width <= rect["x"] + rect["width"] and y + height <= rect["y"] + rect["height"]


def overlaps(a, b):
    return all(a[k] < b[k] + b[d] and b[k] < a[k] + a[d] for k, d in (("x", "width"), ("y", "height")))


def projection(frame, x, y, width=0, height=0, *, input_point=False):
    """(origin x, y, scale x, y) for the entire shape. Thumbnails are for reading and guidance only."""
    if not frame.get("screens"):
        b = frame["bounds"]
        return b["x"], b["y"], b["width"] / frame["width"], b["height"] / frame["height"]
    for view, screen in zip(frame["views"], frame["screens"]):
        if contains(view, x, y, width, height):
            sx, sy = screen["width"] / view["width"], screen["height"] / view["height"]
            return screen["x"] - view["x"] * sx, screen["y"] - view["y"] * sy, sx, sy
        if input_point:
            break
    return None


# Each byte is a binary change flag from the host's already masked 64-pixel tiles.
# No image, tile contents or color values are sampled again for this check.
TILE = 64


def tile_count(width, height):
    return ((width + TILE - 1) // TILE) * ((height + TILE - 1) // TILE)


def changes(previous, regions, seq, same):
    if not previous:
        return None
    if same:
        return previous["changes"]
    if not regions or regions[0] != previous["seq"]:
        return None
    before = previous["changes"]
    return tuple(seq if flag else before[i] if before else previous["picture"] for i, flag in enumerate(regions[1]))


def unchanged(source, latest, params):
    """Protect the destination, its surroundings and the full drag corridor through every intervening frame."""
    if source["geometry"] != latest["geometry"]:
        return False
    if latest["picture"] == source["picture"]:
        return True
    history = latest["changes"]
    if history is None or source["seq"] >= latest["seq"]:
        return False
    bounds = source.get("focus") or source["bounds"]
    projection_screen = source["screens"][0] if source.get("screens") else bounds
    image = source["views"][0] if source.get("screens") else dict(x=0, y=0, width=source["width"], height=source["height"])
    xs, ys = [], []
    for prefix in ("", "to_") if "to_x" in params else ("",):
        x, y = bounds["x"] + params[prefix + "x"], bounds["y"] + params[prefix + "y"]
        if not contains(bounds, x, y) or not contains(projection_screen, x, y):
            return False
        xs.append(int(image["x"] + (x - projection_screen["x"]) * image["width"] / projection_screen["width"]))
        ys.append(int(image["y"] + (y - projection_screen["y"]) * image["height"] / projection_screen["height"]))
    def protected(values, edge):
        return range(max(0, min(values) - TILE // 2) // TILE, min(edge - 1, max(values) + TILE // 2) // TILE + 1)
    columns = (source["width"] + TILE - 1) // TILE
    return all(history[y * columns + x] <= source["seq"]
               for y in protected(ys, source["height"]) for x in protected(xs, source["width"]))
