"""Export trained runs as an endfield-voice-pack/v1 file (format: notes/plans/voice-pack-import-20261130.md).
python3 export_voice_pack.py --root <training root> --spec <spec.json> --out <file> [--pretrained <pretrained_models>]
spec: {"voice_id","version","languages":{"zh":{"run","game_lexicon","default_reference_id","profiles":{"":{"variant","postprocess","inference_parameters"}}}}}"""
import argparse,hashlib,io,json,os,pathlib,re,sys,tarfile,wave
import yaml
import voice_packs
from voice_packs import PARAMETERS,PROFILE,SCHEMA,TURBO,VERSION,VOICE_ID
LANGUAGES={'chinese':'zh','japanese':'ja'}

def need(ok,why):
    if not ok:raise SystemExit('export_voice_pack: '+why)
def jsonl(path):return [json.loads(x) for x in pathlib.Path(path).read_text(encoding='utf-8').splitlines()]
def digest(path):
    h=hashlib.sha256()
    with open(path,'rb') as f:
        for block in iter(lambda:f.read(1<<20),b''):h.update(block)
    return h.hexdigest()

def check_spec(spec):
    need(isinstance(spec.get('voice_id'),str) and re.fullmatch(VOICE_ID,spec['voice_id']),f'spec voice_id must match {VOICE_ID}')
    need(isinstance(spec.get('version'),str) and re.fullmatch(VERSION,spec['version']),f'spec version must match {VERSION}')
    need(spec.get('languages') and set(spec['languages'])<={'zh','ja'},'spec languages must be a non-empty subset of zh, ja')
    for lang,ls in spec['languages'].items():
        need(isinstance(ls.get('run'),str) and re.fullmatch(r'[^/\\]+',ls['run']) and ls['run'] not in ('.','..'),f'{lang}: spec run must be a run directory name')
        need(isinstance(ls.get('game_lexicon'),bool),f'{lang}: spec game_lexicon must be true or false')
        need(ls.get('default_reference_id') is None or isinstance(ls['default_reference_id'],str),f'{lang}: spec default_reference_id must be a string or null')
        need(isinstance(ls.get('profiles'),dict) and '' in ls['profiles'],f'{lang}: spec profiles must include the default profile ""')
        for name,p in ls['profiles'].items():
            need(re.fullmatch(PROFILE,name),f'{lang}: profile {name!r} must match {PROFILE}')
            need(set(p)=={'variant','postprocess','inference_parameters'},f'{lang}: profile {name!r} must have exactly variant, postprocess, inference_parameters')
            need(p['variant'] in ('v5dev','v5turbo') and p['postprocess'] in ('fix',None),f'{lang}: profile {name!r} variant must be v5dev or v5turbo and postprocess "fix" or null')
            need(isinstance(p['inference_parameters'],dict) and set(p['inference_parameters'])<=PARAMETERS,f'{lang}: profile {name!r} inference_parameters keys must be in {sorted(PARAMETERS)}')

def default_reference(root,run,manifest):
    refs=[r for r in jsonl(run/'train/source.jsonl') if 3<=r['duration']<=9]
    need(refs,f'{run.name}: train/source.jsonl has no reference of 3-9 s')
    ref=max(refs,key=lambda r:r['review']['neutral_probability'])
    if manifest.get('parent_run'):
        parent=root/'runs'/manifest['parent_run'];need(parent.parent==root/'runs',f'{run.name}: parent_run must be a run directory name')
        old=[r for r in jsonl(parent/'train/source.jsonl') if 3<=r['duration']<=9]
        need(old,f'{run.name}: parent run {parent.name} has no reference of 3-9 s')
        expected=max(old,key=lambda r:r['review']['neutral_probability'])
        matches=[r for r in refs if r['wav_sha256']==expected['wav_sha256']]
        need(len(matches)==1,f'{run.name} must keep its parent run {parent.name}\'s default reference {expected["wav"]}')
        ref=matches[0]
    return ref

