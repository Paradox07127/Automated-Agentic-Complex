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
