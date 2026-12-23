#!/usr/bin/env python3
"""Verify and prune the native character assets of a bundle directory (pack_v2's input), whose references are SHA-bound, or of
an extracted package (character.json beside bundle.json), whose references name entries from its root."""
from __future__ import annotations
import argparse, json, pathlib, sys
sys.path.insert(0,str(pathlib.Path(__file__).resolve().parents[2]/'agent/agentd'))
from resource_store import digest
from character import pack_rows
from package_format import VULKAN, blob_names, file_names, package_files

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
def relative(value):
    require(isinstance(value,str) and value and '\\' not in value and '\x00' not in value,'invalid relative path')
    p=pathlib.PurePosixPath(value)
    require(not p.is_absolute() and '..' not in p.parts and p.as_posix()==value and value not in ('.','..'),'path must be normalized and stay inside its component: '+value)
    return p

def pointers(value,prefix=(),pinned=True):
    """pinned: a reference must carry its sha256; a row naming a JSON document by its file alone is one without."""
    if isinstance(value,dict):
        if isinstance(value.get('file'),str) and (not pinned or isinstance(value.get('sha256'),str)):
            yield prefix,value
            return
        for key,child in value.items():yield from pointers(child,prefix+(key,),pinned)
    elif isinstance(value,list):
        for i,child in enumerate(value):yield from pointers(child,prefix+(i,),pinned)

def references(doc,kind):
    """(path, row, kind) of each reference a native reader follows in a document of kind."""
    if kind=='source':
        for i,draw in enumerate(doc['draws']):
            yield ('draws',i,'indices'),draw['indices'],'blob'
            for j,r in enumerate(draw['attributes']):yield ('draws',i,'attributes',j),r,'blob'
            for j,r in enumerate(draw['resources']):
                if 'cube' in str(r.get('reflected_type','')).lower() and doc.get('original_cube'):continue
                if isinstance(r.get('file'),str) and isinstance(r.get('sha256'),str):yield ('draws',i,'resources',j),r,'blob'
            if 'cutout' in draw:yield ('draws',i,'cutout'),draw['cutout'],'blob'
        for j,r in enumerate(doc.get('texture_variants') or []):yield ('texture_variants',j),r,'blob'
        if doc.get('original_cube'):yield ('original_cube',),doc['original_cube'],'blob'
    elif kind=='library':
        # A Windows package leaves the Metal artifacts out and keeps the manifest.
        for i,p in enumerate(doc['programs']):
            for artifact in ['library','msl','air','reflection']:
                if p.get(artifact):yield ('programs',i,artifact),p[artifact],'optional_blob'
    elif kind=='graph':
        for key in ['textures','passes','frame_inputs']:
            for p,r in pointers(doc.get(key),(key,)):yield p,r,'blob'
    elif kind=='archive':
        yield ('rig',),doc['rig'],'opaque'
        for i,r in enumerate(doc['clips']):yield ('clips',i),r,'actor_clip'
    elif kind=='actor_clip':
        # The oracle file is test and build-time evidence; a release bundle may leave it out.
        yield ('keys',),doc['keys'],'blob';yield ('oracle',),doc['oracle'],'optional_blob'
        if 'base' in doc:yield ('base','keys'),doc['base']['keys'],'blob';yield ('base','bones'),doc['base']['bones'],'blob'
    elif kind=='presentation':
        typed={'animation/motion-media.json':'motion_media','animation/facial-animations.json':'facial_library','interaction/composites.json':'composites'}
        for section in ['render','animation','interaction']:
            for p,r in pointers(doc.get(section),(section,),pinned=False):
                # render.manifest names the native source manifest, which the entry's source reaches.
                if p==('render','manifest'):continue
                yield p,r,typed.get(r['file'],'opaque')
    elif kind=='facial_library':
        for i,row in enumerate(doc['clips']):yield ('clips',i,'animation'),row['animation'],'opaque'
    elif kind=='composites':
        for i,row in enumerate(doc['entities']):
            yield ('entities',i,'archive'),row['archive'],'archive'
            yield ('entities',i,'palette'),row['palette'],'opaque'
    elif kind=='motion_media':
        for i,track in enumerate(doc['tracks']):
            if 'audio' in track:yield ('tracks',i,'audio'),track['audio'],'blob'
            if 'camera' in track:yield ('tracks',i,'camera'),track['camera'],'blob'
    elif kind=='lighting':
        yield ('sphere_source',),doc['sphere_source'],'opaque'
        if doc.get('environment'):yield ('environment',),doc['environment'],'hdri'
    elif kind=='hdri':
        for key in ['source_manifest','probe_evidence']:yield (key,),doc[key],'opaque'
        yield ('reflection_cube',),doc['reflection_cube'],'blob'
    elif kind not in ['blob','optional_blob','opaque','scene_objects']:raise BundleError('unknown component kind: '+kind)