def select_s1(run):
    cfg=yaml.safe_load((run/'s1.yaml').read_text(encoding='utf-8'))
    vals=jsonl(pathlib.Path(cfg['output_dir'])/'validation.jsonl');need(vals,f'{run.name}: s1 validation.jsonl is empty')
    e=min(vals,key=lambda r:r['val_total_loss'])['epoch']
    found=sorted(pathlib.Path(cfg['train']['half_weights_save_dir']).glob(f'*-e{e}.ckpt'))
    need(len(found)==1,f'{run.name}: expected one *-e{e}.ckpt for the best s1 epoch, found {len(found)}')
    return found[0],e

def select_s2(run):
    vals=[r for r in jsonl(run/'train/validation.jsonl') if r['epoch']>0];need(vals,f'{run.name}: train/validation.jsonl has no epoch after 0')
    e=min(vals,key=lambda r:r['heldout_cfm_loss'])['epoch']
    found=sorted((run/'weights_s2').glob(f'*_e{e}_*.pth'))
    need(len(found)==1,f'{run.name}: expected one weights_s2/*_e{e}_*.pth for the best s2 epoch, found {len(found)}')
    return found[0],e

def prove_s1(run,s1,pre):
    evidence=json.loads((run/'gpt-weight-change.json').read_text(encoding='utf-8'))
    need(evidence['changed_tensors']>0,f'{run.name}: gpt-weight-change.json records no changed GPT tensor')
    import torch
    load=lambda path:torch.load(path,map_location='cpu',weights_only=True)['weight']
    original,selected=load(pre/'s1v3.ckpt'),load(s1)
    changed=sum(not torch.equal(selected[k],original[k]) for k in selected)
    need(changed>0,f'{run.name}: selected s1 {s1.name} equals pretrained s1v3.ckpt')
    return changed

def prove_s2(repo,run,s2):
    # process_ckpt imports tools.i18n from the upstream checkout root.
    sys.path[:0]=[str(repo/'GPT_SoVITS'),str(repo)]
    from process_ckpt import load_sovits_new
    lora_b=[v for k,v in load_sovits_new(str(s2))['weight'].items() if 'lora_B' in k]
    nonzero=sum(bool(v.count_nonzero()) for v in lora_b)
    need(lora_b and nonzero==len(lora_b),f'{run.name}: selected s2 {s2.name} has {len(lora_b)-nonzero} of {len(lora_b)} LoRA B tensors all zero')
    return nonzero

def bank_references(root,run,default):
    bankpath=root/'data/adaptation-v1'/(run.name+'.json')
    if not bankpath.exists():return []
    bank=json.loads(bankpath.read_text(encoding='utf-8'));need(bank['run']==run.name,f'{bankpath} belongs to run {bank["run"]}')
    refs=[r for r in bank['reference_bank'] if r['origin']=='frozen_training_split' and 3<=r['acoustic']['duration_seconds']<=9]
    for r in refs:need(r['character']==default['character'] and r['language']==default['language'],f'{bankpath}: reference {r["id"]} is not {default["character"]} {default["language"]}')
    return [{'id':r['id'],'wav':r['wav'],'wav_sha256':r['wav_sha256'],'text':r['text'],'duration_s':r['acoustic']['duration_seconds']} for r in refs]

