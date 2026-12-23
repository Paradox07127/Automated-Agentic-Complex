FACING_TOOL = {'name':'avatar_face','description':
    "Look at the user's front window while you say this line: your eyes, head and body turn toward it, and you turn back to the user by yourself after a few seconds. "
    'Call it only when the line is about that window. It may be refused (no_window and so on); accepted only means it was sent.',
    'input_schema':{'type':'object','properties':{},'additionalProperties':False}}

GLANCE_LEASE = 6.0  # seconds; the renderer ends its eyes and body behaviors then


def glance_yaw(body, frame, walk):
    """Degrees, + toward screen right."""
    here = body['x'] + body['w'] / 2
    dx = frame['x'] + frame['w'] / 2 - here
    if abs(dx) < body['w'] / 2:
        side = 1 if here < (walk['left_pt'] + walk['right_pt']) / 2 else -1
    else:
        side = 1 if dx > 0 else -1
    return side * (15 + 15 * min(1, abs(dx) / (3 * body['w'])))
