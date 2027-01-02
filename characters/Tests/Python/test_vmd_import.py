"""Authored fixtures only."""
import io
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
from agentic_complex_build.import_vmd import checked_vmd,prepare_music
from agentic_complex_build.mmd.io import LINEAR,Vmd,BoneKey,MorphKey,sample_vmd
from mmd_fixtures import write_vmd
from agentic_complex_build.mmd import reference,rotation
from agentic_complex_build.mmd.native_rig import NativeRig
from agentic_complex_build.mmd.skeleton import MmdSkeleton
from agentic_complex_build.mmd.retarget import VmdToNative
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


def authored_rig():
    """Simple biped with the existing roles' semantic names, no game assets."""
    world={name:pos/10 for name,_,pos in reference.bones()}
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
    def testRetargetUsesNativeSkeletonAndRoundTripsCoordinates(self):
        doc=authored_rig();rig=NativeRig(doc,humanoid_map(doc))
        q,t=rig.unity_pose(rig.q0,rig.t0)
        np.testing.assert_allclose(t,[n['position']for n in doc['nodes']]);np.testing.assert_allclose(q,[n['rotation']for n in doc['nodes']])
        sk=MmdSkeleton();conv=VmdToNative(rig,Retarget,sk)
        result=conv.bake(sk.evaluate_vmd(checked_vmd(self.motion()),np.arange(31)))
        self.assertEqual(result['Q'].shape,(31,len(doc['nodes']),4));self.assertTrue(np.isfinite(result['Q']).all())
        self.assertGreater(np.max(abs(result['Q'][0]-result['Q'][-1])),.05)
        doc['nodes'][1]['parent']=5
        with self.assertRaises(ValueError):NativeRig(doc,humanoid_map(doc))
    def testAKeysPhysicsSwitchIsNoPartOfItsCurves(self):
        """MMD writes the switch over bytes 2 and 3, the first copy of Z's and the rotation's x1."""
        def moved(interp):
            path=self.root/'curve.vmd'
            write_vmd(Vmd(bones=[BoneKey('上半身',f,(0,0,z),self.turned((0,1,0),a),interp) for f,z,a in ((0,0,0),(30,10,60))]),path)
            return sample_vmd(checked_vmd(path),np.arange(31),{'上半身'})['上半身']
        plain=moved(LINEAR)
        for switch in (b'\0\0',b'\x63\x0f'):
            for want,got in zip(plain,moved(LINEAR[:2]+switch+LINEAR[4:])):np.testing.assert_allclose(got,want,atol=1e-9)
    def testABoneOrItsIkSwitchIsKnownInAnyWidth(self):
        sk=MmdSkeleton()
        def knee(ik,body,off=False):
            bones=[BoneKey(body,f,(0,0,0),self.turned((1,0,0),a)) for f,a in ((0,0),(30,20))]+[BoneKey(ik,f,(0,y,0),(0,0,0,1)) for f,y in ((0,0),(30,4))]
            path=self.root/'width.vmd';write_vmd(Vmd(bones=bones,iks=[(0,1,[(ik,not off)])]),path)
            return sk.evaluate_vmd(checked_vmd(path),np.arange(31))['lq'][-1,[sk.idx['左ひざ'],sk.idx['上半身2']]]
        for off in (False,True):
            np.testing.assert_allclose(knee('左足IK','上半身２',off),knee('左足ＩＫ','上半身2',off),atol=1e-9)
        self.assertGreater(abs(knee('左足IK','上半身２')[0,0]),.1);self.assertEqual(abs(knee('左足IK','上半身２',True)[0,0]),0)
    def testADanceWithItsFootIkOffIsKnownFromItsFile(self):
        from agentic_complex_build.import_vmd import dance_info
        feet=('左足IK','右足ＩＫ')
        def off(iks=(),keys=((0,0),(30,4))):
            path=self.root/'feet.vmd';write_vmd(Vmd(bones=self.bones()+[BoneKey(n,f,(0,y,0),(0,0,0,1)) for n in feet for f,y in keys],iks=[(f,1,[(n,on) for n in names]) for f,on,names in iks]),path)
            return dance_info(path)['ik_off']
        self.assertEqual([off([(0,False,feet)]),off([(0,False,feet),(10,True,feet)]),off(),off([(0,False,feet[:1])])],[True,False,False,False])
        self.assertEqual([off(keys=keys) for keys in ((),((0,3),),((0,3),(30,3)))],[True]*3)
        # Some writers leave other bytes after the end of a name.
        off();path=self.root/'feet.vmd';raw=path.read_bytes()
        for name in feet:name=name.encode('cp932')+b'\0';raw=raw.replace(name+b'\0',name+b'x',1)
        path.write_bytes(raw)
        self.assertFalse(dance_info(path)['ik_off'])
    def testWithTheFootIkOffTheLegsGoAsTheirBonesSay(self):
        path=self.root/'legs.vmd';package=self.package()
        write_vmd(Vmd(bones=self.bones(**{'左ひざ':((1,0,0),20)})+[BoneKey('左足ＩＫ',f,(0,y,0),(0,0,0,1)) for f,y in ((0,0),(30,4))]),path)
        def legs(foot_ik):
            folder,_=self.baked(package,path,foot_ik=foot_ik);return (folder/'body.keys').read_bytes()
        held,free=legs(True),legs(False)
        write_vmd(Vmd(bones=self.bones(**{'左ひざ':((1,0,0),20)}),iks=[(0,1,[(s+n,False) for s in '左右' for n in ('足ＩＫ','つま先ＩＫ')])]),path)
        self.assertNotEqual(held,free);self.assertEqual(free,legs(False))
    def testALegReachesAFootHeldAboveTheHead(self):
        sk=MmdSkeleton();hip,ankle,goal=(sk.idx[n]for n in('左足','左足首','左足ＩＫ'))
        for degrees in(60,150,-150):
            lq,lt=np.zeros((1,sk.B,4)),np.zeros((1,sk.B,3));lq[...,3]=1;wq,wp=sk.fk(lq,lt)
            turn=rotation.as_matrix(rotation.from_rotvec(np.radians([degrees,0,0])))
            lt[0,goal]=wp[0,hip]+.95*turn@(wp[0,ankle]-wp[0,hip])-wp[0,goal];wq,wp=sk.fk(lq,lt);sk.solve_ik(lq,lt,wq,wp,{})
            with self.subTest(degrees):np.testing.assert_allclose(wp[0,ankle],wp[0,goal],atol=.01)
    def testAMorphRunsStraightBetweenItsKeys(self):
        path=self.root/'lips.vmd';write_vmd(Vmd(bones=self.bones(),morphs=[MorphKey('お',f,w) for f,w in ((0,0.),(15,1.),(30,0.))]),path)
        folder,_=self.baked(self.package(face=True),path)
        [keys]=[c['curve']['m_Curve'] for c in json.loads((folder/'face.json').read_text(encoding='utf-8'))['curves'] if c['control']=='mouth_o_normal_ctrl']
        self.assertEqual([(round(k['time']*30),k['value']) for k in keys],[(0,0),(15,1),(30,0)])
        # The renderer's cubic of each piece at its middle (facial_animation.cpp).
        for a,b in zip(keys,keys[1:]):self.assertAlmostEqual((a['value']+b['value'])/2+(b['time']-a['time'])*(a['outSlope']-b['inSlope'])/8,.5,places=6)
    def testTheScanOffersACameraInsideADancersFile(self):
        from agentic_complex_build.import_stage import look
        from agentic_complex_build.import_vmd import vmd_info
        sys.path.insert(0,str(CHARACTERS.parent/'agent/agentd'))
        from motion.mmd_songs import scan
        lin=bytes([20,107,20,107]*6);path=self.root/'both/dance.vmd';path.parent.mkdir()
        write_vmd(Vmd(bones=self.bones(),cameras=[(f,-40.,(0,10,0),(0,0,0),lin,30,0) for f in (0,30)]),path)
        [song]=scan([path.parent],self.root/'unpacked',vmd_info,look)['songs'];[camera]=song['cameras']
        self.assertEqual((song['suggested']['media'][0]['camera'],camera['path'],camera['duration_s'],len(song['bodies'])),(0,str(path),1,1))
        folder,dance=self.baked(self.package(),path,camera=Path(camera['path']));self.assertTrue(dance['camera'] and (folder/'camera.json').is_file())
    def testADanceThatStartsCrouchedStandsOnTheFloor(self):
        lin=bytes([20,107,20,107]*6);camera=self.root/'camera.vmd';origins=[]
        write_vmd(Vmd(cameras=[(f,-40.,(0,10,0),(0,0,0),lin,30,0) for f in (0,30)]),camera)
        doc=authored_rig();rig=NativeRig(doc,humanoid_map(doc));sk=MmdSkeleton();package=self.package()
        for low in (0,-4):
            path=self.root/'crouch.vmd';write_vmd(Vmd(bones=[BoneKey('センター',f,(2,y,0),(0,0,0,1)) for f,y in ((0,low),(30,0))]),path)
            baked=VmdToNative(rig,Retarget,sk).bake(sk.evaluate_vmd(checked_vmd(path),np.arange(31)),foot_ik=True)
            np.testing.assert_allclose(baked['T'][-1,rig.hips],rig.t0[rig.hips],atol=1e-6)
            folder,dance=self.baked(package,path,camera=camera);to_rig=json.loads((folder/'camera.json').read_text(encoding='utf-8'))['to_rig']
            # A stage is placed by the dance's own, with or without a camera.
            self.assertEqual((dance['to_rig'],self.baked(package,path)[1]['to_rig']),(to_rig,to_rig));origins.append(to_rig['source_origin'])
        np.testing.assert_allclose(origins[0],origins[1],atol=1e-6)
    def testAFootIsHeldOnlyWhileItStands(self):
        """Longer shins than the source's: the foot stands, steps 10 units to the side in the air and stands again."""
        doc=authored_rig()
        for n in doc['nodes']:
            if n['path'].endswith('_Foot'):n['position']=[1.2*x for x in n['position']]
        rig=NativeRig(doc,humanoid_map(doc));sk=MmdSkeleton();path=self.root/'step.vmd'
        steps=((0,0,0),(20,0,0),(30,2,4),(40,4,0),(60,4,0))
        write_vmd(Vmd(bones=[BoneKey('左足ＩＫ',f,(x,y,0),(0,0,0,1)) for f,x,y in steps]+[BoneKey('センター',f,(x,y,0),(0,0,0,1)) for f,x,y in ((0,0,-1),(20,1,-3),(40,2,-1),(60,4,-3))]),path)
        conv=VmdToNative(rig,Retarget,sk);ev=sk.evaluate_vmd(checked_vmd(path),np.arange(61))
        def ankle(foot_ik):
            baked=conv.bake(ev,foot_ik=foot_ik);foot=rig.ids['Bip001_L_Foot'];return rig.fk(baked['Q'],baked['T'],(foot,))[:,foot,:3,3]
        free,held=ankle(False),ankle(True)
        self.assertGreater(np.ptp(free[:18,0]),.003)
        for stand in (slice(0,18),slice(43,61)):np.testing.assert_allclose(held[stand],held[stand][:1].repeat(18,0),atol=1e-4)
        np.testing.assert_allclose(held[28:36],free[28:36],atol=1e-6)
        self.assertLess(np.linalg.norm(np.diff(held-free,axis=0),axis=1).max(),.01)
    def testATurnOfNoLengthIsRefused(self):
        from agentic_complex_build import import_vmd
        q,t=np.zeros((2,1,4)),np.zeros((2,1,3))
        with self.assertRaisesRegex(ValueError,'nonfinite_bake'):import_vmd.encode_clip(dict(nodes=[dict(index=0,position=[0,0,0],rotation=[0,0,0,1])]),'a',q,t,30,{})
    def testAnMp3CutOffInItsFirstFrameHasNoTrim(self):
        from agentic_complex_build.import_vmd import mp3_trim
        frame=b'\xff\xfb\x90\0'+bytes(32)+b'Info'+struct.pack('>2I',1,10)
        self.assertEqual([mp3_trim(io.BytesIO(frame[:n])) for n in (len(frame),len(frame)-2)],[(1152,11520),None])
    def testKeysAreDroppedWhereTheCurveComesBackWithoutThem(self):
        from agentic_complex_build import import_vmd,secondary_fit
        doc=authored_rig();rest=np.array([n['position']+n['rotation']+n['scale'] for n in doc['nodes']],float);f=np.arange(600)/30
        q,t=np.repeat(rest[None,:,3:7],600,0),np.repeat(rest[None,:,:3],600,0);angle=.4*np.sin(2*f);angle[300]+=.1
        q[:,3]=np.stack([np.sin(angle/2),0*f,0*f,np.cos(angle/2)],1);t[:,1,1]+=.1*np.sin(f)
        meta,keys=import_vmd.encode_clip(doc,'kept',q,t,30,{},tangent_mode='pchip');(self.root/'kept.keys').write_bytes(keys)
        got=secondary_fit.sample_clip(self.root,dict(meta,keys=dict(file='kept.keys')),rest,f,list(range(len(rest))))
        self.assertLess(len(keys),7*600*10/4)
        self.assertLess(2*np.linalg.norm(got[:,3,3:7]-q[:,3],axis=1).max(),import_vmd.KEY_TURN*1.1);self.assertLess(abs(got[:,1,1]-t[:,1,1]).max(),import_vmd.KEY_MOVE*1.1)
    def testAFrameStaysWhereTheMotionBetweenFramesNeedsIt(self):
        from agentic_complex_build import import_vmd
        from agentic_complex_build.mmd import morph
        values=np.array([[0.],[.01],[.04]]);slopes=np.array([[0.],[.45],[0.]])
        self.assertEqual(import_vmd.kept_keys(np.array([[0.],[.02],[.04]]),np.array([[0.],[0.],[0.]]),30,import_vmd.KEY_MOVE).tolist(),[0,1,2])
        self.assertEqual(import_vmd.kept_keys(values,slopes,30,import_vmd.KEY_MOVE).tolist(),[0,1,2])
        # Off by .046 mm halfway between frames and .064 mm a quarter past one, where a 120 Hz screen shows it.
        values=np.array([[0.],[.25],[1.25],[3.25],[3.5]])/1000
        self.assertIn(1,import_vmd.kept_keys(values,np.array(morph.pchip_slopes(np.arange(5)/30,values[:,0]))[:,None],30,import_vmd.KEY_MOVE))
    def testALegKeepsItsKneeWhereTheMotionHasItWhenItsFootStands(self):
        doc=authored_rig();rig=NativeRig(doc,humanoid_map(doc));sk=MmdSkeleton();path=self.root/'turned.vmd'
        for low in (-3,-.05):
            write_vmd(Vmd(bones=[BoneKey('左足ＩＫ',f,(0,0,0),(0,np.sin(.6),0,np.cos(.6))) for f in (0,30)]+[BoneKey('センター',f,(0,low,0),(0,0,0,1)) for f in (0,30)]),path)
            conv=VmdToNative(rig,Retarget,sk);ev=sk.evaluate_vmd(checked_vmd(path),np.arange(31));leg=[rig.ids['Bip001_L_'+n] for n in ('Thigh','Calf','Foot')]
            free,held=(conv.bake(ev,foot_ik=ik)['Q'][:,leg] for ik in (False,True))
            self.assertLess(np.degrees(2*np.arccos(np.clip(abs(np.sum(free*held,-1)),0,1))).max(),.1)
    def testATripAcrossTheStageKeepsHerHeightOnARigThatLeans(self):
        doc=authored_rig()
        for n in doc['nodes']:
            if n['path'].endswith('_Neck'):n['position']=[n['position'][0],n['position'][1],n['position'][2]+.03]
        rig=NativeRig(doc,humanoid_map(doc));sk=MmdSkeleton();path=self.root/'trip.vmd'
        write_vmd(Vmd(bones=[BoneKey(b,f,(0,0,z),(0,0,0,1)) for b in ('センター','左足ＩＫ','右足ＩＫ') for f,z in ((0,0),(30,30),(60,30))]),path)
        conv=VmdToNative(rig,Retarget,sk);ev=sk.evaluate_vmd(checked_vmd(path),np.arange(61));self.assertGreater(abs(conv.ret.C[1,2]),.02)
        np.testing.assert_allclose(conv.bake(ev)['T'][:,rig.hips,1],rig.t0[rig.hips,1],atol=1e-6)
        self.assertEqual(conv.standing(ev['wp'],'L')[1][-1][1],60)
    def testADancesHelperBonesFollowHerBodyInWhatIsWritten(self):
        from unittest import mock
        from agentic_complex_build import secondary_fit
        package=self.package();path=self.root/'follow.vmd';write_vmd(Vmd(bones=self.bones()),path);seen=[];told=[]
        sys.path.insert(0,str(CHARACTERS.parent/'agent/agentd'))
        from dance_tool import BAKE_STAGES
        def follow(model,doc,q,t,own,progress):progress(0);seen.extend(own);q=q.copy();q[:,4]=self.turned((1,0,0),40);return q,t
        with mock.patch.multiple(secondary_fit,load=lambda *_:{},follow=follow),mock.patch.object(VmdToNative,'twist_nodes',[4]):folder,_=self.baked(package,path,progress=lambda stage,_:told.append(stage))
        clip=json.loads((folder/'body.json').read_text(encoding='utf-8'));rest=np.zeros((5,10));rest[:,6]=1;clip_nodes=[n['path'] for n in authored_rig()['nodes']]
        self.assertGreater(np.dot(secondary_fit.sample_clip(folder,clip,rest,np.zeros(1),[4])[0,0,3:7],self.turned((1,0,0),40)),.99999)
        self.assertEqual(seen,[clip_nodes[4]])
        # A step the tool has no share for ends the bake.
        self.assertLessEqual({'follow','write'},set(told)&dict(BAKE_STAGES).keys());self.assertLessEqual(set(told),dict(BAKE_STAGES).keys())
    def testARigWithoutThumbTipsDances(self):
        doc=authored_rig();nodes=[n for n in doc['nodes'] if not n['path'].endswith('_Finger0Nub')];at={n['index']:i for i,n in enumerate(nodes)}
        doc['nodes']=[dict(n,index=i,gltf_node_index=i,parent=at.get(n['parent'],-1)) for i,n in enumerate(nodes)]
        path=self.root/'thumb.vmd'
        write_vmd(Vmd(bones=[BoneKey('左親指２',f,(0,0,0),(0,math.sin(a),0,math.cos(a))) for f,a in ((0,0),(30,.2))]),path)
        sk=MmdSkeleton();q=VmdToNative(NativeRig(doc,humanoid_map(doc)),Retarget,sk).bake(sk.evaluate_vmd(checked_vmd(path),np.arange(31)))['Q']
        turned=[doc['nodes'][i]['path'] for i in np.flatnonzero(np.abs(q[-1]-q[0]).max(1)>.05)]
        self.assertTrue(turned and all('_L_Finger0' in name for name in turned),turned)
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

    def testVocalIsMixedAtItsPlaceAndLoudnessAndOnlyAMixThatWouldClipIsLowered(self):
        def tone(name,left,right):
            with wave.open(str(self.root/name),'wb')as w:
                w.setparams((2,2,48000,0,'NONE','not compressed'));w.writeframes(struct.pack('<hh',left,right)*4800)
            return self.root/name
        music,quiet,loud=tone('music.wav',20000,-20000),tone('quiet.wav',1000,-3000),tone('loud.wav',16000,-1000)
        def mixed(vocal,start=0):
            prepare_music(music,self.root/'mix.wav',start,.1,vocal)
            with wave.open(str(self.root/'mix.wav'),'rb')as w:data=w.readframes(w.getnframes())
            self.assertEqual(len(data),4800*4)
            return [struct.unpack_from('<hh',data,frame*4) for frame in (0,2399,2400,4799)]
        self.assertEqual(mixed((quiet,-.05,2.0)),[(20000,-20000)]*2+[(22000,-26000)]*2)
        self.assertEqual(mixed((quiet,.05,.5),start=-.05),[(500,-1500)]*2+[(20000,-20000)]*2)
        scale=32767/36000
        self.assertEqual(mixed((loud,-.05,1.0)),[(round(20000*scale),round(-20000*scale))]*2+[(32767,round(-21000*scale))]*2)

    def package(self,face=False):
        """The authored rig as a package (agentd's motion fixture), with face an authored face of a few controls."""
        sys.path.insert(0,str(CHARACTERS.parent/'agent/agentd/tests'))
        from test_motion_tool import motion_fixture
        from support import pack
        from character_library import Package
        tree=self.root/'package';motion_fixture(tree,rig=authored_rig())
        if face:
            controls=['brow_happy_m_L_ctrl','eye_happy_m_L_ctrl','mouth_happy_m_ctrl','mouth_o_normal_ctrl',*(f'eye_offset_{way}_{side}_ctrl' for way in 'lrud' for side in 'LR')]
            pose=lambda name,*used:dict(name=name,weights=[dict(control=c,weight=1) for c in used])
            for name,doc in {'original-face-controls':dict(controls=[dict(name=c,bones=[dict(position=dict(x=.1))]) for c in controls],lipsync_groups=[dict(label='normal',vowels=dict(o='o'))],
                                                           poses=[pose('data_facialmorph_emotion_happym',*controls[:3]),pose('o',controls[3])]),
                             'emotion-lipsync':dict(default='normal')}.items():
                (tree/'animation'/(name+'.json')).write_text(json.dumps(doc),encoding='utf-8')
        return Package(pack(tree))
    def baked(self,package,vmd,**options):
        from agentic_complex_build.import_vmd import bake_dance
        folder=self.root/('baked%d'%len(list(self.root.glob('baked*'))));folder.mkdir()
        return folder,bake_dance(package,folder,'mmd_dance',vmd,**dict(dict(fits=self.root/'fits'),**options))
    def turned(self,axis,degrees):
        half=math.radians(degrees)/2
        return (*(math.sin(half)*x for x in axis),math.cos(half))
    def bones(self,**turns):
        """A VMD's bone keys at 0 and 30: a still body and each bone of turns held at its (axis, degrees) in the file's own space."""
        return [BoneKey(name,f,(0,0,0),self.turned(*turn)) for name,turn in dict({'上半身':((0,1,0),0)},**turns).items() for f in (0,30)]
    def eyes(self,package,body,face=None):
        paths=[self.root/'eyes-body.vmd',self.root/'eyes-face.vmd']
        write_vmd(Vmd(bones=self.bones(**body)),paths[0])
        if face is not None:write_vmd(Vmd(bones=self.bones(**face),morphs=[MorphKey('お',0,1.)]),paths[1])
        folder,dance=self.baked(package,paths[0],**(dict(morph=paths[1]) if face is not None else {}))
        self.assertTrue(dance['face'])
        return {c['control']:round(c['curve']['m_Curve'][-1]['value'],3) for c in json.loads((folder/'face.json').read_text(encoding='utf-8'))['curves']
                if c['control'].startswith('eye_offset_')}
    def testADancesEyeBonesTurnHerEyes(self):
        package=self.package(face=True)
        # VMD space is left-handed: her face looks along -Z and her left is +X.
        left,right=((0,1,0),-5),((0,1,0),5);down=((1,0,0),-5)
        both=lambda way,value:{f'eye_offset_{way}_{side}_ctrl':value for side in 'LR'}
        looks=self.eyes(package,dict(両目=left));self.assertEqual(looks.keys(),both('l',0).keys());self.assertGreater(min(looks.values()),.2)
        self.assertEqual(self.eyes(package,dict(両目=right)),both('r',looks['eye_offset_l_L_ctrl']))
        self.assertEqual(self.eyes(package,dict(両目=down)).keys(),both('d',0).keys())
        self.assertEqual(self.eyes(package,dict(左目=left)).keys(),{'eye_offset_l_L_ctrl'})
        # A face file's gaze is laid over the body file's.
        self.assertEqual(self.eyes(package,dict(両目=left),dict(両目=right)),both('r',looks['eye_offset_l_L_ctrl']))
    def testAFaceFileThatAlsoTurnsTheEyesIsNoDance(self):
        from agentic_complex_build.import_vmd import dance_info,vmd_info
        sys.path.insert(0,str(CHARACTERS.parent/'agent/agentd'))
        from motion.zip_import import sort
        gaze=[BoneKey(n,f,(0,0,0),(0,0,0,1)) for n in ('両目','左目') for f in (0,30)];body=self.root/'body.vmd';write_vmd(Vmd(bones=self.bones()+gaze),body)
        for name,morphs in (('face',[MorphKey('お',0,1.)]),('gaze',[])):
            path=self.root/(name+'.vmd');write_vmd(Vmd(bones=gaze,morphs=morphs),path)
            self.assertEqual((sort(path,vmd_info)['kind'],sort(body,vmd_info)['kind']),('face','body'))
            self.assertEqual(dance_info(body,path)['has_face'],bool(morphs))
    def testAPropsMotionIsNoDancer(self):
        from agentic_complex_build.import_vmd import vmd_info
        sys.path.insert(0,str(CHARACTERS.parent/'agent/agentd'))
        from motion.zip_import import sort
        keys=lambda *names:[BoneKey(n,f,(0,0,0),(0,0,0,1)) for n in names for f in (0,30)];path=self.root/'x.vmd'
        for bones,morphs,found in ((('センター','移動1'),['閉じる','base'],'not_dancer'),(('センター','前髪1'),['お','笑い'],'face'),(('センター','左足IK'),[],'body')):
            write_vmd(Vmd(bones=keys(*bones),morphs=[MorphKey(n,0,1.) for n in morphs]),path);item=sort(path,vmd_info)
            self.assertEqual(item.get('kind',item.get('reason')),found)
    def testAFileOfLightAloneIsToldFromAnEmptyOne(self):
        from agentic_complex_build.import_vmd import vmd_info
        sys.path.insert(0,str(CHARACTERS.parent/'agent/agentd'))
        from motion.zip_import import sort
        empty=write_vmd(Vmd());path=self.root/'x.vmd'
        for lights,reason in (([],'no_keys'),([0,30],'light')):
            light=b''.join(struct.pack('<I6f',frame,.6,.6,.6,-.5,-1,.5) for frame in lights)
            path.write_bytes(empty[:62]+struct.pack('<I',len(lights))+light+empty[66:])
            self.assertEqual(sort(path,vmd_info)['reason'],reason)
    def testTheImportRefusesWhatTheBakeWouldAndCountsTheSameSeconds(self):
        from agentic_complex_build.import_vmd import dance_info
        path=self.root/'x.vmd'
        def seconds(**more):
            write_vmd(Vmd(bones=self.bones()+more.pop('bones',[]),**more),path);return dance_info(path)['seconds']
        self.assertEqual(seconds(iks=[(90,1,[('左足ＩＫ',True)])]),1);self.assertEqual(self.baked(self.package(),path)[1]['length'],1)
        with self.assertRaisesRegex(ValueError,'^bad_vmd'):seconds(bones=[BoneKey('頭',5,(0,0,0),(0,0,0,0))])
        lin=bytes([20,107,20,107]*6);camera=self.root/'camera.vmd';write_vmd(Vmd(cameras=[(f,-40.,(0,10,0),(0,0,0),lin,30,0) for f in (0,60000)]),camera)
        write_vmd(Vmd(bones=self.bones()),path)
        with self.assertRaisesRegex(ValueError,'^bad_vmd'):dance_info(path,camera=camera)
    def testFaceFilesAreLaidOverEachOther(self):
        from agentic_complex_build.import_vmd import checked_morph_vmd,dance_info,merged_vmd
        faces=[]
        for name,keys in (('lips',[('お',0,0.),('お',30,1.)]),('eyes',[('笑い',0,1.),('お',30,.5)])):
            path=self.root/(name+'.vmd');write_vmd(Vmd(morphs=[MorphKey(*k) for k in keys]),path);faces.append(path)
        merged=merged_vmd(faces,self.root/'both.vmd');both=checked_morph_vmd(merged)
        body=self.root/'body.vmd';write_vmd(Vmd(bones=self.bones()),body);self.assertTrue(dance_info(body,merged)['whole'])
        self.assertEqual({(k.name,k.frame):k.weight for k in both.morphs},{('お',0):0,('お',30):.5,('笑い',0):1})
    def testMorphsHerFaceLacksTakeNoMemory(self):
        import tracemalloc
        from agentic_complex_build.mmd import morph
        keys=[MorphKey('お',0,1.)]+[MorphKey('m%d'%i,0,1.) for i in range(2000)];tracemalloc.start();self.addCleanup(tracemalloc.stop)
        tracks=morph.sampled(keys,np.arange(5000));self.assertEqual(len(tracks),2001)
        self.assertEqual(morph.bake(tracks,{'お':[('a',.5),('b',1)]})['a'][0],.5);self.assertLess(tracemalloc.get_traced_memory()[1],8e6)
    def testADanceMakesAFaceThatHasABlushBlush(self):
        from agentic_complex_build.package_copy import overlay_stage
        body=self.root/'shy.vmd';write_vmd(Vmd(bones=self.bones(),morphs=[MorphKey('照れ',0,0.),MorphKey('照れ',30,1.)]),body)
        package=self.package(face=True);faces=[]
        # A face material without the texture turns white.
        for name,bound in (('plain',{}),('blushing',dict(file='source/textures/blush.tex'))):
            stage=overlay_stage(package,self.root/name);path=stage.overlay/'source/manifest.json';path.parent.mkdir(parents=True,exist_ok=True)
            path.write_text(json.dumps(dict(draws=[dict(resources=[dict(names=['_EmotionMap'],**bound)])])),encoding='utf-8')
            folder,_=self.baked(stage,body);path=folder/'face.json'
            faces.append([c['control'] for c in json.loads(path.read_text(encoding='utf-8'))['curves']] if path.is_file() else None)
        self.assertEqual(faces,[None,['blush']])
    def testHelperBonesOfTheBodyMoveWhatTheyCarry(self):
        sk=MmdSkeleton();rest=sk.evaluate_vmd(Vmd(bones=self.bones()),np.arange(1));at=sk.idx
        def posed(**turns):
            ev=sk.evaluate_vmd(Vmd(bones=self.bones(**turns)),np.arange(1))
            angle=lambda n:round(math.degrees(2*math.acos(min(1,abs(float(ev['wq'][0,at[n]]@rest['wq'][0,at[n]]))))),2)
            return ev,angle
        turn=((0,0,1),20)
        ev,angle=posed(左肩P=turn)
        self.assertEqual([angle(n) for n in ('左肩','左腕','右肩')],[20,0,0])
        self.assertGreater(np.linalg.norm(ev['wp'][0,at['左腕']]-rest['wp'][0,at['左腕']]),.2)
        _,angle=posed(腰=turn);self.assertEqual([angle(n) for n in ('上半身','下半身','頭')],[20,20,20])
        _,angle=posed(左足D=turn);self.assertEqual([angle(n) for n in ('左足','左ひざ','右足','下半身')],[20,20,0,0])
    def testAFaceWithoutTheFirstPoseOfAMorphTakesTheNext(self):
        from agentic_complex_build.mmd import morph
        face=dict(controls=[dict(name=c,bones=b) for c,b in (('mouth_pout_a_ctrl',[dict(position=dict(x=0.))]),('mouth_tsundere_a_ctrl',[dict(position=dict(x=.1))]))],lipsync_groups=[dict(label='normal',vowels={})],
                  poses=[dict(name='data_facialmorph_emotion_tsunderea',weights=[dict(control='mouth_tsundere_a_ctrl',weight=1)])])
        self.assertEqual(morph.resolve(face,dict(default='normal'),None,None,{'むっ':'mouth_pout'}),{'むっ':[('mouth_tsundere_a_ctrl',1)]})
        face['controls'][0].update(bones=[],blend_shapes=[dict(name='pout',max_weight=1)])
        self.assertEqual(morph.resolve(face,dict(default='normal'),None,None,{'むっ':'mouth_pout'}),{'むっ':[('mouth_pout_a_ctrl',1)]})
    def vrma(self,name,expressions,takes=1):
        """takes times 31 frames of a humanoid turning its spine; each expression rises from 0 to 1."""
        from test_bvh_import import cmu_joints
        joints=cmu_joints();at={j[0]:i for i,j in enumerate(joints)}
        nodes=[dict(name=n,translation=o,children=[at[j[0]] for j in joints if j[1]==n]) for n,_,o in joints]+[dict(name=n) for n in expressions]
        angle=np.linspace(0,.4,31);zero=np.zeros(31)
        tracks=[(at['Spine'],'rotation','VEC4',np.stack([zero,np.sin(angle),zero,np.cos(angle)],1))]
        tracks+=[(len(joints)+i,'translation','VEC3',np.stack([np.linspace(0,1,31),zero,zero],1)) for i in range(len(expressions))]
        blob=b'';views=[];accessors=[]
        for kind,values in [('SCALAR',np.arange(31)/30)]+[t[2:] for t in tracks]:
            data=values.astype('<f4').tobytes();views.append(dict(buffer=0,byteOffset=len(blob),byteLength=len(data)));blob+=data
            accessors.append(dict(bufferView=len(accessors),componentType=5126,count=31,type=kind,min=[float(values.min())],max=[float(values.max())]))
        sides=dict(Shoulder='Shoulder',UpperArm='Arm',LowerArm='ForeArm',Hand='Hand',UpperLeg='UpLeg',LowerLeg='Leg',Foot='Foot',Toes='ToeBase')
        bones=dict(dict(hips='Hips',spine='Spine',neck='Neck',head='Head'),**{s.lower()+k:s+v for s in ('Left','Right') for k,v in sides.items()})
        doc=dict(asset=dict(version='2.0'),nodes=nodes,buffers=[dict(byteLength=len(blob))],bufferViews=views,accessors=accessors,
                 animations=[dict(samplers=[dict(input=0,output=i+1) for i in range(len(tracks))],
                                  channels=[dict(sampler=i,target=dict(node=t[0],path=t[1])) for i,t in enumerate(tracks)])]*takes,
                 extensionsUsed=['VRMC_vrm_animation'],extensions=dict(VRMC_vrm_animation=dict(humanoid=dict(humanBones={k:dict(node=at[v]) for k,v in bones.items()}),
                     expressions=dict(preset={n:dict(node=len(joints)+i) for i,n in enumerate(expressions)}))))
        text=json.dumps(doc).encode();text+=b' '*(-len(text)%4);path=self.root/name
        path.write_bytes(struct.pack('<4s4I',b'glTF',2,28+len(text)+len(blob),len(text),0x4E4F534A)+text+struct.pack('<2I',len(blob),0x4E4942)+blob)
        return path
    def testAChannelVrmaIgnoresDoesNotMakeTheClipLonger(self):
        from agentic_complex_build.motion_import import gltf,vrma
        plain=self.vrma('plain.vrma',['happy'])
        for path,warning in (('scale','scale_ignored'),('translation','translation_ignored')):
            doc,blob=gltf._glb(plain.read_bytes());doc=json.loads(doc);animation=doc['animations'][0];node=animation['channels'][0]['target']['node'];at=len(doc['accessors'])
            doc['bufferViews'].append(dict(buffer=0,byteOffset=len(blob),byteLength=32));blob+=struct.pack('<8f',0,2,*[1]*6);doc['buffers'][0]['byteLength']=len(blob)
            doc['accessors']+=[dict(bufferView=at,componentType=5126,count=2,type='SCALAR',min=[0],max=[2]),dict(bufferView=at,byteOffset=8,componentType=5126,count=2,type='VEC3')]
            animation['samplers'].append(dict(input=at,output=at+1));animation['channels'].append(dict(sampler=len(animation['samplers'])-1,target=dict(node=node,path=path)))
            text=json.dumps(doc).encode();text+=b' '*(-len(text)%4);file=self.root/(path+'.vrma')
            file.write_bytes(struct.pack('<4s4I',b'glTF',2,28+len(text)+len(blob),len(text),0x4E4F534A)+text+struct.pack('<2I',len(blob),0x4E4942)+blob)
            with self.subTest(path):
                take=vrma.load(file);self.assertEqual((list(take.warnings),len(take.xyz),vrma.probe(file)['takes'][0]['frames']),([warning],31,31))
    def testAnArkitNameWithItsSideAsALetterIsTheOneWithTheWord(self):
        from agentic_complex_build.mmd import morph
        slots=morph.expression_slots()
        self.assertEqual([slots[morph.expression_key(n)] for n in ('eyeBlink_L','browDown_R','Face.Fcl_EYE_Close_L')],['blink_l','brow_down_r','blink_l'])

    def testVrmaExpressionsMoveHerFaceAsAVmdsMorphsDo(self):
        from agentic_complex_build.motion_import.pipeline import import_file
        from agentic_complex_build.package_copy import overlay_stage
        package=self.package(face=True)
        def imported(path):
            stage=self.root/(path.stem+'-stage');parts=import_file(overlay_stage(package,stage),path,'auto',stage)
            face=parts['tracks']['face'];keys=(stage/('actor/clips/'+parts['action']['clip']+'.keys')).read_bytes()
            return parts,keys,{c['control']:c['curve']['m_Curve'] for c in json.loads((stage/face['file']).read_text(encoding='utf-8'))['curves']} if face else None
        parts,keys,curves=imported(self.vrma('moods.vrma',['happy','oh','heart']))
        self.assertEqual({c:(k[0]['value'],k[-1]['value']) for c,k in curves.items()},
                         dict.fromkeys(['brow_happy_m_L_ctrl','eye_happy_m_L_ctrl','mouth_happy_m_ctrl','mouth_o_normal_ctrl'],(0,1)))
        self.assertEqual((parts['tracks']['face']['mapped'],parts['tracks']['face']['unmapped']),(['happy','oh'],['heart']))
        self.assertIn('expressions_not_applied',parts['warnings'])
        plain,still,none=imported(self.vrma('plain.vrma',['Neutral','Fcl_ALL_Neutral']))
        self.assertEqual((still,none),(keys,None));self.assertNotIn('expressions_not_applied',plain['warnings'])
        dance=self.root/'dance.vmd'
        write_vmd(Vmd(bones=[BoneKey('上半身',f,(0,0,0),(0,math.sin(f/90),0,math.cos(f/90))) for f in (0,30)],morphs=[MorphKey('お',0,0.0),MorphKey('お',30,1.0)]),dance)
        folder,_=self.baked(package,dance)
        face={c['control']:c['curve']['m_Curve'] for c in json.loads((folder/'face.json').read_text(encoding='utf-8'))['curves']}
        self.assertEqual(face['mouth_o_normal_ctrl'],curves['mouth_o_normal_ctrl'])
    def testCameraKeepsItsKeysAndItsCut(self):
        body,camera=self.root/'body.vmd',self.root/'camera.vmd'
        write_vmd(Vmd(bones=[BoneKey('上半身',0,(0,0,0),(0,0,0,1)),BoneKey('上半身',60,(0,0,0),(0,0,0,1))]),body)
        lin=bytes([20,107,20,107]*6)
        write_vmd(Vmd(cameras=[(0,0.0,(0,0,0),(0,0,0),lin,30,0),(30,10.0,(0,0,0),(0,0,0),lin,30,0),
                               (31,-5.0,(0,0,0),(0,0,0),lin,30,0),(90,-5.0,(0,0,0),(0,0,0),lin,30,0)]),camera)
        folder,dance=self.baked(self.package(),body,camera=camera)
        doc=json.loads((folder/'camera.json').read_text(encoding='utf-8'));self.assertTrue(dance['camera'])
        self.assertEqual((doc['frame_rate'],doc['cuts'],doc['frames']),(30,[31],61))
        self.assertAlmostEqual(doc['distance'][15],5.0,places=6)


if __name__=='__main__':unittest.main()
