"""Installed voice packs (endfield-voice-pack/v1) under <root>/voices/<voice_id>/ and the one check an uploaded pack passes. Standard library only."""
import hashlib,json,os,pathlib,re,shutil,tarfile,uuid
SCHEMA='endfield-voice-pack/v1'
VOICE_ID=r'^[a-z0-9_-]{1,64}$'
VERSION=r'^[0-9A-Za-z._-]{1,32}$'
PROFILE=r'^[a-z0-9_-]{0,32}$'
TURBO='gsv-v5-pretrained/s2Gv5turbo.pth'
PARAMETERS={'temperature','top_k','text_split_method','cfg_rate','sample_steps'}
MAX_MANIFEST=1<<20
class PackError(Exception):
    """code: invalid_pack, base_mismatch or voice_id_mismatch."""
    def __init__(self,code,detail=None):super().__init__(code if detail is None else f'{code}: {detail}');self.code=code;self.detail=detail
class Entry(dict):
    """A registry entry; voice_id, lang and dir locate its installed files, references are its language's reference clips."""
    def __init__(self,values,voice_id,lang,dir,references):super().__init__(values);self.voice_id,self.lang,self.dir,self.references=voice_id,lang,dir,references
def packs(root):
    """(directory, voice.json) of each installed voice, by voice_id."""
    return [(path.parent,json.loads(path.read_text(encoding='utf-8'))) for path in sorted((root/'voices').glob('*/voice.json')) if not path.parent.name.startswith('.')]
def installed(root):
    """Registry entries keyed <voice_id>:<lang>, or <voice_id>:<lang>@<profile> for a non-default profile."""
    entries={}
    for path,pack in packs(root):
        for lang,spec in pack['languages'].items():
            for profile,values in spec['profiles'].items():
                entries[f"{pack['voice_id']}:{lang}"+('@'+profile if profile else '')]=Entry({**{k:values[k] for k in ('variant','postprocess','inference_parameters')},'game_lexicon':spec['game_lexicon'],
                    'default_reference_id':spec['default_reference_id'],'version':pack['version']},pack['voice_id'],lang,path,spec['references'])
    return entries
def size(path):return sum(f.stat().st_size for f in path.rglob('*') if f.is_file())
def sha256(path):
    digest=hashlib.sha256()
    with open(path,'rb') as f:
        while chunk:=f.read(1<<20):digest.update(chunk)
    return digest.hexdigest()
def base_sha256(root,path):
    """sha256 of a pretrained file, cached in voices/.base-sha256.json by path, size and mtime."""
    cache_path=root/'voices/.base-sha256.json';cache=json.loads(cache_path.read_text(encoding='utf-8')) if cache_path.exists() else {}
    info=path.stat();key=f'{path}:{info.st_size}:{info.st_mtime_ns}'
    if key not in cache:
        cache[key]=sha256(path);cache_path.parent.mkdir(parents=True,exist_ok=True)
        tmp=cache_path.with_name(cache_path.name+'.tmp');tmp.write_text(json.dumps(cache,indent=1),encoding='utf-8');os.replace(tmp,cache_path)
    return cache[key]
def need(ok,detail):
    if not ok:raise PackError('invalid_pack',detail)
def relative(name):
    if not isinstance(name,str):return False
    path=pathlib.PurePosixPath(name)
    return '\\' not in name and str(path)==name and bool(path.parts) and not path.is_absolute() and '..' not in path.parts
