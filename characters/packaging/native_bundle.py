#!/usr/bin/env python3
"""Build/verify relocatable native character assets without Unity, Metal or network.
build writes a bundle directory (pack_v2's input) whose references are SHA-bound; only the generated HDRI/lighting
descriptors may be rebased. verify and prune also take an extracted package (character.json beside bundle.json), whose
references name entries from its root.
"""
from __future__ import annotations
import argparse, hashlib, json, os, pathlib, shutil, uuid, sys
from dataclasses import dataclass
sys.path.insert(0,str(pathlib.Path(__file__).resolve().parents[2]/'agent/agentd'))
from resource_store import clone_or_copy, digest
from character import pack_rows
import neutral_package, package_format

class BundleError(ValueError): pass
# The Windows frame table: entry field, path in the folder that holds graph/; its blob records name files of that folder.
VULKAN=('vulkan_frame','vulkan/frame.bin')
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
    return json.loads(pathlib.Path(path).read_bytes(),object_pairs_hook=unique,parse_constant=lambda v:(_ for _ in ()).throw(BundleError(f'nonfinite JSON: {v}')))
def json_bytes(value): return (json.dumps(value,ensure_ascii=False,indent=2,allow_nan=False)+'\n').encode()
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
    """Only fields actually consumed by the current typed native readers.
    Other absolute paths are provenance, not silently treated as runtime inputs.
    """
    if kind=='source':
        require(doc.get('schema') in ['endfield-whole-source-sampler-v4','endfield-native-character-manifest-v1'],'unknown source schema')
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
        require(doc.get('schema')=='metal-program-library-v1','unknown program schema')
        # A Windows package leaves the Metal artifacts out and keeps the manifest.
        for i,p in enumerate(doc['programs']):
            for artifact in ['library','msl','air','reflection']:
                if p.get(artifact):yield ('programs',i,artifact),p[artifact],'optional_blob'
    elif kind=='graph':
        require(doc.get('schema')=='metal-frame-graph-v1','unknown graph schema')
        for key in ['textures','passes','frame_inputs']:
            for p,r in pointers(doc.get(key),(key,)):yield p,r,'blob'
    elif kind=='archive':
        require(doc.get('schema')=='metal-actor-source-export-v1','unknown actor schema')
        yield ('rig',),doc['rig'],'opaque'
        for i,r in enumerate(doc['clips']):yield ('clips',i),r,'actor_clip'
    elif kind=='actor_clip':
        require(doc.get('schema') in ('metal-actor-clip-v1','metal-actor-clip-v2') and (doc['schema']=='metal-actor-clip-v2')==('base' in doc),'unknown actor clip schema')
        # The oracle file is test and build-time evidence; a release bundle may leave it out.
        yield ('keys',),doc['keys'],'blob';yield ('oracle',),doc['oracle'],'optional_blob'
        if 'base' in doc:yield ('base','keys'),doc['base']['keys'],'blob';yield ('base','bones'),doc['base']['bones'],'blob'
    elif kind=='presentation':
        require(doc.get('schema')=='endfield-character-pack/v1','unknown presentation document schema')
        typed={'animation/motion-media.json':'motion_media','animation/facial-animations.json':'facial_library','interaction/bone-physics.json':'bone_physics','interaction/composites.json':'composites'}
        for section in ['render','animation','interaction']:
            for p,r in pointers(doc.get(section),(section,),pinned=False):
                # render.manifest names the native source manifest, which the entry's source reaches.
                if p==('render','manifest'):continue
                yield p,r,typed.get(r['file'],'opaque')
    elif kind=='facial_library':
        require(doc.get('schema')=='endfield-runtime-facial-library/v1','unknown facial library schema')
        for i,row in enumerate(doc['clips']):yield ('clips',i,'animation'),row['animation'],'opaque'
    elif kind=='composites':
        require(doc.get('schema')=='endfield-runtime-composites/v1','unknown composite schema')
        for i,row in enumerate(doc['entities']):
            yield ('entities',i,'archive'),row['archive'],'archive'
            yield ('entities',i,'palette'),row['palette'],'opaque'
    elif kind=='motion_media':
        require(doc.get('schema') in ['endfield-motion-media/v1','endfield-motion-media/v2'],'unknown motion media schema')
        for i,track in enumerate(doc['tracks']):
            # v2 tracks without BGM carry no audio.
            if doc['schema']=='endfield-motion-media/v1' or 'audio' in track:yield ('tracks',i,'audio'),track['audio'],'blob'
            if doc['schema']=='endfield-motion-media/v2' and 'camera' in track:yield ('tracks',i,'camera'),track['camera'],'blob'
    elif kind=='bone_physics':
        require(doc.get('schema') in ['metal-actor-bone-physics/v1','metal-actor-bone-physics/v2'],'unknown bone physics schema')
        for i,r in enumerate(doc['source_files']):yield ('source_files',i),r,'blob'
    elif kind=='lighting':
        require(doc.get('schema')=='metal-product-lighting/v1','unknown lighting schema')
        yield ('sphere_source',),doc['sphere_source'],'opaque'
        if doc.get('environment'):yield ('environment',),doc['environment'],'hdri'
    elif kind=='hdri':
        require(doc.get('schema')=='metal-product-hdri-environment-input-v1','unknown HDRI schema')
        for key in ['source_manifest','probe_evidence']:yield (key,),doc[key],'opaque'
        yield ('reflection_cube',),doc['reflection_cube'],'blob'
    elif kind=='scene_objects':
        require(doc.get('schema')=='endfield-scene-objects-v1','unknown scene objects schema')
    elif kind not in ['blob','optional_blob','opaque']:raise BundleError('unknown component kind: '+kind)

