"""HTTP adapter for renderer clients. Mouth timing comes from cues.py (MRTE attention, then MFA)."""
import argparse,asyncio,contextlib,gc,json,os,pathlib,queue,shutil,subprocess,threading,traceback,uuid
def parse_args(argv=None):
    parser=argparse.ArgumentParser()
    parser.add_argument('port',type=int,nargs='?',default=9888)
    parser.add_argument('--listen-address',default='127.0.0.1')
    return parser.parse_args(argv)
if __name__=='__main__':args=parse_args()
TOKEN_FILE=os.environ.get('AAC_TTS_TOKEN_FILE')
if not TOKEN_FILE:raise SystemExit('Set AAC_TTS_TOKEN_FILE to the TTS token file (mode 0600)')
import anyio
from fastapi import FastAPI,HTTPException,Path,Request as HttpRequest
from fastapi.responses import JSONResponse,Response,StreamingResponse
from pydantic import BaseModel,Field,field_validator
from gsv_shared import REPO,ROOT
from tts_runtime import LexiconInstalled,Runtime
from model_residency import GpuAdmission,GpuBudgetUnavailable,ModelResidency
from segment_meta import TOKEN_HOP_SAMPLES,C2Stream,clause_fields
from cues import CueStream,MfaClient,load_vowel_map
from auth import TokenAuth,load_token
import postprocess,voice_packs
HERE=pathlib.Path(__file__).resolve().parent
def gpt_sovits_commit(source):
    """The 8-digit short commit checked out at source, 'unknown' when git cannot tell."""
    try:result=subprocess.run(['git','-C',str(source),'rev-parse','--short=8','HEAD'],capture_output=True,text=True,timeout=10)
    except (OSError,subprocess.SubprocessError):return 'unknown'
    return result.stdout.strip() if result.returncode==0 and result.stdout.strip() else 'unknown'
GPT_SOVITS_COMMIT=gpt_sovits_commit(REPO)
# Deployed flat next to this file, copied from protocol/C2-speech-stream/.
VOWEL_MAP=load_vowel_map(HERE/'phone-vowel-map.json')
# Streams already carry the PCM; per-request WAV/timing/metrics files under output/<voice_id>/ are written only with AAC_TTS_KEEP_FILES=1 (debugging).
KEEP_FILES=os.environ.get('AAC_TTS_KEEP_FILES')=='1'
MFA=MfaClient([os.environ['AAC_MFA_PYTHON'],str(HERE/'mfa_worker.py')]) if os.environ.get('AAC_MFA_PYTHON') else None
app=FastAPI(title='Agentic Complex local character TTS',version='0.2-pilot')
app.add_middleware(TokenAuth,token=load_token(TOKEN_FILE),remote_hosts=os.environ.get('AAC_TTS_REMOTE')=='1')
lock=threading.Lock();loaded=None;loaded_key=None
def free_gpu_bytes():
    import torch
    return torch.cuda.mem_get_info()[0]
def clear_gpu_cache():
    import torch
    gc.collect();torch.cuda.empty_cache()
# The ws on-demand launcher supplies the shared reservation (AAC_TTS_GPU_JOB); without it the GPU is taken as the service's own.
residency=ModelResidency(GpuAdmission(free_gpu_bytes,os.environ.get('AAC_TTS_GPU_JOB')),clear_gpu_cache)
resident=residency.models
class Request(BaseModel):
    character:str
    language:str
    text:str=Field(min_length=1,max_length=1500)
    accelerated:bool=False
    reference_id:str|None=None
    model_profile:str|None=Field(default=None,pattern=r'^[a-z0-9_-]+$')
    # Replaces the registry entry's inference_parameters key by key.
    inference_overrides:dict[str,float]|None=None
    # None takes the registry entry's postprocess.
    postprocess:str|None=Field(default=None,pattern=r'^(fix|none)$')
    @field_validator('text')
    @classmethod
    def text_has_speech(cls,text):
        if not text.strip():raise ValueError('text is only whitespace')
        return text
    @field_validator('inference_overrides')
    @classmethod
    def overrides_in_range(cls,values):
        limits={'temperature':(.1,2.),'top_k':(1,100),'sample_steps':(1,64),'cfg_rate':(0.,3.)}
        for name,value in (values or {}).items():
            if name not in limits:raise ValueError(f'unknown inference override {name}')
            low,high=limits[name]
            if not low<=value<=high or isinstance(low,int) and value!=int(value):raise ValueError(f'{name} must be {"an integer " if isinstance(low,int) else ""}in [{low}, {high}]')
            if isinstance(low,int):values[name]=int(value)
        return values