def check(pack):
    """The pack's files by tar member name; raises PackError('invalid_pack') when voice.json breaks the format."""
    files={}
    def listed(item,what):
        need(isinstance(item,dict) and relative(item.get('file')) and item['file']!='voice.json',f'{what}: file must be a relative path inside the pack')
        need(isinstance(item.get('sha256'),str) and re.fullmatch('[0-9a-f]{64}',item['sha256']) and type(item.get('bytes')) is int and item['bytes']>=0,f'{what}: sha256 and bytes')
        need(item['file'] not in files,f'{item["file"]} is listed twice');files[item['file']]=item
    need(pack.get('schema')==SCHEMA,f'schema must be {SCHEMA}')
    need(isinstance(pack.get('voice_id'),str) and re.fullmatch(VOICE_ID,pack['voice_id']),'voice_id')
    need(isinstance(pack.get('version'),str) and re.fullmatch(VERSION,pack['version']),'version')
    need(isinstance(pack.get('base'),dict) and all(relative(k) and isinstance(v,str) and re.fullmatch('[0-9a-f]{64}',v) for k,v in pack['base'].items()),'base')
    need(isinstance(pack.get('languages'),dict) and pack['languages'] and set(pack['languages'])<={'zh','ja'},'languages must be a non-empty subset of zh, ja')
    for lang,spec in pack['languages'].items():
        listed(spec.get('s1'),f'{lang}.s1')
        if 's2' in spec:listed(spec['s2'],f'{lang}.s2')
        need(isinstance(spec.get('game_lexicon'),bool),f'{lang}.game_lexicon')
        references=spec.get('references');need(isinstance(references,list) and references,f'{lang}.references')
        for reference in references:
            listed(reference,f'{lang}.references');need(isinstance(reference.get('id'),str) and isinstance(reference.get('text'),str) and type(reference.get('duration_s')) in (int,float),f'{lang}.references: id, text and duration_s')
        need(spec.get('default_reference_id') in [r['id'] for r in references],f'{lang}.default_reference_id is not one of its references')
        profiles=spec.get('profiles');need(isinstance(profiles,dict) and '' in profiles,f'{lang}.profiles needs the default profile ""')
        for name,profile in profiles.items():
            where=f'{lang}.profiles[{name!r}]'
            need(re.fullmatch(PROFILE,name) and isinstance(profile,dict),where)
            need(profile.get('variant') in ('v5dev','v5turbo') and profile.get('postprocess',0) in ('fix',None),f'{where}: variant and postprocess')
            need(isinstance(profile.get('inference_parameters'),dict) and set(profile['inference_parameters'])<=PARAMETERS,f'{where}: inference_parameters')
            need(profile['variant']!='v5dev' or 's2' in spec,f'{where}: v5dev needs the language\'s s2')
            need(profile['variant']!='v5turbo' or TURBO in pack['base'],f'{where}: v5turbo needs {TURBO} in base')
    return files
def install(root,voice_id,body_path,pretrained_dir):
    """Checks the tar at body_path and unpacks it to voices/.incoming/<random>/, which it returns for replace(); on any error nothing of it is left."""
    target=root/'voices/.incoming'/uuid.uuid4().hex;target.mkdir(parents=True)
    try:
        try:tar=tarfile.open(body_path,'r:')
        except tarfile.TarError as error:raise PackError('invalid_pack',f'not an uncompressed tar: {error}') from error
        with tar:
            members=iter(tar);first=next(members,None)
            need(first is not None and first.name=='voice.json' and first.isreg() and first.size<=MAX_MANIFEST,'the first member must be voice.json')
            manifest=tar.extractfile(first).read()
            try:pack=json.loads(manifest)
            except ValueError as error:raise PackError('invalid_pack',f'voice.json: {error}') from error
            need(isinstance(pack,dict),'voice.json must be an object')
            try:files=check(pack)
            except (AttributeError,KeyError,TypeError) as error:raise PackError('invalid_pack',f'voice.json: {error!r}') from error
            if pack['voice_id']!=voice_id:raise PackError('voice_id_mismatch',f'the pack is {pack["voice_id"]}')
            (target/'voice.json').write_bytes(manifest);seen=set()
            # PUT /voices is an external upload: each member's bytes and sha256 and the base sha256 are checked once, here.
            for member in members:
                need(member.isreg(),f'{member.name} is not a regular file')
                need(member.name in files and member.name not in seen,f'{member.name} is not listed in voice.json or repeats')
                item=files[member.name];seen.add(member.name)
                need(member.size==item['bytes'],f'{member.name}: {member.size} bytes, voice.json says {item["bytes"]}')
                path=target/member.name;path.parent.mkdir(parents=True,exist_ok=True);digest=hashlib.sha256();source=tar.extractfile(member)
                with open(path,'xb') as out:
                    while chunk:=source.read(1<<20):digest.update(chunk);out.write(chunk)
                need(digest.hexdigest()==item['sha256'],f'{member.name}: sha256 differs from voice.json')
            need(seen==set(files),f'missing members: {", ".join(sorted(set(files)-seen))}')
        bad=[name for name,sha in sorted(pack['base'].items()) if not (pretrained_dir/name).is_file() or base_sha256(root,pretrained_dir/name)!=sha]
        if bad:raise PackError('base_mismatch',', '.join(bad))
        return target
    except BaseException:
        shutil.rmtree(target);raise
def replace(root,voice_id,incoming):
    """Moves an install()ed directory to voices/<voice_id>/ and deletes the one it replaces; the caller has unloaded every model of voice_id."""
    voices=root/'voices';path=voices/voice_id;old=voices/('.old-'+uuid.uuid4().hex);had=path.exists()
    if had:path.rename(old)
    incoming.rename(path)
    if had:shutil.rmtree(old)