@dataclass
class Copied:
    path:str
    sha256:str
    byte_count:int
    def ref(self):return dict(file=self.path)

class Builder:
    def __init__(self,root):self.root=pathlib.Path(root);self.files={};self.folded={};self.documents={}
    def target(self,path):
        p=relative(str(path));fold=str(p).casefold()
        require(fold not in self.folded or self.folded[fold]==str(p),'case-colliding portable path')
        self.folded[fold]=str(p);out=self.root/str(p);out.parent.mkdir(parents=True,exist_ok=True);return out
    def record(self,path,sha,size,role):
        key=str(path);old=self.files.get(key)
        require(old is None or (old['sha256']==sha and old['byte_count']==size),'different bytes at '+key)
        if old:old['roles']=sorted(set(old['roles']+[role]))
        else:self.files[key]=dict(file=key,sha256=sha,byte_count=size,roles=[role])
        return Copied(key,sha,size)
    def copy(self,source,target,expected=None,expected_size=None,role='runtime'):
        source=pathlib.Path(source);require(source.is_file(),'missing dependency: '+str(source))
        sha=digest(source);size=source.stat().st_size
        require(expected is None or sha==expected,'source SHA mismatch: '+str(source));require(expected_size is None or size==expected_size,'source byte count mismatch: '+str(source))
        out=self.target(target)
        if not out.exists():clone_or_copy(source,out)
        require(digest(out)==sha and out.stat().st_size==size,'copied bytes mismatch: '+str(out))
        return self.record(target,sha,size,role)
    def component(self,source,target,kind,expected=None,expected_size=None,actor_source_root=None,actor_target_root=None,pool=None):
        """pool: for a graph, (source Files directory, its bundle path), where a blob absent under graph/ is read by SHA, as verify does."""
        source=pathlib.Path(source).resolve();target=str(relative(str(target)))
        if kind=='optional_blob':
            if not source.is_file():return None
            kind='blob'
        identity=(str(source),target,kind)
        source_base=actor_source_root if kind=='actor_clip' else source.parent
        target_base=actor_target_root if kind=='actor_clip' else pathlib.PurePosixPath(target).parent
        require(source_base is not None and target_base is not None,'actor clip must resolve against its archive root')
        if identity in self.documents:return self.documents[identity]
        original=self.copy(source,target,expected,expected_size,'runtime_'+kind)
        if kind in ['blob','opaque']:self.documents[identity]=original;return original
        doc=load(source);changed=False
        refs=list(references(doc,kind))
        for p,r,sub in refs:
            raw=r['file'];abs_path=pathlib.PurePosixPath(raw).is_absolute()
            # ProductHDRIInput currently accepts an absolute proof reference.
            # Rebase only this explicit consumed boundary, never arbitrary blobs.
            require(not abs_path or kind=='hdri' and p in [('source_manifest',),('probe_evidence',)],'absolute runtime dependency: '+str(p))
            src=(pathlib.Path(raw) if abs_path else source_base/str(relative(raw))).resolve()
            if not abs_path:require(src.is_relative_to(source_base.resolve()),'source dependency symlink escapes component')
            if abs_path:rel='evidence/'+r['sha256']+'.json'
            else:rel=raw
            dst=target_base/rel
            if pool is not None and not src.is_file():src=pool[0]/(r['sha256']+'.bytes');dst=pool[1]/(r['sha256']+'.bytes')
            child=self.component(src,str(dst),sub,r.get('sha256'),r.get('byte_count'),source.parent if kind=='archive' else None,pathlib.PurePosixPath(target).parent if kind=='archive' else None)
            if child is None:continue
            if 'sha256' in r and child.sha256 != r['sha256'] or rel != raw:
                require(kind in ['hdri','lighting'],'unexpected payload/source mutation')
                r['file']=rel;r['sha256']=child.sha256
                if 'byte_count' in r:r['byte_count']=child.byte_count
                changed=True
        if changed:
            # Only this generated descriptor is rewritten. Its consuming reference receives the new SHA.
            out=self.root/target;data=json_bytes(doc);out.write_bytes(data)
            self.files.pop(target);original=self.record(target,hashlib.sha256(data).hexdigest(),len(data),'runtime_'+kind)
        self.documents[identity]=original;return original

