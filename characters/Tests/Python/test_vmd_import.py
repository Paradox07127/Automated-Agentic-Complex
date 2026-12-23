"""Authored fixtures only. Real licensed VMD/character acceptance is opt-in."""
import json
import math
from pathlib import Path
import struct
import sys
import tempfile
import unittest
from unittest import mock
import wave

import numpy as np
CHARACTERS=Path(__file__).resolve().parents[2]
sys.path.insert(0,str(CHARACTERS))
from agentic_complex_build.import_vmd import checked_vmd,prepare_music
from agentic_complex_build.mmd.io import Vmd,BoneKey,MorphKey
from mmd_fixtures import write_vmd
from agentic_complex_build.mmd.reference import build_pmd
from agentic_complex_build.mmd.native_rig import NativeRig
from agentic_complex_build.mmd.skeleton import MmdSkeleton,add_semi_standard_bones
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
    def testRetargetUsesNativeSkeletonAndRoundTripsCoordinates(self):
        doc=authored_rig();rig=NativeRig(doc,humanoid_map(doc))
        q,t=rig.unity_pose(rig.q0,rig.t0)
        np.testing.assert_allclose(t,[n['position']for n in doc['nodes']]);np.testing.assert_allclose(q,[n['rotation']for n in doc['nodes']])
        sk=MmdSkeleton(add_semi_standard_bones(build_pmd()));conv=VmdToNative(rig,Retarget,sk)
        result=conv.bake(sk.evaluate_vmd(checked_vmd(self.motion()),np.arange(31)))
        self.assertEqual(result['Q'].shape,(31,len(doc['nodes']),4));self.assertTrue(np.isfinite(result['Q']).all())
        self.assertGreater(np.max(abs(result['Q'][0]-result['Q'][-1])),.05)
        doc['nodes'][1]['parent']=5
        with self.assertRaises(ValueError):NativeRig(doc,humanoid_map(doc))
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

    def package(self):
        """The authored rig as a package (agentd's motion fixture)."""
        sys.path.insert(0,str(CHARACTERS.parent/'agent/agentd/tests'))
        from test_motion_tool import motion_fixture
        from support import pack
        from character_library import Package
        tree=self.root/'package';motion_fixture(tree,rig=authored_rig())
        return Package(pack(tree))
    def imported(self,package,vmd,**options):
        from agentic_complex_build.import_vmd import import_motion
        from agentic_complex_build.package_copy import overlay_stage
        stage=self.root/('stage%d'%len(list(self.root.glob('stage*'))))
        return stage,import_motion(overlay_stage(package,stage),vmd,stage,**options)
    def testADanceWhoseFaceIsTooLargeSaysThatItWasLeftOut(self):
        from agentic_complex_build.mmd import morph
        from agentic_complex_build.motion_import import pipeline
        from agentic_complex_build.package_copy import overlay_stage
        body=self.root/'body.vmd'
        write_vmd(Vmd(bones=[BoneKey('上半身',0,(0,0,0),(0,0,0,1)),BoneKey('上半身',30,(0,0,0),(0,0,0,1))],
                      morphs=[MorphKey('あ',0,0.),MorphKey('あ',30,1.)]),body)
        package=self.package();face=dict(
            controls=[dict(name='mouth',bones=['b'])],poses=[dict(name='A',weights=[dict(control='mouth',weight=1)])],
            lipsync_groups=[dict(label='normal',vowels=dict(a='A'))])
        for name,limit,warnings in (('small',morph.TOLERANCES,[]),('large',(),['face_budget'])):
            stage=overlay_stage(package,self.root/name)
            for file,doc in (('original-face-controls',face),('emotion-lipsync',dict(default='normal'))):
                path=stage.overlay/f'animation/{file}.json';path.parent.mkdir(parents=True,exist_ok=True);path.write_text(json.dumps(doc),encoding='utf-8')
            with self.subTest(name),mock.patch.object(morph,'TOLERANCES',limit):
                parts=pipeline.import_file(stage,body,'vmd',stage.overlay)
                self.assertEqual((parts['warnings'],parts['tracks']['face'] is None),(warnings,name=='large'))
    def testCameraCutsKeepTheirTimeAtAnySampleOrSourceRate(self):
        """The camera VMD counts 30 fps frames whatever the body's source fps or the sample rate: its cut from frame 30 to 31
        stays at 31/30 s and the distance ramp of frames 0..30 is halfway at 0.5 s."""
        body,camera=self.root/'body.vmd',self.root/'camera.vmd'
        write_vmd(Vmd(bones=[BoneKey('上半身',0,(0,0,0),(0,0,0,1)),BoneKey('上半身',180,(0,0,0),(0,0,0,1))]),body)
        lin=bytes([20,107,20,107]*6)
        write_vmd(Vmd(cameras=[(0,0.0,(0,0,0),(0,0,0),lin,30,0),(30,10.0,(0,0,0),(0,0,0),lin,30,0),
                               (31,-5.0,(0,0,0),(0,0,0),lin,30,0),(90,-5.0,(0,0,0),(0,0,0),lin,30,0)]),camera)
        package=self.package()
        for options in (dict(sample_rate=60),dict(source_fps=60)):
            with self.subTest(**options):
                stage,report=self.imported(package,body,duration=2,camera=camera,**options)
                doc=json.loads((stage/report['tracks']['camera']['file']).read_text(encoding='utf-8'))
                rate=doc['frame_rate'];self.assertEqual((rate,len(doc['cuts']),doc['frames']),(30,1,61))
                self.assertAlmostEqual(doc['cuts'][0]/rate,31/30,delta=.5/rate)
                self.assertAlmostEqual(doc['distance'][round(.5*rate)],5.0,places=6)
    def testPrerollDelaysTheMusicAndTheCameraWithTheBody(self):
        body,camera,music=self.root/'body.vmd',self.root/'camera.vmd',self.root/'music.wav'
        write_vmd(Vmd(bones=[BoneKey('上半身',0,(0,0,0),(0,0,0,1)),BoneKey('上半身',90,(0,0,0),(0,0,0,1))]),body)
        lin=bytes([20,107,20,107]*6)
        write_vmd(Vmd(cameras=[(0,0.0,(0,0,0),(0,0,0),lin,30,0),(30,10.0,(0,0,0),(0,0,0),lin,30,0),(31,-5.0,(0,0,0),(0,0,0),lin,30,0)]),camera)
        with wave.open(str(music),'wb')as w:
            w.setparams((2,2,48000,0,'NONE','not compressed'));w.writeframes(bytes(4*48000*3))
        stage,report=self.imported(self.package(),body,duration=2,camera=camera,bgm=music,preroll=.5)
        doc=json.loads((stage/report['tracks']['camera']['file']).read_text(encoding='utf-8'))
        self.assertEqual((doc['frames'],doc['cuts']),(76,[46]));self.assertAlmostEqual(doc['distance'][15],0.0)
        self.assertEqual(report['tracks']['audio']['offset_s'],-.5)


if __name__=='__main__':unittest.main()
