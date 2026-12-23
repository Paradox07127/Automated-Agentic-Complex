"""segment_meta's stream against the shared C2 examples; run: python3 -m unittest test_segment_meta (no torch needed)."""
import base64,json,pathlib,sys,unittest
HERE=pathlib.Path(__file__).resolve().parent
sys.path[:0]=[str(HERE),str(HERE.parents[1]/'protocol/C2-speech-stream')]
from segment_meta import C2Stream,clause_fields
import validate

class C2ExamplesTest(unittest.TestCase):
    def test_producer_matches_shared_examples(self):
        paths=sorted((HERE.parents[1]/'protocol/C2-speech-stream/examples').glob('ok-*.ndjson'))
        self.assertTrue(paths)
        for path in paths:
            if path.name in ('ok-late-revision.ndjson','ok-v22-no-cues.ndjson','ok-v2-other-engine.ndjson'):
                # Two audio lines share one segment, or audio without a segment; fragment() always emits segment+audio.
                # A non-gsv engine's stream has no semantic_tokens.
                continue
            with self.subTest(example=path.name):
                expected=path.read_text(encoding='utf-8').splitlines()
                inputs=[json.loads(line) for line in expected];begin=inputs[0];sent=[]
                stream=C2Stream(begin['session_epoch'],begin['turn_id'],begin['speech_id'],put=lambda e:sent.append(json.dumps(e)))
                stream.begin(begin['lang'],begin['engine'],begin['expires_at_ms'],clause=clause_fields(begin))
                # Additive fields absent from examples: audio.generated_after_seconds, complete.result.
                for i,line in enumerate(inputs[1:],1):
                    if line['event']=='segment':
                        audio=inputs[i+1]
                        meta={k:line[k] for k in ('norm_text','phones','semantic_tokens')};meta['word2ph']=line.get('word2ph')
                        # Example PCM is a placeholder; keep its declared sample count.
                        stream.fragment(base64.b64decode(audio['pcm_base64']),audio['samples'],meta,line['tail_silence_samples'],0.)
                    elif line['event']=='cues':
                        stream.cues(line['segment_index'],line['revision'],line['source'],line['items'])
                    elif line['event']=='complete':
                        stream.complete(cues_complete=line['cues_complete'],result={})
                    elif line['event']=='cancelled':
                        stream.cancelled(line['reason'])
                self.assertEqual([json.loads(row)['event'] for row in sent], [row['event'] for row in inputs])
                self.assertIsNone(validate.check(sent), path.name)
    def test_a_second_segment_starts_where_the_first_one_ends(self):
        sent=[];stream=C2Stream('E1','T1','S1',put=lambda e:sent.append(json.dumps(e)))
        stream.begin('zh',{'kind':'gsv','gpt_sovits_commit':'1b47ca07','variant':'v5dev'},0)
        meta={'norm_text':'你好','phones':['n','i3','h','ao3'],'word2ph':[2,2],'semantic_tokens':20};samples=1920*20+6400
        for _ in range(2):stream.fragment(b'\0\0'*samples,samples,meta,6400,0.)
        stream.complete()
        self.assertIsNone(validate.check(sent))

if __name__=='__main__':unittest.main()
