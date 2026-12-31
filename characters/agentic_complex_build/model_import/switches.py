"""The model's switches as the settings of its look: each part it shows or hides is drawn under a condition."""
import re

from .. import import_outfit, mod_settings

# What a switch that takes a part off says beside the part's name.
OFF = re.compile(r'脱掉|脫掉|脱下|脱|脫|隐藏|隱藏|摘下|摘掉|取下|去掉|非表示|消し|消す|消$|オフ$|(?i:\b(?:hide|remove|no)\b|\boff\b)')


def read(model):
    """([the settings], material -> the condition it is drawn under, False for never)."""
    settings, conditions, taken = [], {}, set()
    for s in model.switches:
        if not (s.shows or s.hides):continue
        named = s.name.split('·')[-1]; part = OFF.sub('', named).strip(' _-')
        # Named for the part, it is on while the part shows; else on is what the file's own switch does.
        names_part = part and s.hides and not s.shows and OFF.search(named); name = mod_settings.label(part if names_part else s.name)
        if name is None:name = mod_settings.label(model.materials[(s.shows or s.hides)[0]].name) or '#%d' % (len(settings)+1)
        key = mod_settings.setting_id(s.name, taken); taken.add(key); setting = mod_settings.Setting(key, name, {}, [{}, {}])
        settings.append(dict(id=key, name=name, category=mod_settings.category(setting, [dict(mesh='')]), default=0, values=[dict(value=v, **(dict(hidden=True) if v == int(bool(names_part)) else {})) for v in (0, 1)]))
        for materials, value in ((s.shows, 1), (s.hides, 0)):
            for m in materials:conditions.setdefault(m, {})[key] = [value]
    # Beyond these the player refuses the table.
    for s in settings[mod_settings.MAX_SETTINGS:]:
        model.left_out.append('material_morph:'+s['name'])
        # What only it would show stays hidden.
        for m, c in conditions.items():
            if c and c.pop(s['id'], None) == [1]:conditions[m] = False
    return settings[:mod_settings.MAX_SETTINGS], conditions


def write(work, appearance, settings, segments):
    drawn = {k for s in segments for k in s['visible_when']}; settings = [s for s in settings if s['id'] in drawn]
    if settings:import_outfit.write_settings(work, appearance, dict(settings=settings, segments=segments, textures=[]))
