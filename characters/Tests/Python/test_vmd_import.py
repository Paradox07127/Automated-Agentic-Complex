"""Authored fixtures only. Real licensed VMD/character acceptance is opt-in."""
import json
import math
from pathlib import Path
import struct
import sys
import tempfile
import unittest
import wave

import numpy as np
CHARACTERS=Path(__file__).resolve().parents[2]
sys.path.insert(0,str(CHARACTERS))
from agentic_complex_build.import_vmd import checked_vmd,checked_morph_vmd,checked_pmd,encode_clip,prepare_music
from agentic_complex_build.mmd.io import Vmd,BoneKey,MorphKey,write_vmd,write_pmd
from agentic_complex_build.mmd.reference import build_pmd
from agentic_complex_build.mmd.native_rig import NativeRig
from agentic_complex_build.mmd.skeleton import MmdSkeleton,add_semi_standard_bones
from agentic_complex_build.mmd.retarget import VmdToNative
from agentic_complex_build import secondary_fit,stance
from agentic_complex_build.pose_family import Poses
from agentic_complex_build.mmd.rig_math import DIGITS,Retarget,bone

# The fixture rigs' node name of each humanoid bone and extras.twist name.
LIMBS={'Shoulder':'Clavicle','UpperArm':'UpperArm','LowerArm':'Forearm','Hand':'Hand','UpperLeg':'Thigh','LowerLeg':'Calf','Foot':'Foot','Toes':'Toe0'}
TWISTS={'UpperArmTwist':'UpArmTwist','UpperArmTwist1':'UpArmTwist1','LowerArmTwist':'_ForeTwist','LowerArmTwist1':'_ForeTwist1',
        'UpperLegTwist':'ThighTwist','UpperLegTwist1':'ThighTwist1','LowerLegTwist':'CalfTwist','LowerLegTwist1':'CalfTwist1'}
BONES={'hips':'Bip001','spine':'Bip001_Spine','chest':'Bip001_Spine1','upperChest':'Bip001_Spine2','neck':'Bip001_Neck','head':'Bip001_Head',
       **{bone(s,part):f'Bip001_{s}_{name}' for s in 'LR' for part,name in LIMBS.items()},
       **{bone(s,digit+segment):f'Bip001_{s}_Finger{n}'+(str(k) if k else '') for s in 'LR' for n,(digit,segments) in enumerate(DIGITS) for k,segment in enumerate(segments)}}
TWIST={bone(s,twist):f'Bip001_{s}{suffix}' for s in 'LR' for twist,suffix in TWISTS.items()}


def humanoid_map(doc):
    """doc's humanoid.json: each BONES bone and TWIST node whose name is on exactly one of doc's nodes."""
    names=[n['path'].rsplit('/',1)[-1] for n in doc['nodes']]
    at={name:n['path'] for name,n in zip(names,doc['nodes']) if names.count(name)==1}
    bones={k:at[v] for k,v in BONES.items() if v in at}
    twist={k:at[v] for k,v in TWIST.items() if v in at}
    return dict(schema='endfield-humanoid-map/v1',bones=bones,**(dict(extras=dict(twist=twist)) if twist else {}))


def renamed(doc,humanoid):
    """doc and its humanoid map with every node moved under Armature/ and no Bip001, Nub or Twist in a name."""
    name=lambda path:'Armature/'+path.replace('Bip001','Rig').replace('Nub','End').replace('Twist','Roll')
    hum=json.loads(json.dumps(humanoid))
    for table in [hum['bones']]+([hum['extras']['twist']] if 'extras' in hum else []):
        table.update({k:name(v) for k,v in table.items()})
    return dict(doc,nodes=[dict(n,path=name(n['path'])) for n in doc['nodes']]),hum


def step_vmd(path):
    """A step with a crouch, a foot IK goal, an arm and forearm roll and a bent index finger."""
    turn=lambda axis,a:tuple(math.sin(a) if k==axis else 0 for k in range(3))+(math.cos(a),)
    write_vmd(Vmd(bones=[BoneKey('センター',0,(0,0,0),(0,0,0,1)),BoneKey('センター',12,(0,-2.5,.8),(0,0,0,1)),
                        BoneKey('左足ＩＫ',12,(.6,1.5,1.2),turn(1,.3)),BoneKey('上半身',20,(0,0,0),turn(1,.2)),
                        BoneKey('右腕',10,(0,0,0),turn(0,.4)),BoneKey('右腕捩',15,(0,0,0),turn(0,.3)),
                        BoneKey('右手捩',15,(0,0,0),turn(0,.3)),BoneKey('右人指１',12,(0,0,0),turn(2,.3))]),path)
    return path