class SpeechRequest(Request):
    session_epoch:str
    turn_id:str
    speech_id:str
    expires_at_ms:int
    utterance_id:str|None=None
    clause_id:str|None=None
    clause_index:int|None=None
    spoken_text_revision:int|None=None
    voice_profile_id:str|None=None
    interrupt_policy:str|None=None
    turn_generation:int|None=None
    trace_id:str|None=None
# Rebuilt by swap(), the one place that changes voices/.
entries=voice_packs.installed(ROOT)
def find_entry(character,language,model_profile):
    entry=entries.get(character+':'+language+('@'+model_profile if model_profile else ''))
    if not entry:raise HTTPException(409,'No installed voice pack has this character, language and profile.')
    return entry
def resolve(request):
    entry=find_entry(request.character,request.language,request.model_profile)
    if request.reference_id is not None and request.reference_id not in {r['id'] for r in entry.references}:raise HTTPException(409,'Unknown reference for this character and language.')
    return entry
def residency_key(entry):return (entry.voice_id,entry['version'],entry.lang,entry['variant'],entry['game_lexicon'])
# v5turbo voices with the same game_lexicon share one runtime, which Runtime.switch points at the requested voice.
def engine_key(entry):return ('v5turbo',entry['game_lexicon']) if entry['variant']=='v5turbo' else residency_key(entry)
# residency_key of the runtime loaded last.
LAST_LOADED=ROOT/'voices/.last-loaded.json'
def remember(key):
    tmp=LAST_LOADED.with_name(LAST_LOADED.name+'.tmp');tmp.write_text(json.dumps(key),encoding='utf-8');os.replace(tmp,LAST_LOADED)
def preload():
    """Loads the runtime the last process used last while the caller is still speaking or thinking. Only that one: preload
    holds the GPU lock per model, and a request waiting behind more loads would start later than loading its own model."""
    if not LAST_LOADED.exists():return
    key=tuple(json.loads(LAST_LOADED.read_text(encoding='utf-8')))
    with gpu():
        # Nothing when that voice pack has been replaced or removed since.
        entry=next((e for e in entries.values() if residency_key(e)==key),None)
        if entry is None:return
        load_entry(entry)
        # A runtime's first synthesis costs about a second more than later ones; pay it here.
        loaded.synthesize({'zh':'你好。','ja':'こんにちは。'}[loaded.lang],'preload-warmup',True,keep_files=False)
def load_entry(entry):
    global loaded,loaded_key
    key=residency_key(entry)
    if loaded_key==key:return
    # Remove the public strong reference before eviction and collection.
    loaded=None;loaded_key=None;gc.unfreeze()
    try:
        runtime=residency.load(engine_key(entry),lambda:Runtime(entry.dir,entry.lang,variant=entry['variant'],game_lexicon=entry['game_lexicon']))
        # bound: the residency_key whose weights the runtime holds; None after its voice pack was replaced.
        if getattr(runtime,'bound',key)!=key:
            runtime.bound=None  # a switch that raises may leave some of the new weights loaded
            runtime.switch(entry.dir,entry.lang)
        runtime.bound=key;loaded=runtime;loaded_key=key
        remember(key)
    except GpuBudgetUnavailable as error:
        raise HTTPException(503,str(error)) from error
    except LexiconInstalled as error:
        raise HTTPException(409,str(error)) from error
    finally:
        gc.collect();gc.freeze()
@contextlib.contextmanager
def gpu():
    with lock:
        try:yield
        finally:
            # Garbage a request leaves behind would otherwise make every later TTS.run gc.collect() slower again. No freeze
            # here: the response still in flight would stay frozen once it is garbage; load_entry froze the runtime.
            gc.collect()