def character_coverage(root,entry,required=(),package=False):
    """required: appearances besides the default that must show the default clip fully prepared; package: root is an extracted
    package."""
    source=load(root/entry['source']['file']);graph=load(root/entry['graph']['file']);pack=load(root/entry['presentation']['file']);archive=load(root/entry['actor_archive']['file'])
    presentation=(root/entry['presentation']['file']).parent
    contract=load(pack_rows.resolve(presentation,pack_rows.single(pack,'animation','palette_contract')))
    aliases={}
    shared=pack_rows.find(presentation,pack,'interaction','shared-interactions.json')
    if shared:
        doc=load(shared);require(doc['schema']=='endfield-shared-interactions/v1','unsupported shared interactions')
        aliases=doc['visibility_aliases']
        original={c['name'] for c in contract['clips']};playable={c['name'] for c in archive['clips']}
        require(set(aliases).issubset(playable) and all(v in original and k not in original for k,v in aliases.items()),'invalid derived visibility aliases')
    prepared={i for p in graph['passes'] for i in p.get('draws',[])};by_mesh={}
    # Forward draws test depth Equal against the pre-pass, so a transparent depth write there hides what lies behind it.
    for i in (i for p in graph['passes'] if p['phase']=='pre-gbuffer' for i in p.get('draws',[])):
        require(source['draws'][i]['queue']<=2500,'transparent draw in the pre-gbuffer pass: '+source['draws'][i]['mesh'])
    for i,d in enumerate(source['draws']):
        # NativeEndfieldRenderer source schedule: opaque PreGBuffer only.
        if (d['pass_name']!='PreGBuffer' or d['queue']<=2500) and d.get('serialized_disabled_lightmode_match') is not True:by_mesh.setdefault(d['mesh'],[]).append(i)
    blocked={};appearances=[a['id'] for a in pack['appearances']]
    require(pack['id']==entry['id'],'bundle/presentation document character identity mismatch')
    require(entry['default_appearance'] in appearances,'default appearance absent from the presentation document')
    require(entry['default_clip'] in {c['name'] for c in archive['clips']},'default clip absent from ActorArchive')
    composites={}
    composite_path=pack_rows.find(presentation,pack,'interaction','composites.json')
    if composite_path:
        base=presentation/'interaction'
        def checked(ref):
            # A package names the entry from its root; a bundle directory pins it by SHA beside composites.json.
            path=(presentation if package else base)/str(relative(ref['file']))
            require(path.resolve().is_relative_to(root.resolve()) and (package or digest(path)==ref['sha256']),'composite dependency identity mismatch')
            return load(path)
        doc=load(composite_path)
        require(doc.get('schema')=='endfield-runtime-composites/v1','invalid composite owner')
        entities={}
        for entity in doc['entities']:
            require(entity['id'] not in entities,'duplicate composite entity')
            palette=checked(entity['palette']);aux=checked(entity['archive'])
            names=[m['mesh'] for m in palette['meshes']]
            require(names and all(n.startswith('entity:'+entity['id']+'/') for n in names),'invalid composite mesh namespace')
            entities[entity['id']]=(names,{c['name'] for c in aux['clips']})
        owner_clips={c['name'] for c in archive['clips']}
        for binding in doc['bindings']:
            require(binding['ownerClip'] in owner_clips and binding['entity'] in entities,'invalid composite binding owner')
            names,clips=entities[binding['entity']]
            require(binding['animation'] in clips,'absent composite source animation')
            composites.setdefault(binding['ownerClip'],set()).update(names)
    # Draw coverage depends on the mesh alone. Only deficient meshes can block a clip.
    def failure(name):
        indices=by_mesh.get(name)
        if not indices:return dict(mesh=name,reason='absent_source_mesh')
        missing=[i for i in indices if i not in prepared]
        if missing:return dict(mesh=name,reason='unprepared_source_draws',draws=missing)
        return None

    deficient=[(mesh,problem) for mesh in contract['meshes'] if (problem:=failure(mesh['mesh']))]
    extra={clip:[problem for name in sorted(names) if (problem:=failure(name))]
           for clip,names in composites.items()}
    for appearance in appearances:
        for clip in archive['clips']:
            name=clip['name']
            visibility_clip=aliases.get(name,name)
            missing=[problem for mesh,problem in deficient
                     if (mesh.get('visible_with_clips') is None or visibility_clip in mesh['visible_with_clips'])
                     and (mesh.get('appearances') is None or appearance in mesh['appearances'])]
            missing.extend(extra.get(name,()))
            if missing:blocked[appearance+':'+name]=missing
    require(entry['default_appearance']+':'+entry['default_clip'] not in blocked,'default clip is not fully prepared')
    for appearance in required:
        require(appearance in appearances and appearance+':'+entry['default_clip'] not in blocked,'default clip is not fully prepared in appearance '+appearance)
    return dict(clip_count=len(archive['clips']),appearances=appearances,prepared_draws=len(prepared),source_draws=len(source['draws']),blocked_clip_appearance_count=len(blocked),blocked=blocked,scope='geometry draw closure only; no GPU, fidelity, missing-UV or material acceptance inferred')