def authored_rig():
    """Simple biped with the existing roles' semantic names, no game assets."""
    source=build_pmd();world={b.name:np.array(b.pos)*[1,1,-1]/10 for b in source.bones}
    nodes=[];ids={};positions={}
    def add(name,parent,pos):
        index=len(nodes);ids[name]=index;positions[name]=pos=np.asarray(pos,float)
        local=pos-positions[parent] if parent else pos
        nodes.append(dict(index=index,parent=ids[parent] if parent else -1,path=name,gltf_node_index=index,
                          position=(local*[-1,1,1]).tolist(),rotation=[0,0,0,1],scale=[1,1,1]))
    add('Bip001',None,world['下半身'])
    neck=world['首'];spine=world['上半身']
    parent='Bip001'
    for name,f in [('Spine',0),('Spine1',.33),('Spine2',.67),('Neck',1)]:
        name='Bip001_'+name;add(name,parent,spine+(neck-spine)*f);parent=name
    add('Bip001_Head',parent,world['頭'])
    for side,s in [('L','左'),('R','右')]:
        parent='Bip001_Spine2'
        for target,src in [('Clavicle','肩'),('UpperArm','腕'),('Forearm','ひじ'),('Hand','手首')]:
            name=f'Bip001_{side}_{target}';add(name,parent,world[s+src]);parent=name
        for f,src in enumerate(['親指','人指','中指','薬指','小指']):
            parent=f'Bip001_{side}_Hand';last=world[s+'手首']
            for j,digit in enumerate(['１','２','３']):
                p=world.get(s+src+digit,last+(last-positions[parent])*.5)
                if f==0:p=world[s+src+('１' if j<2 else '２')]+np.array([.005*j,0,.002*j])
                name=f'Bip001_{side}_Finger{f}'+('' if j==0 else str(j));add(name,parent,p);parent=name;last=p
            add(f'Bip001_{side}_Finger{f}Nub',parent,last+np.array([.01*(1 if side=='L' else -1),-.008,0]))
        parent='Bip001'
        for target,src in [('Thigh','足'),('Calf','ひざ'),('Foot','足首'),('Toe0','つま先')]:
            name=f'Bip001_{side}_{target}';add(name,parent,world[s+src]);parent=name
    return dict(schema='metal-actor-rig-v1',nodes=nodes)