def ndjson(worker,messages,cancelled):
    """Waits for messages off the event loop so a client disconnect cancels the response at once and sets cancelled."""
    def take():
        while not cancelled.is_set():
            try:return messages.get(timeout=.2)
            except queue.Empty:pass
    async def events():
        while (value:=await asyncio.to_thread(take)) is not None:yield json.dumps(value,ensure_ascii=False)+'\n'
    class Stream(StreamingResponse):
        async def __call__(self,scope,receive,send):
            thread=threading.Thread(target=worker,daemon=True)
            thread.start()
            try:await super().__call__(scope,receive,send)
            finally:
                cancelled.set()
                # Hold the request slot until synthesis has actually stopped.
                with anyio.CancelScope(shield=True):await anyio.to_thread.run_sync(thread.join)
    return Stream(events(),media_type='application/x-ndjson',headers={'Cache-Control':'no-store','X-Accel-Buffering':'no'})
def parameters(entry,request):
    return {**entry.get('inference_parameters',{}),**(request.inference_overrides or {})}
def postprocess_mode(entry,request):
    """'fix' or None; the request's postprocess wins over the registry entry's."""
    mode=entry.get('postprocess') if request.postprocess is None else request.postprocess
    return None if mode=='none' else mode
def send_fragment(cues,runtime,post,sr,chunk,elapsed):
    """TTS.run yields each text segment whole, so fix runs on the whole segment before its audio and cues are sent; tail trim only on the request's last split text."""
    meta=runtime.segments.take(len(chunk),runtime.tail_samples)
    if post=='fix':chunk=postprocess.segment(chunk,sr,cues.stream.segments+1==runtime.split_texts)
    cues.fragment(chunk.astype('<i2',copy=False).tobytes(),len(chunk),meta,max(0,len(chunk)-TOKEN_HOP_SAMPLES*meta['semantic_tokens']),elapsed)
@app.get('/health')
def health():return {'status':'running','gpt_sovits_commit':GPT_SOVITS_COMMIT,'registry':entries,'loaded':loaded_key,'resident_models':list(resident)}
@app.get('/references')
def references(character:str,language:str,model_profile:str|None=None):
    entry=find_entry(character,language,model_profile)
    return {'default_reference_id':entry['default_reference_id'],'references':[{'id':r['id'],'duration_s':r['duration_s'],'text':r['text']} for r in entry.references]}
@app.get('/reference_audio')
def reference_audio(character:str,language:str,id:str,model_profile:str|None=None):
    entry=find_entry(character,language,model_profile);match=next((r for r in entry.references if r['id']==id),None)
    if match is None:raise HTTPException(404,'Unknown reference for this character and language.')
    return Response((entry.dir/match['file']).read_bytes(),media_type='audio/wav')
MIB=1<<20
UPLOAD_MAX=4<<30
PACK_STATUS={'invalid_pack':400,'voice_id_mismatch':400,'base_mismatch':409}
PRETRAINED=REPO/'GPT_SoVITS/pretrained_models'
# One upload at a time: each needs up to twice its size on disk.
uploading=threading.Lock()
def evict(voice_id):
    """Closes every resident runtime of voice_id; the caller holds the GPU lock."""
    global loaded,loaded_key
    if loaded_key and loaded_key[0]==voice_id:loaded=None;loaded_key=None
    gc.unfreeze()
    for key in [k for k in resident if k[0]==voice_id]:
        model=resident.pop(key)
        try:model.close()
        finally:del model;residency.cleanup()
    # The shared v5turbo runtime keeps its engine and reads the new pack's AR weights at its next switch.
    for model in resident.values():
        if model.bound and model.bound[0]==voice_id:model.bound=None
def swap(voice_id,incoming):
    global entries
    with gpu():evict(voice_id);voice_packs.replace(ROOT,voice_id,incoming);entries=voice_packs.installed(ROOT)