def motion_media_faces(root,entry):
    pack=load(root/entry['presentation']['file']);base=(root/entry['presentation']['file']).parent/'animation'
    def checked(file):
        path=pack_rows.find(base.parent,pack,'animation',file)
        if path is None:return None
        return load(path)
    media=checked('motion-media.json')
    if media is None or media['schema']!='endfield-motion-media/v2':return
    faces=[t['face'] for t in media['tracks'] if 'face' in t]
    if not faces:return
    library=checked('facial-animations.json');ids={row.get('id') for row in library['clips']} if library else set()
    require(all(isinstance(f,dict) and isinstance(f.get('facial_animation'),str) and f['facial_animation'] in ids for f in faces),'motion media face names an absent facial animation')

def emitted(scene,record,metal):return neutral_package.dumps(neutral_package.emit_metal(scene,metal,record)).encode()
def require_emitted(raw):
    """The frame graph bytes raw must be in emit_metal's form: the Windows packager splits them into the neutral package."""
    scene,metal,record=neutral_package.split(json.loads(raw))
    require(emitted(scene,record,metal)==raw,'neutral package does not emit the frame graph byte for byte')
def neutral_path(entry,path):return str(pathlib.PurePosixPath(entry['graph']['file']).parent.parent/path)
def vulkan_blobs(data):
    """(name, size) of each blob record of the frame table bytes data."""
    f=package_format;head=f.STRUCTS['Header']
    require(data[:8]==f.MAGIC and len(data)>=head.size,'vulkan frame table is not '+f.MAGIC.decode())
    h=head.unpack(data)
    require(h['version']==f.VERSION,f"vulkan frame table is version {h['version']}, not {f.VERSION}")
    require(h['header_bytes']==head.size and h['file_bytes']==len(data),'vulkan frame table length mismatch')
    for t in f.TABLES:
        size=1 if t=='strings' else f.table_struct(t).size
        require(head.size<=h[t+'_offset'] and h[t+'_offset']+h[t+'_count']*size<=len(data),'vulkan frame table lies outside the file: '+t)
    strings=data[h['strings_offset']:h['strings_offset']+h['strings_count']];blob=f.table_struct('blobs')
    for i in range(h['blobs_count']):
        b=blob.unpack(data,h['blobs_offset']+i*blob.size);end=strings.find(b'\0',b['file'])
        require(end>=0,'vulkan blob name is not NUL-terminated');name=strings[b['file']:end].decode(errors='replace')
        require(f.blob_name_ok(name),'vulkan blob name leaves the character directory: '+name)
        yield name,b['size']