def export(root,spec,out,pre):
    check_spec(spec);repo=root/'GPT-SoVITS'
    files={};languages={};summary={};commits=set();base={}
    def member(name,path):
        path=pathlib.Path(path);files[name]=path
        return {'file':name,'sha256':digest(path),'bytes':path.stat().st_size}
    for lang,ls in sorted(spec['languages'].items()):
        run=root/'runs'/ls['run'];manifest=json.loads((run/'manifest.json').read_text(encoding='utf-8'))
        need(manifest.get('upstream_commit'),f'{run.name}: manifest.json has no upstream_commit');commits.add(manifest['upstream_commit'])
        variants={p['variant'] for p in ls['profiles'].values()}
        default=default_reference(root,run,manifest)
        need(LANGUAGES.get(default['language'])==lang,f'{run.name}: reference language {default["language"]} does not match spec language {lang}')
        s1,e1=select_s1(run);changed=prove_s1(run,s1,pre)
        entry={'s1':member(f'{lang}/s1.ckpt',s1)};s2=e2=nonzero=None
        if 'v5dev' in variants:s2,e2=select_s2(run);nonzero=prove_s2(repo,run,s2);entry['s2']=member(f'{lang}/s2.pth',s2)
        if 'v5turbo' in variants:base[TURBO]=digest(pre/TURBO)
        refs=bank_references(root,run,default)
        same=[r for r in refs if r['wav_sha256']==default['wav_sha256']]
        if same:default_id=same[0]['id']
        else:default_id='default';refs.append({'id':'default','wav':default['wav'],'wav_sha256':default['wav_sha256'],'text':default['text'],'duration_s':default['duration']})
        need(len({r['id'] for r in refs})==len(refs),f'{run.name}: reference ids repeat')
        entry['game_lexicon']=ls['game_lexicon'];entry['references']=[]
        for r in refs:
            with wave.open(str(r['wav'])) as w:need(w.getnchannels()==1 and w.getsampwidth()==2,f'{run.name}: reference {r["id"]} is not mono 16 bit')
            m=member(f'{lang}/ref/{r["id"]}.wav',r['wav']);need(m['sha256']==r['wav_sha256'],f'{run.name}: reference {r["id"]} wav {r["wav"]} does not match its recorded sha256')
            entry['references'].append({'id':r['id'],**m,'text':r['text'],'duration_s':r['duration_s']})
        chosen=ls['default_reference_id'] if ls.get('default_reference_id') is not None else default_id
        need(chosen in {r['id'] for r in refs},f'{lang}: default_reference_id {chosen} is not among references {[r["id"] for r in refs]}')
        entry['default_reference_id']=chosen;entry['profiles']=ls['profiles'];languages[lang]=entry
        summary[lang]={'run':run.name,'s1':str(s1),'s1_epoch':e1,'gpt_changed_tensors':changed,'s2':s2 and str(s2),'s2_epoch':e2,'lora_b_nonzero_tensors':nonzero,'references':len(refs),'default_reference_id':chosen}
    need(len(commits)==1,f'runs disagree on upstream_commit: {sorted(commits)}')
    pack={'schema':SCHEMA,'voice_id':spec['voice_id'],'version':spec['version'],'gpt_sovits_commit':commits.pop(),'base':base,'languages':languages}
    voice_packs.check(pack);voice=json.dumps(pack,ensure_ascii=False,indent=2).encode()
    tmp=out.with_name(out.name+'.tmp')
    def info(name,size):
        t=tarfile.TarInfo(name);t.size=size;t.mode=0o644;t.mtime=0;t.uid=t.gid=0;t.uname=t.gname='';return t
    with tarfile.open(tmp,'w',format=tarfile.USTAR_FORMAT) as tar:
        tar.addfile(info('voice.json',len(voice)),io.BytesIO(voice))
        for name in sorted(files):
            with open(files[name],'rb') as f:tar.addfile(info(name,os.fstat(f.fileno()).st_size),f)
    os.replace(tmp,out)
    return {'out':str(out),'voice_id':spec['voice_id'],'version':spec['version'],'bytes':out.stat().st_size,'languages':summary}

def main(argv=None):
    p=argparse.ArgumentParser(description='Export trained runs as an endfield-voice-pack/v1 file.')
    p.add_argument('--root',required=True,type=pathlib.Path);p.add_argument('--spec',required=True,type=pathlib.Path);p.add_argument('--out',required=True,type=pathlib.Path)
    p.add_argument('--pretrained',type=pathlib.Path,help='upstream pretrained_models (default <root>/GPT-SoVITS/GPT_SoVITS/pretrained_models)');a=p.parse_args(argv)
    root=a.root.resolve();pre=(a.pretrained or root/'GPT-SoVITS/GPT_SoVITS/pretrained_models').resolve()
    print(json.dumps(export(root,json.loads(a.spec.read_text(encoding='utf-8')),a.out.resolve(),pre),ensure_ascii=False),flush=True)

if __name__=='__main__':main()
