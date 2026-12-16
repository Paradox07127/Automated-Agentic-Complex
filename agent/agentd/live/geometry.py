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