@app.get('/voices')
def voices():return {'voices':[{'voice_id':path.name,'version':pack['version'],'languages':sorted(pack['languages']),'bytes':voice_packs.size(path)} for path,pack in voice_packs.packs(ROOT)]}
@app.put('/voices/{voice_id}')
async def install_voice(upload:HttpRequest,voice_id:str=Path(pattern=voice_packs.VOICE_ID)):
    """Installs the endfield-voice-pack/v1 tar in the body as voices/<voice_id>/, replacing the installed version."""
    if not uploading.acquire(blocking=False):return Response('Busy',status_code=503)
    tar=None
    try:
        length=upload.headers.get('content-length')
        if length is None:return JSONResponse({'error':'length_required'},411)
        if int(length)>UPLOAD_MAX:return JSONResponse({'error':'too_large'},413)
        incoming=ROOT/'voices/.incoming';incoming.mkdir(parents=True,exist_ok=True)
        if shutil.disk_usage(incoming).free<2*int(length)+256*MIB:return JSONResponse({'error':'disk_full'},507)
        tar=incoming/(uuid.uuid4().hex+'.tar')
        received=0
        with tar.open('xb') as f:
            async for chunk in upload.stream():
                received+=len(chunk)
                if received>int(length):return JSONResponse({'error':'too_large'},413)
                await anyio.to_thread.run_sync(f.write,chunk)
        try:unpacked=await anyio.to_thread.run_sync(voice_packs.install,ROOT,voice_id,tar,PRETRAINED)
        except voice_packs.PackError as error:return JSONResponse({'error':error.code,'detail':error.detail},PACK_STATUS[error.code])
        await anyio.to_thread.run_sync(swap,voice_id,unpacked)
        def installed():
            path=ROOT/'voices'/voice_id;pack=json.loads((path/'voice.json').read_text(encoding='utf-8'))
            return {'voice_id':voice_id,'version':pack['version'],'languages':{lang:{'profiles':sorted(spec['profiles'])} for lang,spec in pack['languages'].items()},'bytes':voice_packs.size(path)}
        return await anyio.to_thread.run_sync(installed)
    finally:
        if tar is not None:tar.unlink(missing_ok=True)
        uploading.release()
@app.post('/speech_stream')
def speech_stream(request:SpeechRequest):
    """C2 speech timeline (protocol/C2-speech-stream): speech.begin, then segment+audio+cues(revision 1) per sentence fragment; cues revision 2 as MFA replies arrive."""
    try:clause=clause_fields(request.model_dump())
    except ValueError as exc:raise HTTPException(422,str(exc))
    # Admission and lexicon refusals answer with their HTTP status here, before the stream commits 200; the worker loads again only if another request changed the runtime since.
    with gpu():entry=resolve(request);load_entry(entry)
    post=postprocess_mode(entry,request);messages=queue.Queue(maxsize=4);cancelled=threading.Event()
    def put(value):
        while not cancelled.is_set():
            try:messages.put(value,timeout=.2);return
            except queue.Full:pass
        raise RuntimeError('Client disconnected')
    stream=C2Stream(request.session_epoch,request.turn_id,request.speech_id,put=put)
    cues=CueStream(stream,request.language,VOWEL_MAP,MFA,cancelled)
    def worker():
        try:
            stream.begin(request.language,{'kind':'gsv','gpt_sovits_commit':GPT_SOVITS_COMMIT,'variant':entry['variant'],'voice_id':entry.voice_id,'version':entry['version'],'postprocess':post},request.expires_at_ms,clause=clause)
            with gpu():
                # An upload's swap replaces voices/<voice_id> under this lock; begin named the entry resolved before it.
                if resolve(request) is not entry:raise RuntimeError('The voice pack was replaced during this request')
                load_entry(entry);artifact_id=uuid.uuid4().hex;runtime=loaded
                fragment=lambda sr,chunk,elapsed:send_fragment(cues,runtime,post,sr,chunk,elapsed)
                runtime.synthesize(request.text,'api-speech-'+artifact_id,request.accelerated,on_chunk=fragment,cancel=cancelled,keep_files=KEEP_FILES,reference_id=request.reference_id,**parameters(entry,request))
                if runtime.segments.ready:raise ValueError('Recorded text segments without audio')
            cues.complete()
        except Exception as exc:
            traceback.print_exc()
            if not cancelled.is_set():cues.end_cancelled('error',message=str(exc))
        finally:
            if not cancelled.is_set():put(None)
    return ndjson(worker,messages,cancelled)
if __name__=='__main__':
    import uvicorn
    threading.Thread(target=preload,daemon=True).start()
    uvicorn.run(app,host=args.listen_address,port=args.port)
