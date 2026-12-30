"""How a gift fits her taste, by the tags the game gives both: `topics` it is about, and the `pick` it belongs to."""

GRADES = ("loved", "liked", "plain")  # the best first
STRENGTH = {"loved": 3, "liked": 2}  # what one does to her mood, of mood.STRENGTH; any other gift 1
# what a model is told of it
ABOUT = 'The gift "{name}" is described as: {about}'
FITS = {"loved": "It is exactly to your taste, one of the gifts you like best.", "liked": "It is the kind of thing you like.",
        "plain": "It is not the kind of thing you care for, but it is kindly meant."}


def grade(gift, taste):
    """One of GRADES: as in the game, one of her topics makes a gift liked, and her pick too makes it loved; her pick alone does
    nothing. None for a gift without a name or without her taste."""
    if gift is None or taste is None:
        return None
    if not set(gift["topics"]) & set(taste["topics"]):
        return "plain"
    return "loved" if gift["pick"] in taste["picks"] else "liked"
