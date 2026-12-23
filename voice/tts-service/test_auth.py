import asyncio,json,os,tempfile,unittest
from auth import TokenAuth,load_token
TOKEN='s3cret-token'
HEALTH={'status':'warming','registry':{'voice_a:zh':{}},'loaded':'voice_a','resident_models':['voice_a'],'gpt_sovits_commit':'12345678'}
class Inner:
    def __init__(self):self.called=False
    async def __call__(self,scope,receive,send):
        self.called=True
        if scope['type']=='http':
            body=json.dumps(HEALTH).encode() if scope['path']=='/health' else b'ok'
            await send({'type':'http.response.start','status':200,'headers':[(b'content-type',b'application/json'),(b'content-length',str(len(body)).encode())]})
            await send({'type':'http.response.body','body':body[:5],'more_body':True})
            await send({'type':'http.response.body','body':body[5:]})
        elif scope['type']=='websocket':await send({'type':'websocket.accept'})
def drive(scope):
    inner=Inner();sent=[]
    async def receive():return {'type':'http.request','body':b''}
    async def send(message):sent.append(message)
    asyncio.run(TokenAuth(inner,token=TOKEN)(scope,receive,send))
    status=next((m['status'] for m in sent if m['type']=='http.response.start'),None)
    return inner,sent,status
def http(method,path,authorization=None,host='127.0.0.1:9888'):
    headers=[] if host is None else [(b'host',host.encode())]
    if authorization is not None:headers.append((b'authorization',authorization.encode()))
    return {'type':'http','method':method,'path':path,'headers':headers}
class TokenAuthTest(unittest.TestCase):
    def test_speech_requires_a_valid_bearer_token(self):
        for authorization in (None, 'Bearer wrong', f'Basic {TOKEN}'):
            with self.subTest(authorization=authorization):
                inner, _, status = drive(http('POST', '/speech_stream', authorization))
                self.assertEqual(status, 401)
                self.assertFalse(inner.called)

    def test_health_without_valid_token_only_returns_status(self):
        for authorization in (None,'Bearer wrong',f'Basic {TOKEN}'):
            with self.subTest(authorization=authorization):
                inner,sent,status=drive(http('GET','/health',authorization))
                self.assertEqual(status,200);self.assertTrue(inner.called)
                body=b''.join(m['body'] for m in sent if m['type']=='http.response.body')
                self.assertEqual(json.loads(body),{'status':HEALTH['status']})
                self.assertEqual(dict(sent[0]['headers'])[b'content-length'],str(len(body)).encode())
    def test_websocket_needs_token_before_accept(self):
        for authorization in (None,'Bearer wrong',f'Basic {TOKEN}',f'Bearer {TOKEN}'):
            with self.subTest(authorization=authorization):
                scope=http('GET','/speech_stream',authorization);scope['type']='websocket'
                inner,sent,_=drive(scope)
                valid=authorization==f'Bearer {TOKEN}'
                self.assertEqual(sent,[{'type':'websocket.accept'}] if valid else [{'type':'websocket.close','code':1008}])
                self.assertEqual(inner.called,valid)
    def test_invalid_host_rejected_before_token_and_health(self):
        for host in ('evil.example:9888',None,'127.0.0.1.evil.example','[::1].evil.example:9888','localhost:bad'):
            for method,path,authorization in (('GET','/health',None),('POST','/speech_stream',f'Bearer {TOKEN}'),('POST','/speech_stream',None)):
                with self.subTest(host=host,method=method,authorization=authorization):
                    inner,sent,status=drive(http(method,path,authorization,host))
                    self.assertEqual(status,400);self.assertFalse(inner.called)
class LoadTokenTest(unittest.TestCase):
    def setUp(self):
        self.dir=tempfile.TemporaryDirectory();self.path=os.path.join(self.dir.name,'tts-token')
    def tearDown(self):self.dir.cleanup()
    def write(self,text,mode):
        with open(self.path,'w') as f:f.write(text)
        os.chmod(self.path,mode)
    def test_0600_returns_stripped(self):
        self.write(f'  {TOKEN}\n',0o600);self.assertEqual(load_token(self.path),TOKEN)
    def test_0644_refused(self):
        self.write(TOKEN,0o644)
        with self.assertRaises(SystemExit):load_token(self.path)
if __name__=='__main__':unittest.main()
