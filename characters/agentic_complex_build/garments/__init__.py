"""Finds the garments of a character that can be pulled and taken off, and writes the cloth for them."""
import json
import re
from pathlib import Path
from . import cloth as cloths, embedding, look, parts, write
from .package import Package
from .parts import RULES


def material(package, garment):
    """What the name of the material says, else woven."""
    return next((m for m, pattern in RULES['materialNames'].items() if re.search(pattern, package.materials[garment.parts[0].mesh], re.I)), 'woven')


def build(package_directory, appearance):
    """Writes interaction/garments.json and .bin for one appearance of an unpacked character package and changes no other
    file. Returns lines that say what was found and what was left out. rules.json lists the characters it does this for: adults only."""
    root = Path(package_directory); character = json.loads((root/'character.json').read_text(encoding='utf-8'))['id']
    if character not in RULES['characters']:return [f'{character}: not in the list of characters']
    package = Package(root, appearance); entries, notes = [], []
    scene, base, garments = parts.find(package); look.judge(package, garments, base, scene)
    for garment in garments:garment.id = f'{garment.limbs[0].name}_{1+sum(o.limbs[0] is garment.limbs[0] for o in garments[:garments.index(garment)])}'
    lowers = {garment.id: parts.lower_parts(package, garment) for garment in garments}; left_out = {k for k, lower in lowers.items() if isinstance(lower, str)}
    for garment in garments:
        lower = lowers[garment.id]
        if garment.id in left_out:notes.append(f'{garment.id}: no data, {lower}');continue
        if any(o.id in left_out for o in garment.over):garment.mode = 'pull'  # what lies over it cannot come off
        cloth = cloths.make(package, garment); arrays, pieces = write.records(cloth, garment.mode, embedding.bind(cloth, garment, lower))
        limbs = [{'bones': [package.bones[slot].rpartition('/')[2] for slot in limb.slots], 'rings': [first, count]} for limb, first, count in cloth.limbs]
        entries.append({'id': garment.id, 'mode': garment.mode, 'material': material(package, garment), 'first': [o.id for o in garment.over],
                        'frame': garment.frame, 'limbs': limbs, **arrays, 'pieces': pieces})
        notes.append(f'{garment.id}: {garment.mode}, {len(garment.parts)} parts, {len(cloth.points)} particles')
    write.write(root, {**write.stored(root), appearance: entries}, RULES['materials'])
    return notes
