"""Finds the garments of a character that can be pulled and taken off, and writes the cloth for them."""
import json
import re
from . import embedding, ground, look, parts, workers, write
from .package import Package
from .parts import RULES


def material(package, garment):
    """What the name of the material says, else woven. A shoe and a band are stiff whatever they are made of."""
    if garment.band or garment.parts[0].word == 'shoe':return 'sole'
    name = garment.parts[0].name or package.materials[garment.parts[0].mesh]
    return next((m for m, pattern in RULES['materialNames'].items() if re.search(pattern, name, re.I)), 'woven')


def build(root, appearance, confirmed_adult=False, out=None, names=None, tell=lambda part:None):
    """Writes interaction/garments.json and .bin for one appearance of the unpacked character package root into the directory
    out, root itself without one, and the user's settings for the garments into the table of the model's switches there; no
    other file. names: Package's. Returns lines that say what was found and what was left out. tell gets the part that is done, 0 to 1. Adults only: the characters rules.json lists, and an imported model where the user confirmed that it is one."""
    out = root if out is None else out; document = json.loads((root/'character.json').read_text(encoding='utf-8')); character = document['id']
    if imported := document.get('origin', {}).get('kind') == 'model':
        if not confirmed_adult:return [f'{character}: nobody confirmed that this model is of an adult']
    elif character not in RULES['characters']:return [f'{character}: not in the list of characters']
    package = Package(root, appearance, imported, names); entries, notes = [], []
    scene, base, garments = parts.find(package)
    # Without skin below the head nothing tells what would be bare.
    if imported and not any(part.skin and part.share(parts.HEAD).mean() < .5 for part in scene):garments = []; notes.append(f'{character}: nothing in the model is known for skin')
    tell(.15); look.judge(package, garments, base, scene); tell(.35)
    for garment in garments:garment.id = f'{garment.limbs[0].name}_{1+sum(o.limbs[0] is garment.limbs[0] for o in garments[:garments.index(garment)])}'
    lowers = {garment.id: parts.lower_parts(package, garment) if garment.mode else 'it covers bare skin of the trunk' for garment in garments}
    sewn = [garment for garment in garments if not isinstance(lowers[garment.id], str)]
    made = {garment.id: cloth for garment, cloth in zip(sewn, workers.made(package, sewn, lambda done:tell(.35+.6*done/len(sewn))))}
    lowers.update({k: why for k, why in made.items() if isinstance(why, str)}); made = {k: cloth for k, cloth in made.items() if not isinstance(cloth, str)}
    for garment in garments:
        lower = lowers[garment.id]
        if garment.id not in made:notes.append(f'{garment.id}: no data, {lower}');continue
        if any(o.id not in made for o in garment.over):garment.mode = 'pull'  # what lies over it cannot come off
        cloth = made[garment.id]; arrays, pieces = write.records(cloth, garment.mode, embedding.bind(cloth, garment, lower))
        limbs = [{'bones': [package.bones[slot].rpartition('/')[2] for slot in limb.slots], 'rings': [first, count]} for limb, first, count in cloth.limbs]
        entries.append({'id': garment.id, 'mode': garment.mode, 'material': material(package, garment), 'first': [o.id for o in garment.over],
                        'frame': garment.frame, 'limbs': limbs, **arrays, 'pieces': pieces,
                        **({'switch': dict(zip(('id', 'worn'), garment.switch))} if garment.switch else {})})
        entries[-1].update(ground.entry(package, garment, scene))
        notes.append(f'{garment.id}: {garment.mode}, {len(garment.parts)} parts, {len(cloth.points)} particles')
    write.offer(root, out, appearance, entries, package.titles)
    write.write(out, {**write.stored(out), appearance: entries}, RULES['materials'])
    return notes


def dress(root, out, names=None, tell=lambda part:None):
    """build() for a model that is being imported, the user having confirmed that it is of an adult. Returns what the import's
    left_out says of it: nothing, or that it has no garments, with the reason where the tool failed."""
    try:build(root, 'default', True, out, names, tell)
    except Exception as error:return [f'garments:{type(error).__name__}: {error}']
    return [] if (out/'interaction/garments.json').is_file() else ['garments']
