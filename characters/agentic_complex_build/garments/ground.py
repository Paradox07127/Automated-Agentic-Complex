"""How much higher a shoe puts its wearer than what is under it does."""
import numpy as np

THINNEST = .005  # metres; less than this is a sock


def up(package, frame):
    """The axis of the space of the mesh frame that points from the hips to the head; None without the bones."""
    hips = package.joint('hips', frame); above = next((at for slot in ('head', 'neck', 'upperChest', 'chest', 'spine') if (at := package.joint(slot, frame)) is not None), None)
    if hips is None or above is None:return None
    way = above-hips; axis = np.zeros(3); axis[np.abs(way).argmax()] = np.sign(way[np.abs(way).argmax()])
    return axis


def entry(package, garment, scene):
    """{'ground': metres from the lowest place of a shoe up to the lowest place at rest of what is under it, which is what its
    switch draws the other way}; {} for what is no shoe, or where nothing is under it."""
    feet = [limb.name.partition('_')[0]+part for limb in garment.limbs if limb.name.endswith('_leg') for part in ('Foot', 'Toes')]; axis = up(package, garment.frame) if feet else None
    if axis is None:return {}
    state = package.state
    if garment.switch:setting, worn = garment.switch; state = {**state, setting: next(v for v in package.values[setting] if v != worn)}
    gone = {id(p) for one in (garment, *garment.over) for p in one.parts}
    def lowest(parts):return min((low for p in parts if len(at := p.rest[p.share(feet) > .5]) for low in [(at@axis).min()]), default=None)
    shoe, under = lowest(garment.parts), lowest([p for p in scene if id(p) not in gone and p.drawn(state)])
    return {'ground': round(float(under-shoe), 4)} if None not in (shoe, under) and under-shoe > THINNEST else {}