class VmdImportTests(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory();self.root=Path(self.temp.name)
    def tearDown(self):self.temp.cleanup()
    def motion(self):
        path=self.root/'authored.vmd'
        write_vmd(Vmd(bones=[BoneKey('上半身',0,(0,0,0),(0,0,0,1)),
                            BoneKey('上半身',30,(0,0,0),(0,math.sin(.2),0,math.cos(.2)))]),path)
        return path
    def testParserBoundsAndNonfinite(self):
        path=self.motion();self.assertEqual(len(checked_vmd(path).bones),2);good=path.read_bytes()
        for bad in [good[:-1],good+b'x',good[:50]+struct.pack('<I',2**32-1),b'unknown']:
            path.write_bytes(bad)
            with self.assertRaises(ValueError):checked_vmd(path)
        for pos,rot,frame in [((float('nan'),0,0),(0,0,0,1),30),((0,0,0),(0,0,0,0),30),((0,0,0),(0,0,0,1),54001)]:
            write_vmd(Vmd(bones=[BoneKey('上半身',frame,pos,rot)]),path)
            with self.assertRaises(ValueError):checked_vmd(path)
    def testPMDRejectsCyclesAndBadIK(self):
        path=self.root/'reference.pmd';p=build_pmd();write_pmd(p,path);self.assertTrue(checked_pmd(path).bones)
        p.bones[0].parent=0;write_pmd(p,path)
        with self.assertRaisesRegex(ValueError,'cyclic'):checked_pmd(path)
        path.write_bytes(b'Pmd')
        with self.assertRaises(ValueError):checked_pmd(path)
    def testRetargetUsesNativeSkeletonAndRoundTripsCoordinates(self):
        doc=authored_rig();rig=NativeRig(doc,humanoid_map(doc))
        q,t=rig.unity_pose(rig.q0,rig.t0)
        np.testing.assert_allclose(t,[n['position']for n in doc['nodes']]);np.testing.assert_allclose(q,[n['rotation']for n in doc['nodes']])
        sk=MmdSkeleton(add_semi_standard_bones(build_pmd()));conv=VmdToNative(rig,Retarget,sk)
        result=conv.bake(sk.evaluate_vmd(checked_vmd(self.motion()),31))
        self.assertEqual(result['Q'].shape,(31,len(doc['nodes']),4));self.assertTrue(np.isfinite(result['Q']).all())
        self.assertGreater(np.max(abs(result['Q'][0]-result['Q'][-1])),.05)
        doc['nodes'][0]['scale']=[.7,.7,.7];scaled=NativeRig(doc,humanoid_map(doc))
        np.testing.assert_allclose(scaled.s[0],[.7,.7,.7])
        doc['nodes'][1]['parent']=5
        with self.assertRaises(ValueError):NativeRig(doc,humanoid_map(doc))
    def baked(self,rig,foot_ik):
        sk=MmdSkeleton(add_semi_standard_bones(build_pmd()));conv=VmdToNative(rig,Retarget,sk)
        result=conv.bake(sk.evaluate_vmd(checked_vmd(step_vmd(self.root/'step.vmd')),25),foot_ik=foot_ik)
        return b''.join(result[k].tobytes() for k in 'QTP')
    def testHumanoidMapAloneDrivesARenamedRigByteForByte(self):
        doc=authored_rig();humanoid=humanoid_map(doc);other,other_map=renamed(doc,humanoid)
        for foot_ik in [False,True]:
            self.assertEqual(self.baked(NativeRig(other,other_map),foot_ik),self.baked(NativeRig(doc,humanoid),foot_ik))
    def testHumanoidMapIsChecked(self):
        doc=authored_rig()
        for change,reason in [(lambda h:h['bones'].pop('leftFoot'),'humanoid_map_lacks: leftFoot'),
                              (lambda h:h['bones'].update(head='Nowhere'),'humanoid_node_missing: head'),
                              (lambda h:h.update(schema='other'),'invalid_humanoid_map')]:
            humanoid=humanoid_map(doc);change(humanoid)
            with self.assertRaisesRegex(ValueError,reason):NativeRig(doc,humanoid)
    def testARigWithoutAHumanoidMapIsRefused(self):
        doc=authored_rig()
        for build in [NativeRig,stance.Rig,Poses,secondary_fit.roles,secondary_fit.twist_rules]:
            with self.subTest(build.__qualname__),self.assertRaisesRegex(ValueError,'humanoid_map_missing'):build(doc)
    def testMusicTrimAndPadding(self):
        source=self.root/'stereo.wav'
        with wave.open(str(source),'wb')as w:
            w.setparams((2,2,48000,0,'NONE','not compressed'));w.writeframes(struct.pack('<hh',800,-400)*4800)
        output=self.root/'animation/music/test.wav';report=prepare_music(source,output,.05,.1)
        self.assertEqual(report['padded_frames'],2400);self.assertEqual(report['source'],'stereo.wav')
        with wave.open(str(output),'rb')as w:
            self.assertEqual(w.getnframes(),4800);self.assertEqual(struct.unpack('<hh',w.readframes(1)),(800,-400))
            w.setpos(4799);self.assertEqual(w.readframes(1),bytes(4))
        with self.assertRaises(ValueError):prepare_music(source,output,float('nan'),.1)
    def testNegativeMusicStartLeadsWithSilence(self):
        source=self.root/'stereo.wav'
        with wave.open(str(source),'wb')as w:
            w.setparams((2,2,48000,0,'NONE','not compressed'));w.writeframes(struct.pack('<hh',800,-400)*4800)
        output=self.root/'music/early.wav';report=prepare_music(source,output,-.05,.1)
        self.assertEqual(report['source_start_seconds'],-.05);self.assertEqual(report['frames'],4800)
        with wave.open(str(output),'rb')as w:
            self.assertEqual(w.getnframes(),4800);self.assertEqual(w.readframes(2400),bytes(2400*4))
            self.assertEqual(struct.unpack('<hh',w.readframes(1)),(800,-400))
            w.setpos(4799);self.assertEqual(struct.unpack('<hh',w.readframes(1)),(800,-400))
        report=prepare_music(source,self.root/'music/late.wav',-1,.1)
        with wave.open(str(self.root/'music/late.wav'),'rb')as w:self.assertEqual(w.readframes(4800),bytes(4800*4))
    def testMorphSectionTakesAMillionKeys(self):
        path=self.root/'many.vmd'
        write_vmd(Vmd(morphs=[MorphKey('あ',f//12,.5) for f in range(600000)]),path)
        self.assertEqual(len(checked_morph_vmd(path).morphs),600000)
    def testFaceBudgetIsTheRenderersClipBudget(self):
        from agentic_complex_build.mmd import morph
        values=lambda n:np.where(np.arange(n)%2,.75,0)+np.random.default_rng(0).random(n)*.25
        curves,tol=morph.budgeted({'c':values(19000)})
        self.assertEqual((len(curves['c']),tol),(19000,.002))
        self.assertIsNone(morph.budgeted({'c':values(20001)}))
        self.assertIsNone(morph.budgeted({f'c{k}':np.zeros(2) for k in range(257)}))

    def testFaceClipKeysAreThePlayersCurveKeys(self):
        # The player core (facial_animation.cpp) reads the game's curve keys; a package with any other spelling does not load.
        from agentic_complex_build.mmd import morph
        for mode in ('pchip','linear'):
            doc=morph.clip_document('n',2.0,{'mouth_a':[(0,0.0),(30,1.0),(60,0.0)]},True,tangent_mode=mode)
            curve=doc['curves'][0]['curve']
            self.assertEqual(list(curve),['m_Curve'])
            self.assertEqual(set(curve['m_Curve'][0]),{'time','value','inSlope','outSlope','weightedMode'})

    def testFaceSlotsTakeOnlyTheirRulesControlClass(self):
        from agentic_complex_build.mmd import morph
        rules=json.loads((CHARACTERS/'agentic_complex_build/mmd/face-slots.json').read_text(encoding='utf-8'))['slots']
        posed=sorted({p for r in rules.values() for p in r.get('poses',[])})
        controls=lambda p:[f'eye_{p}_L_ctrl',f'brow_{p}_R_ctrl',f'mouth_{p}_ctrl']
        face=dict(controls=[dict(name=c,bones=['b']) for p in posed+['A'] for c in controls(p)],
                  poses=[dict(name=p,weights=[dict(control=c,weight=.5) for c in controls(p)]) for p in posed+['A']],
                  lipsync_groups=[dict(label='normal',vowels=dict(a='A'))])
        mapping=morph.resolve(face,dict(default='normal'),None,None)
        self.assertEqual(mapping['あ'],[(c,.5) for c in controls('A')])
        slots=morph.load_slots()
        for name,slot in slots.items():
            rule=rules[slot]
            if 'poses' not in rule:continue
            with self.subTest(name=name):
                self.assertEqual(mapping[name],[(c,.5*rule['weight']) for c in controls(rule['poses'][0]) if c.startswith(rule['controls']+'_')])
        self.assertEqual([c for c,_ in mapping['笑い']],['eye_data_facialmorph_emotion_happysquinta_L_ctrl'])
        self.assertEqual([c for c,_ in mapping['困る']],['brow_data_facialmorph_emotion_worrieda_R_ctrl'])
        self.assertEqual([c for c,_ in mapping['ω']],['mouth_data_facialmorph_pose_happy_w_01_ctrl'])
        self.assertFalse({n for n,s in slots.items() if s.startswith('blink')}&mapping.keys())
    def testBlinkSlotsCloseTheirSide(self):
        from agentic_complex_build.mmd import morph
        names=['eye_close_L_ctrl','eye_close_R_ctrl','eye_scale_d_L_ctrl','eye_scale_d_R_ctrl','brow_offset_d_L_ctrl']
        face=dict(controls=[dict(name=c,bones=[] if c.startswith('brow') else ['b']) for c in names],poses=[],
                  lipsync_groups=[dict(label='normal',vowels={})])
        mapping=morph.resolve(face,dict(default='normal'),None,dict(zip(names,[1,1,.3,.3,.16])))
        self.assertEqual(sorted(mapping['まばたき']),[('eye_close_L_ctrl',1),('eye_close_R_ctrl',1),('eye_scale_d_L_ctrl',.3),('eye_scale_d_R_ctrl',.3)])
        for name in ['ウィンク','ウィンク２']:self.assertEqual(sorted(mapping[morph.morph_key(name)]),[('eye_close_L_ctrl',1),('eye_scale_d_L_ctrl',.3)])
        for name in ['ウィンク右','ｳｨﾝｸ２右']:self.assertEqual(sorted(mapping[morph.morph_key(name)]),[('eye_close_R_ctrl',1),('eye_scale_d_R_ctrl',.3)])
    def testWidthVariantsOfAMorphNameShareItsSlot(self):
        from agentic_complex_build.mmd import morph
        face=dict(controls=[dict(name='eye_close_R_ctrl',bones=['b'])],poses=[],lipsync_groups=[dict(label='normal',vowels={})])
        mapping=morph.resolve(face,dict(default='normal'),None,{'eye_close_R_ctrl':1})
        for spelling in ['ウィンク２右','ウィンク2右','ｳｨﾝｸ２右','ｳｨﾝｸ2右']:
            with self.subTest(spelling=spelling):
                dense,mapped,unmapped=morph.bake([MorphKey(spelling,0,1.0)],0,1,mapping)
                self.assertEqual((len(mapped),unmapped),(1,[]))
                self.assertEqual(dense['eye_close_R_ctrl'].tolist(),[1.0])
    def testADirectControlRuleDrivesThatControl(self):
        from agentic_complex_build.mmd import morph
        names=['brow_offset_u_L_ctrl','brow_offset_u_R_ctrl']
        face=dict(controls=[dict(name=c,bones=['b']) for c in names],poses=[],lipsync_groups=[dict(label='normal',vowels={})])
        mapping=morph.resolve(face,dict(default='normal'),None,None)
        dense,mapped,_=morph.bake([MorphKey('右眉上',0,0.0),MorphKey('右眉上',2,1.0)],0,3,mapping)
        self.assertEqual(len(mapped),1)
        self.assertEqual({c:v.tolist() for c,v in dense.items()},{'brow_offset_u_R_ctrl':[0.0,0.5,1.0]})
    def testOmegaAndFrownTakeTheNextPoseWhenTheFirstDrivesNoBones(self):
        from agentic_complex_build.mmd import morph
        squint=['brow_happysquint_a_L_ctrl','eye_happysquint_a_L_ctrl','mouth_happysquint_a_ctrl']
        face=dict(controls=[dict(name=c,bones=['b']) for c in squint+['mouth_sad_s_ctrl']]+[dict(name='mouth_bizui_a_M_ctrl',bones=[])],
                  poses=[dict(name='data_facialmorph_pose_happy_w_01',weights=[]),
                         dict(name='data_facialmorph_emotion_happysquinta',weights=[dict(control=c,weight=1.0) for c in squint]),
                         dict(name='data_facialmorph_pose_lipbase_sad',weights=[dict(control='mouth_bizui_a_M_ctrl',weight=1.0)]),
                         dict(name='data_facialmorph_emotion_sads',weights=[dict(control='mouth_sad_s_ctrl',weight=1.0)])],
                  lipsync_groups=[dict(label='normal',vowels={})])
        mapping=morph.resolve(face,dict(default='normal'),None,None)
        self.assertEqual(mapping.get('ω'),[('mouth_happysquint_a_ctrl',1.0)])
        self.assertEqual(mapping.get('∧'),[('mouth_sad_s_ctrl',1.0)])
    def testCheckedMorphVmdAndAutoFpsAndToeEX(self):
        morph_only=self.root/'morph.vmd'
        write_vmd(Vmd(morphs=[MorphKey('あ',0,0.0),MorphKey('あ',30,1.0),MorphKey('まばたき',60,0.8)]),morph_only)
        with self.assertRaises(ValueError):checked_vmd(morph_only)
        parsed=checked_morph_vmd(morph_only)
        self.assertEqual(len(parsed.morphs),3)

        body60=self.root/'dance60.vmd'
        keys=[]
        for f in range(0,121):
            a=0.35*math.sin(f*math.pi/60.0)
            keys.append(BoneKey('上半身',f,(0,0,0),(0,math.sin(a/2),0,math.cos(a/2))))
        keys+=[BoneKey('左足先EX',0,(0,0,0),(0,0,0,1)),BoneKey('左足先EX',60,(0,0,0),(math.sin(.25),0,0,math.cos(.25)))]
        write_vmd(Vmd(bones=keys),body60)

        from agentic_complex_build.mmd.io import detect_source_fps
        self.assertEqual(detect_source_fps(checked_vmd(body60),parsed),60.0)

        doc=authored_rig();hum=humanoid_map(doc)
        rig=NativeRig(doc,hum)
        sk=MmdSkeleton(add_semi_standard_bones(build_pmd()))
        self.assertIn('左足先EX',sk.idx);self.assertIn('右足先EX',sk.idx)
        ev60=sk.evaluate_vmd(checked_vmd(body60),frame_times=np.arange(0,61,dtype=float)*2.0)
        conv=VmdToNative(rig,Retarget,sk)
        cov={row['bone']:row['status'] for row in conv and __import__('agentic_complex_build.mmd.retarget',fromlist=['coverage']).coverage(conv,checked_vmd(body60))['bones']}
        self.assertEqual(cov['左足先EX'],'mapped')
        bake=conv.bake(ev60)
        toes_q=bake['Q'][:,rig.humanoid['leftToes']]
        self.assertGreater(np.max(np.abs(toes_q[30]-toes_q[0])),0.05)

    def testPchipTangents(self):
        doc=authored_rig();rig=NativeRig(doc,humanoid_map(doc))
        # Plateau + step input checks zero overshoot and C1 tangent continuity (in == out).
        frames=6
        q=np.broadcast_to([0.,0,0,1],(frames,rig.N,4)).copy()
        t=np.broadcast_to(np.array([n['position']for n in doc['nodes']]),(frames,rig.N,3)).copy()
        vals=np.array([0.0,0.0,0.5,1.0,1.0,1.0])
        t[:,0,1]+=vals
        meta,keys=encode_clip(doc,'pchip_test',q,t,30,dict(vmd_sha256='c'*64),tangent_mode='pchip')
        curve=next(c for c in meta['curves'] if c['node']==0 and c['attribute']=='position' and c['component']==1)
        rows=[struct.unpack_from('<6fI',keys,curve['offset']+28*i) for i in range(curve['count'])]
        for time_v,val_v,in_t,out_t,_,_,_ in rows:
            self.assertAlmostEqual(in_t,out_t,places=6)
        # Flat plateau knots 0, 4, 5 must have 0 slope (no cubic ring/overshoot).
        self.assertAlmostEqual(rows[0][2],0.0,places=6)
        self.assertAlmostEqual(rows[4][2],0.0,places=6)
        self.assertAlmostEqual(rows[5][2],0.0,places=6)
        # Midpoint of smooth ramp (segment 1->2 vs 2->3) must have non-linear Hermite cubic coefficients.
        dt=rows[2][0]-rows[1][0]
        m0=rows[1][3]*dt;m1=rows[2][2]*dt
        a_coef=2*rows[1][1]-2*rows[2][1]+m0+m1
        self.assertGreater(abs(a_coef),1e-4)

    def testS3PchipTangentOrthogonality(self):
        doc=authored_rig();rig=NativeRig(doc,humanoid_map(doc))
        frames=12
        q=np.broadcast_to([0.,0,0,1],(frames,rig.N,4)).copy()
        angles=np.linspace(0.0,1.4,frames)
        # Non-planar rotation trajectory on spine node 1 so multiple quaternion components hit extrema.
        for f,a in enumerate(angles):
            ax=np.array([0.6,0.8,0.2*math.sin(a)])
            ax/=np.linalg.norm(ax)
            q[f,1]=np.array([math.sin(a/2)*ax[0],math.sin(a/2)*ax[1],math.sin(a/2)*ax[2],math.cos(a/2)])
        t=np.broadcast_to(np.array([n['position']for n in doc['nodes']]),(frames,rig.N,3)).copy()
        meta,keys=encode_clip(doc,'s3_pchip',q,t,30,dict(vmd_sha256='d'*64),tangent_mode='pchip')
        rot_curves={c['component']:c for c in meta['curves'] if c['node']==1 and c['attribute']=='rotation'}
        self.assertEqual(set(rot_curves.keys()),{0,1,2,3})
        deriv=np.zeros((frames,4),dtype=float)
        for comp,c in rot_curves.items():
            self.assertEqual(c['count'],frames)
            for k in range(frames):
                _,_,in_t,out_t,_,_,_=struct.unpack_from('<6fI',keys,c['offset']+28*k)
                self.assertAlmostEqual(in_t,out_t,places=6)
                deriv[k,comp]=in_t
        dots=np.sum(q[:,1]*deriv,axis=1)
        self.assertLess(float(np.max(np.abs(dots))),1e-6)

    def package(self,face=None):
        """The authored rig as a package (agentd's motion fixture), with face as its original-face-controls.json."""
        sys.path.insert(0,str(CHARACTERS.parent/'agent/agentd/tests'))
        from test_motion_tool import motion_fixture
        from support import pack
        from character_library import Package
        tree=self.root/'package';motion_fixture(tree,rig=authored_rig())
        if face:
            for name,doc in [('original-face-controls.json',face),('emotion-lipsync.json',dict(default='normal'))]:
                (tree/'animation'/name).write_text(json.dumps(doc),encoding='utf-8')
        return Package(pack(tree))
    def imported(self,package,vmd,**options):
        from agentic_complex_build.import_vmd import import_motion
        from agentic_complex_build.package_copy import overlay_stage
        stage=self.root/('stage%d'%len(list(self.root.glob('stage*'))))
        return stage,import_motion(overlay_stage(package,stage),vmd,stage,**options)
    def testAFaceClipIsNamedInTheCoverage(self):
        face=dict(schema='endfield-original-face-controls-v2',controls=[dict(name='mouth_A_ctrl',bones=['b'])],
                  poses=[dict(name='A',weights=[dict(control='mouth_A_ctrl',weight=.5)])],lipsync_groups=[dict(label='normal',vowels=dict(a='A'))])
        path=self.root/'face.vmd'
        write_vmd(Vmd(bones=[BoneKey('上半身',0,(0,0,0),(0,0,0,1)),BoneKey('上半身',30,(0,0,0),(0,0,0,1))],
                      morphs=[MorphKey('あ',0,0.0),MorphKey('あ',15,1.0),MorphKey('あ',30,0.0)]),path)
        _,report=self.imported(self.package(face),path)
        self.assertTrue(report['face']['applied'])
        self.assertEqual(report['coverage']['morph_status'],'mapped to face controls')
    def testCameraCutsKeepTheirTimeAtAnySampleOrSourceRate(self):
        """The camera VMD counts 30 fps frames whatever the body's source fps or the sample rate: its cut from frame 30 to 31
        stays at 31/30 s and the distance ramp of frames 0..30 is halfway at 0.5 s."""
        body,camera=self.root/'body.vmd',self.root/'camera.vmd'
        write_vmd(Vmd(bones=[BoneKey('上半身',0,(0,0,0),(0,0,0,1)),BoneKey('上半身',180,(0,0,0),(0,0,0,1))]),body)
        lin=bytes([20,107,20,107]*6)
        write_vmd(Vmd(cameras=[(0,0.0,(0,0,0),(0,0,0),lin,30,0),(30,10.0,(0,0,0),(0,0,0),lin,30,0),
                               (31,-5.0,(0,0,0),(0,0,0),lin,30,0),(90,-5.0,(0,0,0),(0,0,0),lin,30,0)]),camera)
        package=self.package()
        for options in (dict(sample_rate=60),dict(source_fps=60),dict()):
            with self.subTest(**options):
                stage,report=self.imported(package,body,duration=2,camera=camera,**options)
                doc=json.loads((stage/report['camera']['file']).read_text(encoding='utf-8'))
                rate=doc['frame_rate'];self.assertEqual(len(doc['cuts']),1)
                self.assertAlmostEqual(doc['cuts'][0]/rate,31/30,delta=.5/rate)
                self.assertAlmostEqual(doc['distance'][round(.5*rate)],5.0,places=6)


if __name__=='__main__':unittest.main()