def write_neutral(root,entry,graph):
    """For tools that change a frame graph: writes graph as entry's frame graph, in emit_metal's form.
    root is the bundle directory; the caller lists the file in bundle.json."""
    # The Vulkan frame table was built from the old graph.
    entry.pop(VULKAN[0],None)
    scene,metal,record=neutral_package.split(graph)
    (pathlib.Path(root)/entry['graph']['file']).write_bytes(emitted(scene,record,metal))

def build(recipe_path,output):
    recipe_path=pathlib.Path(recipe_path).resolve();recipe=load(recipe_path);require(recipe.get('schema')=='metal-native-bundle-recipe/v1','unknown recipe')
    output=pathlib.Path(output).resolve();require(not output.exists(),'output already exists');output.parent.mkdir(parents=True,exist_ok=True)
    staging=output.with_name(output.name+'.partial-'+uuid.uuid4().hex);staging.mkdir();b=Builder(staging)
    try:
        entries=[]
        for c in recipe['characters']:
            name=c['id'];relative(name);require('/' not in name and name not in [e['id'] for e in entries],'duplicate/invalid character id')
            e=dict(id=name,default_clip=c['default_clip'],default_appearance=c.get('default_appearance','default'))
            # The presentation document sits in the character folder; its rows name files from that folder.
            for field,kind,directory in [('presentation','presentation',None),('actor_archive','archive','actor'),('source','source','source'),('library','library','programs'),('graph','graph','graph'),('lighting','lighting','lighting')]:
                item=c[field];path=pathlib.Path(item['file']);path=path if path.is_absolute() else recipe_path.parent/path
                dest=f'characters/{name}/presentation.json' if directory is None else f'characters/{name}/{directory}/{path.name}'
                if field=='source':pool=(path.resolve().parent/'Files',pathlib.PurePosixPath(dest).parent/'Files')
                e[field]=b.component(path,dest,kind,item.get('sha256'),item.get('byte_count'),pool=pool if kind=='graph' else None).ref()
            require(load(staging/e['presentation']['file'])['id']==name,'presentation document/native character identity mismatch')
            require_emitted((staging/e['graph']['file']).read_bytes())
            if 'library_ssaa1' in c:
                # Fixed name beside manifest.json, whose artifacts it shares.
                item=c['library_ssaa1'];path=pathlib.Path(item['file']);path=path if path.is_absolute() else recipe_path.parent/path
                e['library_ssaa1']=b.component(path,f'characters/{name}/programs/manifest-ssaa1.json','library',item.get('sha256'),item.get('byte_count')).ref()
            entries.append(e)
        # Scene data is shared by every character.
        scene={}
        if 'scene' in recipe:
            item=recipe['scene']['objects'];path=pathlib.Path(item['file']);path=path if path.is_absolute() else recipe_path.parent/path
            scene['objects']=b.component(path,'scene/objects.json','scene_objects',item.get('sha256'),item.get('byte_count')).ref()
        manifest=dict(schema='metal-native-character-bundle/v1',characters=entries,**(dict(scene=scene) if scene else {}))
        (staging/'bundle.json').write_bytes(json_bytes(manifest));verify(staging);staging.rename(output);return output
    except BaseException:
        shutil.rmtree(staging);raise

