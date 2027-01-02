"""The model's switches as the settings of its look: each part it shows or hides is drawn under a condition."""
import re

import numpy as np

from .. import import_outfit, mod_settings
from ..garments import write as garment_files
from .model import turned
from .skeleton import SIDES

# What a switch that takes a part off says beside the part's name.
OFF = re.compile(r'脱掉|脫掉|脱下|脱|脫|隐藏|隱藏|摘下|摘掉|取下|去掉|非表示|消し|消す|消$|オフ$|(?i:\b(?:hide|remove|no)\b|\boff\b)')


def read(model, had=()):
    """([the settings], material -> the condition it is drawn under, False for never, [(the id of one that raises her, how far its author does)]).
    had: the settings of the package this one replaces. What the user chose is kept by id, so a switch of the same name keeps its own."""
    had = [s for s in had if s.get('category') != garment_files.PULL]  # those the garments bring again
    settings, conditions, raises = [], {}, []; order = [s['id'] for s in had]; taken, left = {*order}, [(s['name'], s['id']) for s in had]
    for s in model.switches:
        if not (s.shows or s.hides):continue
        named = s.name.split('·')[-1]; part = OFF.sub('', named).strip(' _-')
        # Named for the part, it is on while the part shows; else on is what the file's own switch does.
        names_part = part and s.hides and not s.shows and OFF.search(named); name = mod_settings.label(part if names_part else s.name)
        if name is None:name = mod_settings.label(model.materials[(s.shows or s.hides)[0]].name) or '#%d' % (len(settings)+1)
        if own := next((h for h in left if h[0] == name), None):left.remove(own); key = own[1]
        else:key = mod_settings.setting_id(s.name, taken); taken.add(key)
        setting = mod_settings.Setting(key, name, {}, [{}, {}])
        settings.append(dict(id=key, name=name, category=mod_settings.category(setting, [dict(mesh='')]), default=0, values=[dict(value=v, **(dict(hidden=True) if v == int(bool(names_part)) else {})) for v in (0, 1)]))
        if s.raises:raises.append((key, s.raises))
        for materials, value in ((s.shows, 1), (s.hides, 0)):
            for m in materials:
                # One that shows a material and then draws it another way never draws it as it is.
                if (c := conditions.setdefault(m, {})) is not False and c.setdefault(key, [value]) != [value]:conditions[m] = False
    settings.sort(key=lambda s: order.index(s['id']) if s['id'] in order else len(order))
    # Beyond these the player refuses the table.
    for s in settings[mod_settings.MAX_SETTINGS:]:
        model.left_out.append('material_morph:'+s['name'])
        # What only it would show stays hidden.
        for m, c in conditions.items():
            if c and c.pop(s['id'], None) == [1]:conditions[m] = False
    return settings[:mod_settings.MAX_SETTINGS], conditions, raises


def grounded(model, fit, chosen, conditions, raises):
    """read()'s raises, each as far as puts what she then has on her feet on the ground she stands on at first. chosen: kit.parts()'s Parts."""
    feet = np.any([turned(model, side+part) for side in SIDES for part in ('Foot', 'Toes') if side+part in model.humanoid], 0)
    def lowest(on):
        out = []
        for p in chosen:
            if (when := conditions.get(p.material, {})) is False or any((k == on) not in values for k, values in when.items()):continue
            for i, mask, _ in p.pieces:
                m = model.meshes[i]; at = np.unique(m.triangles[mask]); at = at[(m.weights[at]*feet[m.joints[at]]).sum(1) > .5]; out += fit.placed(m)[at, 1].tolist()
        return min(out, default=None)
    first = lowest(None) if raises else None
    return [(key, up if None in (first, low := lowest(key)) else first-low) for key, up in raises]


def write(work, appearance, settings, segments, raises, garments=False):
    """raises: [(a setting's id, metres)], of which the first that is on counts. garments: she gets settings for those, so a table even without a switch."""
    drawn = {k for s in segments for k in s['visible_when']}; settings = [s for s in settings if s['id'] in drawn]
    rows = [dict(metres=round(up, 5), when={key: [1]}) for key, up in raises if any(s['id'] == key for s in settings)]
    if settings or garments:import_outfit.write_settings(work, appearance, dict(settings=settings, segments=segments, textures=[], **(dict(raises=rows) if rows else {})))