def check_coverage(root,entry,package):
    """The frame graph prepares every draw of the default clip in the default appearance; package: root is an extracted package."""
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
    appearances=[a['id'] for a in pack['appearances']];default=entry['default_clip'];worn=set()
    require(pack['id']==entry['id'],'bundle/presentation document character identity mismatch')
    require(entry['default_appearance'] in appearances,'default appearance absent from the presentation document')
    owner_clips={c['name'] for c in archive['clips']}
    require(default in owner_clips,'default clip absent from ActorArchive')
    composite_path=pack_rows.find(presentation,pack,'interaction','composites.json')
    if composite_path:
        base=presentation/'interaction'
        def checked(ref):
            # A package names the entry from its root; a bundle directory names it beside composites.json.
            path=(presentation if package else base)/str(relative(ref['file']))
            require(path.resolve().is_relative_to(root.resolve()),'composite dependency escapes the bundle')
            return load(path)
        doc=load(composite_path)
        entities={}
        for entity in doc['entities']:
            require(entity['id'] not in entities,'duplicate composite entity')
            palette=checked(entity['palette']);aux=checked(entity['archive'])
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
    require(not held and not any(m.get('appearances') is None or entry['default_appearance'] in m['appearances'] for m in missing),
            'default clip is not fully prepared in appearance '+entry['default_appearance'])

def motion_media_faces(root,entry):
    path=root/entry['presentation']['file'];pack=load(path)
    def rows(file,key):
        found=pack_rows.find(path.parent,pack,'animation',file);return load(found)[key] if found else []
    faces=[t['face'] for t in rows('motion-media.json','tracks') if 'face' in t]
    if not faces:return
    ids={row.get('id') for row in rows('facial-animations.json','clips')}
    require(all(isinstance(f,dict) and isinstance(f.get('facial_animation'),str) and f['facial_animation'] in ids for f in faces),'motion media face names an absent facial animation')


def reached(root,manifest,indexed):
    """The paths of indexed (those of the files under root but bundle.json) that manifest (root's bundle.json) and, in an extracted
    package, its character.json reach."""
    return (package_reached if (root/DEFINITION).is_file() else bundle_reached)(root,manifest,indexed)

def package_reached(root,manifest,indexed):
    """reached of an extracted package: package_files and the import reports. A name indexed lacks raises."""
    runtime=package_files(root,manifest)
    require(runtime<=set(indexed)|{DEFINITION},'references name no package entry: '+', '.join(sorted(runtime-set(indexed)-{DEFINITION})))
    reports={n for n in indexed if n.startswith('provenance/') and n.endswith('.json') and isinstance(d:=load(root/n),dict) and d.get('schema') in REPORTS}
    return runtime|reports