def file_names(value):
    """Each string "file" of a dict under value, rows nested in a row included."""
    if isinstance(value,dict):
        if isinstance(value.get('file'),str):yield value['file']
        for child in value.values():yield from file_names(child)
    elif isinstance(value,list):
        for child in value:yield from file_names(child)

def reached(root,manifest,indexed):
    """The paths of indexed ({path: row}, the files under root but bundle.json) that manifest (root's bundle.json) and, in an
    extracted package, its character.json reach."""
    return (package_reached if (pathlib.Path(root)/DEFINITION).is_file() else bundle_reached)(root,manifest,indexed)

def package_reached(root,manifest,indexed):
    """reached of an extracted package: character.json, each entry a "file" of a reached document or of manifest names from the
    package root, each blob a reached vulkan frame table names, and the import reports. A name indexed lacks raises."""
    root=pathlib.Path(root);runtime={DEFINITION};queue=[load(root/DEFINITION),manifest]
    frames={e[VULKAN[0]]['file'] for e in manifest['characters'] if VULKAN[0] in e}
    def add(name,what):require(name in indexed,what+' names no package entry: '+name);runtime.add(name)
    while queue:
        for name in file_names(queue.pop()):
            # character.json's render.native_bundle: manifest stands for it.
            if (name:=str(relative(name)))=='bundle.json' or name in runtime:continue
            add(name,'reference')
            if name.endswith('.json'):
                queue.append(doc:=load(root/name))
                # The renderer reads each clip's own keys: another clip naming the same entry does not stand for them.
                if isinstance(doc,dict) and str(doc.get('schema')).startswith('metal-actor-clip-'):
                    required=[doc.get('keys')]+([doc['base'].get('keys'),doc['base'].get('bones')] if 'base' in doc else [])
                    require(all(isinstance(r,dict) and isinstance(r.get('file'),str) for r in required),'actor clip names no keys or base keys/bones: '+name)
            elif name in frames:
                for blob,_ in vulkan_blobs((root/name).read_bytes()):add(blob,'vulkan blob')
    reports={n for n in indexed if n.startswith('provenance/') and n.endswith('.json') and isinstance(d:=load(root/n),dict) and d.get('schema') in REPORTS}
    return runtime|reports

