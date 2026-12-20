"""Checks of numbers read from JSON."""
import math


def finite_number(value, bound=math.inf):
    """An int or float that is finite and at most bound in size; never a bool."""
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value) and abs(value) <= bound