def bundle_reached(root,manifest,indexed):
    """reached of a bundle directory: references resolve from their document's folder, pinned by SHA."""
    visited=set();runtime=set();pools={}
    def visit(ref,kind,actor_root=None,pool=None):
        named=path=str(relative(ref['file']))
        # As the runtime does, a graph blob absent under graph/ is read from the character's source Files by SHA.
        if path not in indexed and pool is not None:path=str(pool/(ref['sha256']+'.bytes'))
        if path not in indexed and kind=='optional_blob':return
        require(path in indexed,'reference names no bundle file: '+named);runtime.add(path)
        require('sha256' not in ref or digest(root/path)==ref['sha256'],'SHA mismatch: '+path)
        if (path,kind) in visited:return
        visited.add((path,kind))
        if kind in ['opaque','blob','optional_blob']:return
        for _,child,sub in references(load(root/path),kind):
            relative(child['file']);base=actor_root if kind=='actor_clip' else pathlib.PurePosixPath(path).parent;require(base is not None,'actor clip root missing');target=str(base/child['file']);visit(dict(child,file=target),sub,pathlib.PurePosixPath(path).parent if kind=='archive' else None,pools.get(path) if kind=='graph' else None)
    for e in manifest['characters']:
        pools[str(relative(e['graph']['file']))]=pathlib.PurePosixPath(e['source']['file']).parent/'Files'
        for field,kind in [('presentation','presentation'),('actor_archive','archive'),('source','source'),('library','library'),('graph','graph'),('lighting','lighting')]:visit(e[field],kind)
        if 'library_ssaa1' in e:visit(e['library_ssaa1'],'library')
        if VULKAN[0] in e:
            frame=str(pathlib.PurePosixPath(e['graph']['file']).parent.parent/VULKAN[1])
            require(e[VULKAN[0]]['file']==frame,'vulkan_frame must be '+frame)
            visit(e[VULKAN[0]],'opaque');folder=pathlib.PurePosixPath(e[VULKAN[0]]['file']).parent.parent
            for name in blob_names((root/e[VULKAN[0]]['file']).read_bytes()):
                path=str(folder/name);require(path in indexed,'vulkan blob is not in the bundle: '+path);runtime.add(path)
    if 'scene' in manifest:visit(manifest['scene']['objects'],'scene_objects')
    # The readers of the documents references() leaves opaque open the files they name by a "file" key, relative to the
    # document's folder or a folder above it.
    queue=[path for path in runtime if path.endswith('.json')];scanned=set()
    while queue:
        path=queue.pop()
        if path in scanned:continue
        scanned.add(path)
        for name in file_names(load(root/path)):
            name=pathlib.PurePosixPath(name)
            if name.is_absolute() or '..' in name.parts:continue
            for folder in pathlib.PurePosixPath(path).parents:
                if (named:=str(folder/name)) in indexed:
                    runtime.add(named)
                    if named.endswith('.json'):queue.append(named)
    return runtime
def verify(root):
    """root: an extracted package or a bundle directory."""
    root=pathlib.Path(root).resolve();manifest=load(root/'bundle.json')
    require(len({e['id'] for e in manifest['characters']})==len(manifest['characters']),'duplicate character ID')
    sizes={p.relative_to(root).as_posix():p.stat().st_size for p in root.rglob('*') if p.is_file() and p!=root/'bundle.json'}
    runtime=reached(root,manifest,sizes);package=(root/DEFINITION).is_file()
    for e in manifest['characters']:check_coverage(root,e,package);motion_media_faces(root,e)
    unreached=sorted(set(sizes)-runtime);require(not unreached,'packaged files no runtime document names: '+', '.join(unreached))
    return dict(schema='metal-native-bundle-verify/v1',bundle_sha256=digest(root/'bundle.json'),characters=[e['id'] for e in manifest['characters']],file_count=len(sizes),byte_count=sum(sizes.values()))

def prune(root,manifest):
    """For a tool that edits the extracted package or bundle directory at root, before it lists root's files again: deletes each
    file under root that reached (manifest: its bundle.json as the tool will write it) leaves out, and each directory it leaves
    empty. Returns the deleted paths."""
    root=pathlib.Path(root)
    present={p.relative_to(root).as_posix() for p in root.rglob('*') if p.is_file()}-{'bundle.json'}
    gone=present-reached(root,manifest,present)
    for rel in gone:
        (root/rel).unlink();folder=(root/rel).parent
        while folder!=root and not any(folder.iterdir()):folder.rmdir();folder=folder.parent
    return sorted(gone)

def main():
    p=argparse.ArgumentParser();sub=p.add_subparsers(dest='command',required=True)
    sub.add_parser('verify').add_argument('bundle')
    print(json.dumps(verify(p.parse_args().bundle),indent=2))
if __name__=='__main__':main()
