#!/usr/bin/env python3
"""Verify and prune an extracted character package, whose references name entries from its root."""
import argparse, json, pathlib, sys
sys.path.insert(0,str(pathlib.Path(__file__).resolve().parents[2]/'agent/agentd'))
from character import pack_rows
from package_format import package_files

class BundleError(ValueError): pass
DEFINITION='character.json'
# Import reports, which their readers find by name (provenance/outfit-<appearance>.json, motion_import.edit.imported_report).
REPORTS={'endfield-outfit-import/v1','endfield-vmd-import/v1','endfield-motion-import/v1'}

def require(ok, message):
    if not ok: raise BundleError(message)
def load(path):
    def unique(pairs):
        d={}
        for k,v in pairs:
            require(k not in d,f'duplicate JSON key: {k}');d[k]=v
        return d
    return json.loads(path.read_bytes(),object_pairs_hook=unique,parse_constant=lambda v:(_ for _ in ()).throw(BundleError(f'nonfinite JSON: {v}')))
def check_coverage(root,entry):
    """The frame graph prepares every draw of the default clip in the default appearance."""
    # agentd and both renderers start her in the first appearance.
    source=load(root/entry['source']['file']);graph=load(root/entry['graph']['file']);pack=load(root/entry['presentation']['file']);archive=load(root/entry['actor_archive']['file'])
    presentation=(root/entry['presentation']['file']).parent
    contract=load(pack_rows.resolve(presentation,pack_rows.single(pack,'animation','palette_contract')))
    aliases={}
    shared=pack_rows.find(presentation,pack,'interaction','shared-interactions.json')
    if shared:
        aliases=load(shared)['visibility_aliases']
        original={c['name'] for c in contract['clips']};playable={c['name'] for c in archive['clips']}
        require(set(aliases).issubset(playable) and all(v in original and k not in original for k,v in aliases.items()),'invalid derived visibility aliases')
    prepared={i for p in graph['passes'] for i in p.get('draws',[])};by_mesh={}
    # Forward draws test depth Equal against the pre-pass, so a transparent depth write there hides what lies behind it.
    for i in (i for p in graph['passes'] if p['phase']=='pre-gbuffer' for i in p.get('draws',[])):
        require(source['draws'][i]['queue']<=2500,'transparent draw in the pre-gbuffer pass: '+source['draws'][i]['mesh'])
    for i,d in enumerate(source['draws']):
        # NativeEndfieldRenderer source schedule: opaque PreGBuffer only.
        if (d['pass_name']!='PreGBuffer' or d['queue']<=2500) and d.get('serialized_disabled_lightmode_match') is not True:by_mesh.setdefault(d['mesh'],[]).append(i)
    appearances=[a['id'] for a in pack['appearances']];default,first=entry['default_clip'],appearances[0];worn=set()
    require(pack['id']==load(root/DEFINITION)['id'],'definition/presentation document character identity mismatch')
    owner_clips={c['name'] for c in archive['clips']}
    require(default in owner_clips,'default clip absent from ActorArchive')
    composite_path=pack_rows.find(presentation,pack,'interaction','composites.json')
    if composite_path:
        doc=load(composite_path)
        entities={}
        for entity in doc['entities']:
            require(entity['id'] not in entities,'duplicate composite entity')
            palette=load(root/entity['palette']['file']);aux=load(root/entity['archive']['file'])
            names=[m['mesh'] for m in palette['meshes']]
            require(names and all(n.startswith('entity:'+entity['id']+'/') for n in names),'invalid composite mesh namespace')
            entities[entity['id']]=(names,{c['name'] for c in aux['clips']})
        for binding in doc['bindings']:
            require(binding['ownerClip'] in owner_clips and binding['entity'] in entities,'invalid composite binding owner')
            names,clips=entities[binding['entity']]
            require(binding['animation'] in clips,'absent composite source animation')
            if binding['ownerClip']==default:worn|=set(names)
    unprepared=lambda mesh:not by_mesh.get(mesh) or not prepared.issuperset(by_mesh[mesh])
    clip=aliases.get(default,default)
    missing=[m for m in contract['meshes'] if (m.get('visible_with_clips') is None or clip in m['visible_with_clips']) and unprepared(m['mesh'])]
    held=any(unprepared(mesh) for mesh in worn)
    require(not held and not any(m.get('appearances') is None or first in m['appearances'] for m in missing),
            'default clip is not fully prepared in appearance '+first)

def motion_media_faces(root,entry):
    path=root/entry['presentation']['file'];pack=load(path)
    def rows(file,key):
        found=pack_rows.find(path.parent,pack,'animation',file);return load(found)[key] if found else []
    faces=[t['face'] for t in rows('motion-media.json','tracks') if 'face' in t]
    if not faces:return
    ids={row.get('id') for row in rows('facial-animations.json','clips')}
    require(all(isinstance(f,dict) and isinstance(f.get('facial_animation'),str) and f['facial_animation'] in ids for f in faces),'motion media face names an absent facial animation')


def reached(root,present):
    """The paths of present (those of the files under root) that character.json reaches: package_files and the import reports.
    A name present lacks raises."""
    runtime=package_files(root)
    require(runtime<=present,'references name no package entry: '+', '.join(sorted(runtime-present)))
    reports={n for n in present if n.startswith('provenance/') and n.endswith('.json') and isinstance(d:=load(root/n),dict) and d.get('schema') in REPORTS}
    return runtime|reports

def files(root):return {p.relative_to(root).as_posix() for p in root.rglob('*') if p.is_file()}

def verify(root):
    root=pathlib.Path(root).resolve();present=files(root)
    unreached=sorted(present-reached(root,present));require(not unreached,'packaged files no runtime document names: '+', '.join(unreached))
    entry=load(root/load(root/DEFINITION)['components']['render']['native_bundle']['file']);check_coverage(root,entry);motion_media_faces(root,entry)
    return dict(id=load(root/DEFINITION)['id'],file_count=len(present),byte_count=sum((root/n).stat().st_size for n in present))

def prune(root):
    """Deletes each file of the extracted package at root that reached leaves out, and each directory it leaves empty. Returns the
    deleted paths."""
    root=pathlib.Path(root);present=files(root);gone=present-reached(root,present)
    for rel in gone:
        (root/rel).unlink();folder=(root/rel).parent
        while folder!=root and not any(folder.iterdir()):folder.rmdir();folder=folder.parent
    return sorted(gone)

def main():
    p=argparse.ArgumentParser();sub=p.add_subparsers(dest='command',required=True)
    sub.add_parser('verify').add_argument('bundle')
    print(json.dumps(verify(p.parse_args().bundle),indent=2))
if __name__=='__main__':main()