def bundle_reached(root,manifest,indexed):
    """reached of a bundle directory build writes: references resolve from their document's folder, pinned by SHA."""
    visited=set();runtime=set();pools={}
    def visit(ref,kind,actor_root=None,pool=None):
        named=path=str(relative(ref['file']));item=indexed.get(path)
        # As the runtime does, a graph blob absent under graph/ is read from the character's source Files by SHA.
        if item is None and pool is not None:path=str(pool/(ref['sha256']+'.bytes'));item=indexed.get(path)
        if item is None and kind=='optional_blob':return
        require(item is not None,'reference names no bundle file: '+named);runtime.add(path)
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
            require(e[VULKAN[0]]['file']==neutral_path(e,VULKAN[1]),'vulkan_frame must be '+neutral_path(e,VULKAN[1]))
            visit(e[VULKAN[0]],'opaque');folder=pathlib.PurePosixPath(e[VULKAN[0]]['file']).parent.parent
            for name,_ in vulkan_blobs((root/e[VULKAN[0]]['file']).read_bytes()):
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
def verify(root,required=None):
    """root: an extracted package or a bundle directory build writes. required: {character id: appearances besides its default
    that must show its default clip fully prepared}."""
    required=required or {}
    root=pathlib.Path(root).resolve();manifest=load(root/'bundle.json');require(manifest.get('schema')=='metal-native-character-bundle/v1','unknown bundle')
    require(len({e['id'] for e in manifest['characters']})==len(manifest['characters']),'duplicate character ID')
    sizes={p.relative_to(root).as_posix():p.stat().st_size for p in root.rglob('*') if p.is_file() and p!=root/'bundle.json'}
    indexed={rel:dict(file=rel) for rel in sizes};bytes_total=sum(sizes.values())
    runtime=reached(root,manifest,indexed);package=(root/DEFINITION).is_file()
    for e in manifest['characters']:character_coverage(root,e,required.get(e['id'],()),package);motion_media_faces(root,e)
    unreached=sorted(set(indexed)-runtime);require(not unreached,'packaged files no runtime document names: '+', '.join(unreached))
    return dict(schema='metal-native-bundle-verify/v1',bundle_sha256=digest(root/'bundle.json'),characters=[e['id'] for e in manifest['characters']],**({'scene':manifest['scene']} if 'scene' in manifest else {}),file_count=len(indexed),runtime_file_count=len(runtime),byte_count=bytes_total,all_runtime_dependencies_relative=True,unity_runtime_required=False)

def prune(root,manifest):
    """For a tool that edits the extracted package or bundle directory at root, before it lists root's files again: deletes each
    file under root that reached (manifest: its bundle.json as the tool will write it) leaves out, and each directory it leaves
    empty. Returns the deleted paths."""
    root=pathlib.Path(root)
    present={rel:dict(file=rel) for rel in (p.relative_to(root).as_posix() for p in root.rglob('*') if p.is_file()) if rel!='bundle.json'}
    gone=set(present)-reached(root,manifest,present)
    for rel in gone:
        (root/rel).unlink();folder=(root/rel).parent
        while folder!=root and not any(folder.iterdir()):folder.rmdir();folder=folder.parent
    return sorted(gone)

def verify_isolated(root):
    root=pathlib.Path(root).resolve()
    # Preload pathlib's lazy stdlib glob implementation before isolating assets.
    list(root.rglob('bundle.json'));state={'enabled':True,'opens':0}
    def audit(event,args):
        if state['enabled'] and event=='open' and isinstance(args[0],(str,bytes)):
            path=pathlib.Path(os.fsdecode(args[0])).resolve()
            require(path.is_relative_to(root),'external read during isolated bundle verification: '+str(path))
            state['opens']+=1
    sys.addaudithook(audit)
    try:result=verify(root)
    finally:state['enabled']=False
    result.update(external_resource_reads_allowed=False,checked_open_calls=state['opens'])
    return result

def main():
    p=argparse.ArgumentParser();sub=p.add_subparsers(dest='command',required=True)
    a=sub.add_parser('build');a.add_argument('--recipe',required=True);a.add_argument('--output',required=True)
    a=sub.add_parser('verify');a.add_argument('bundle');a.add_argument('--receipt');a.add_argument('--deny-external-reads',action='store_true')
    args=p.parse_args()
    if args.command=='build':result=verify(build(args.recipe,args.output))
    else:result=(verify_isolated if args.deny_external_reads else verify)(args.bundle)
    if getattr(args,'receipt',None):pathlib.Path(args.receipt).write_bytes(json_bytes(result))
    print(json.dumps(result,indent=2))
if __name__=='__main__':main()
