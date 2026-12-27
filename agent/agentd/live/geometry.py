def contains(rect, x, y, width=0, height=0):
    return rect and rect["x"] <= x < rect["x"] + rect["width"] and rect["y"] <= y < rect["y"] + rect["height"] \
        and x + width <= rect["x"] + rect["width"] and y + height <= rect["y"] + rect["height"]


def overlaps(a, b):
    return all(a[k] < b[k] + b[d] and b[k] < a[k] + a[d] for k, d in (("x", "width"), ("y", "height")))


def projection(frame, x, y, width=0, height=0, *, input_point=False):
    for view, screen in zip(frame["views"], frame["screens"]):
        if contains(view, x, y, width, height):
            sx, sy = screen["width"] / view["width"], screen["height"] / view["height"]
            return screen["x"] - view["x"] * sx, screen["y"] - view["y"] * sy, sx, sy
        if input_point:
            break
    return None


def pixel(screen, view, x, y):
    return (int(view["x"] + (x - screen["x"]) * view["width"] / screen["width"]),
            int(view["y"] + (y - screen["y"]) * view["height"] / screen["height"]))


# Pixels. Each change flag is of one of the host's already masked tiles.
TILE = 64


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
    bounds, projection_screen, image = source["focus"], source["screens"][0], source["views"][0]
    xs, ys = [], []
    for prefix in ("", "to_") if "to_x" in params else ("",):
        x, y = bounds["x"] + params[prefix + "x"], bounds["y"] + params[prefix + "y"]
        if not contains(bounds, x, y) or not contains(projection_screen, x, y):
            return False
        px, py = pixel(projection_screen, image, x, y)
        xs.append(px)
        ys.append(py)
    def protected(values, edge):
        return range(max(0, min(values) - TILE // 2) // TILE, min(edge - 1, max(values) + TILE // 2) // TILE + 1)
    columns = (source["width"] + TILE - 1) // TILE
    return all(history[y * columns + x] <= source["seq"]
               for y in protected(ys, source["height"]) for x in protected(xs, source["width"]))
