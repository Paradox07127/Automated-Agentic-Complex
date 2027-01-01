"""BVH parsing and forward kinematics, and the data of glTF motions."""
import base64
import json
import math
from pathlib import Path
import struct
import sys
import tempfile
import unittest
from unittest import mock

import numpy as np
CHARACTERS=Path(__file__).resolve().parents[2]
sys.path[:0]=[str(CHARACTERS)]
from agentic_complex_build.motion_import import bvh,formats,gltf
from agentic_complex_build.motion_import.take import CANONICAL,resample

J={name:index for index,name in enumerate(CANONICAL)}
# Y up, facing +Z, the character's left on +X.
CMU_SPINE=[('Hips',None,(0,9,0)),('LowerBack','Hips',(0,1,0)),('Spine','LowerBack',(0,2,0)),('Spine1','Spine',(0,2,0)),
           ('Neck','Spine1',(0,2,0)),('Neck1','Neck',(0,1,0)),('Head','Neck1',(0,1,0))]
END_SITES={'Head':(0,2,0),'LeftHand':(1,0,0),'RightHand':(-1,0,0),'LeftToeBase':(0,0,1),'RightToeBase':(0,0,1)}


def cmu_joints():
    joints=list(CMU_SPINE)
    for side,x in (('Left',1),('Right',-1)):
        joints+=[(side+'Shoulder','Spine1',(x,1,0)),(side+'Arm',side+'Shoulder',(2*x,0,0)),
                 (side+'ForeArm',side+'Arm',(3*x,0,0)),(side+'Hand',side+'ForeArm',(2*x,0,0))]
    for side,x in (('Left',1),('Right',-1)):
        joints+=[(side+'UpLeg','Hips',(x,-1,0)),(side+'Leg',side+'UpLeg',(0,-4,0)),
                 (side+'Foot',side+'Leg',(0,-4,0)),(side+'ToeBase',side+'Foot',(0,-1,2))]
    return joints


def cmu_bvh_text():
    """A CMU-style T-pose at 30 fps, 3 frames; frame 2 turns LeftForeArm 90 degrees about Z."""
    joints=cmu_joints()
    def vector(v):return ' '.join('%g'%c for c in v)
    lines=['HIERARCHY'];order=[]
    def emit(name,parent,offset,depth):
        pad='  '*depth;order.append(name)
        lines.extend([pad+('ROOT ' if parent is None else 'JOINT ')+name,pad+'{',pad+'  OFFSET '+vector(offset),
                      pad+('  CHANNELS 6 Xposition Yposition Zposition Zrotation Xrotation Yrotation' if parent is None
                           else '  CHANNELS 3 Zrotation Xrotation Yrotation')])
        kids=[j for j in joints if j[1]==name]
        for kid in kids:emit(*kid,depth+1)
        if not kids:lines.extend([pad+'  End Site',pad+'  {',pad+'    OFFSET '+vector(END_SITES[name]),pad+'  }'])
        lines.append(pad+'}')
    emit(*joints[0],0)
    lines+=['MOTION','Frames: 3','Frame Time: %.10f'%(1/30)]
    for frame in range(3):
        values=[]
        for name in order:
            if name=='Hips':values.append(vector((frame,9,2*frame))+' 0 0 0')
            else:values.append('90 0 0' if name=='LeftForeArm' and frame==1 else '0 0 0')
        lines.append(' '.join(values))
    return '\n'.join(lines)+'\n'


def rot_z(degrees):
    a=math.radians(degrees);c,s=math.cos(a),math.sin(a)
    return np.array([[c,-s,0],[s,c,0],[0,0,1]])


class BvhTests(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory();self.addCleanup(self.tmp.cleanup)

    def write(self,text,name='walk.bvh'):
        path=Path(self.tmp.name)/name;path.write_text(text,encoding='utf-8');return path

    def load(self,text):
        return bvh.load(self.write(text))

    def test_forearm_turn_moves_the_hand(self):
        take=self.load(cmu_bvh_text())
        self.assertAlmostEqual(take.frame_rate,30,places=6)
        hand,fore=J['LeftHand'],J['LeftForeArm']
        expected=take.xyz[1,fore]+rot_z(90)@(take.xyz[0,hand]-take.xyz[0,fore])
        self.assertLess(np.abs(take.xyz[1,hand]-expected).max(),1e-6)
        self.assertLess(np.abs(take.xyz[1,hand]-take.xyz[1,fore]-[0,2,0]).max(),1e-6)
        self.assertLess(np.abs(take.R[1,fore]-rot_z(90)).max(),1e-12)
        self.assertLess(np.abs(take.R[0]-np.eye(3)).max(),1e-12)

    def test_a_skeleton_without_a_leg_is_refused_by_name(self):
        text=cmu_bvh_text().replace('LeftUpLeg','Joint7')
        self.assertEqual(bvh.probe(self.write(text))['takes'][0]['frames'], 3)
        with self.assertRaisesRegex(ValueError,'^unmapped_skeleton: LeftLeg$'):self.load(text)

    def test_a_file_with_a_shoulder_above_the_arm_and_a_knee_reads_the_arm(self):
        text=cmu_bvh_text()
        for name,other in (('UpLeg','Hip'),('Leg','Knee'),('Foot','Ankle')):
            for side in ('Left','Right'):text=text.replace(side+name+'\n',side+other+'\n')
        np.testing.assert_array_equal(self.load(text).xyz,self.load(cmu_bvh_text()).xyz)

    def test_a_byte_order_mark_is_read_over_and_a_file_without_motion_is_refused_when_it_is_picked(self):
        text=cmu_bvh_text();path=Path(self.tmp.name)/'marked.bvh';path.write_text(text,encoding='utf-8-sig')
        np.testing.assert_array_equal(bvh.load(path).xyz,self.load(text).xyz)
        self.assertEqual(formats.detect(path.rename(path.with_suffix('.txt'))),'bvh')
        np.testing.assert_array_equal(self.load(text.replace('\n{','{')).xyz,self.load(text).xyz)
        head,motion=text.split('MOTION\n')
        for frames in (0,1):
            still=head+'MOTION\nFrames: %d\nFrame Time: 0.1\n'%frames+'\n'.join(motion.splitlines()[2:2+frames])
            with self.subTest(frames=frames),self.assertRaisesRegex(ValueError,'^no_animation$'):bvh.probe(self.write(still))

    def test_a_take_over_the_limit_is_refused_when_it_is_picked_and_before_its_poses_are_made(self):
        def lasting(seconds):return self.write(cmu_bvh_text().replace('%.10f'%(1/30),'%.10f'%(seconds/2)))
        self.assertEqual(len(resample(bvh.load(lasting(360))).xyz),10801)
        with self.assertRaisesRegex(ValueError,'^too_long$'):bvh.probe(lasting(361))
        with mock.patch.object(bvh,'fk',side_effect=AssertionError),self.assertRaisesRegex(ValueError,'^too_long$'):bvh.load(lasting(361))

    def test_resampling_keeps_the_last_source_pose(self):
        """A take whose length is no multiple of 1/30 s ends on its own last pose, and a 2-frame take stays animated."""
        from agentic_complex_build.motion_import.bake import import_take
        sys.path.insert(0,str(CHARACTERS.parent/'agent/agentd/tests'))
        from test_motion_tool import motion_fixture
        from test_vmd_import import authored_rig
        from support import pack
        from character_library import Package
        from agentic_complex_build.package_copy import overlay_stage
        tree=Path(self.tmp.name)/'package';motion_fixture(tree,rig=authored_rig());package=Package(pack(tree))
        for frames,rate in ((2,60),(3,24)):
            with self.subTest(frames=frames,rate=rate):
                head,motion=cmu_bvh_text().split('MOTION\n')
                rows=motion.splitlines()[2:2+frames]
                text=head+'MOTION\nFrames: %d\nFrame Time: %.10f\n'%(frames,1/rate)+'\n'.join(rows)+'\n'
                take=self.load(text);out=resample(take)
                self.assertGreaterEqual(len(out.xyz),2)
                np.testing.assert_allclose(out.xyz[-1],take.xyz[-1],atol=1e-9)
                np.testing.assert_allclose(out.R[-1],take.R[-1],atol=1e-9)
                np.testing.assert_allclose(out.xyz[0],take.xyz[0],atol=1e-12)
                stage=Path(self.tmp.name)/('out-%d-%d'%(frames,rate))
                result=import_take(overlay_stage(package,stage),take,stage,title='walk')
                # The joints it filled in or left out are nothing the user sees.
                self.assertEqual(result['warnings'],['fingers_rest'])


class GltfDataTests(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory();self.addCleanup(self.tmp.cleanup)

    def document(self,scale,blob,views,keys=(0,1/30)):
        """One node's scale from the accessor `scale` over blob, after its two keys."""
        data=np.array(keys,'<f4').tobytes()+blob
        return dict(nodes=[{}],buffers=[dict(byteLength=len(data),uri='data:;base64,'+base64.b64encode(data).decode())],
                    bufferViews=[dict(buffer=0,byteLength=8)]+[dict(buffer=0,byteOffset=8+at,byteLength=size)for at,size in views],
                    accessors=[dict(bufferView=0,componentType=5126,count=2,type='SCALAR',min=[0],max=[1/30]),dict(scale,count=2,type='VEC3')],
                    animations=[dict(samplers=[dict(input=0,output=1)],channels=[dict(sampler=0,target=dict(node=0,path='scale'))])])

    def write(self,doc,name='motion.gltf'):
        path=Path(self.tmp.name)/name;path.write_text(json.dumps(doc),encoding='utf-8');return path

    def sampled(self,*data):
        """Frame 1 of 2 of the node's scale."""
        source,_=gltf.open_take(self.write(self.document(*data)),0)
        return np.round(gltf.sample(source,0)['trs'][0]['scale'][1],5).tolist()

    def test_sparse_and_plain_integer_data_are_read_and_broken_data_is_refused(self):
        self.assertEqual(self.sampled(dict(bufferView=1,componentType=5121),bytes([1,1,1,2,3,4]),[(0,6)]),[2,3,4])
        blob=bytes([1,0,0,0])+np.array([2,3,4],'<f4').tobytes()
        def sparse(row):return dict(componentType=5126,sparse=dict(count=1,indices=dict(bufferView=1,componentType=5121),values=dict(bufferView=row)))
        self.assertEqual(self.sampled(sparse(2),blob,[(0,1),(4,12)]),[2,3,4])
        for scale,data in ((sparse(7),blob),(sparse(2),bytes([9])+blob[1:]),(dict(bufferView=2,componentType=5126),blob)):
            with self.assertRaisesRegex(ValueError,'^bad_source: accessor$'):self.sampled(scale,data,[(0,1),(4,12)])

    def refused(self,doc,error,probed=True):
        from agentic_complex_build.motion_import import pipeline
        path=self.write(doc) if isinstance(doc,dict) else doc
        with self.subTest('import'),self.assertRaisesRegex(ValueError,error):pipeline.import_file(None,path,'gltf',None)
        if probed:
            with self.subTest('probe'),self.assertRaisesRegex(ValueError,error):pipeline.probe_file(path,'gltf')

    def test_a_broken_document_is_a_bad_source(self):
        """Every damage is an error the import names, not a crash and not another row's data."""
        def doc():return self.document(dict(bufferView=1,componentType=5121),bytes(6),[(0,6)])
        text=json.dumps(doc()).encode();text+=b' '*(-len(text)%4);cut=Path(self.tmp.name)/'cut.glb'
        cut.write_bytes(struct.pack('<4s3I4s',b'glTF',2,20+len(text),len(text)+4,b'JSON')+text)
        self.refused(cut,'^bad_source: glb$')
        gone=doc();gone['buffers'][0]['uri']='gone.bin';self.refused(gone,'^bad_source: gone.bin$')
        negative=doc();negative['animations'][0]['samplers'][0]['input']=-2;self.refused(negative,'^bad_source: accessor$')
        for bad in (dict(animations=[{}]),dict(animations=[3]),dict(nodes=[3]),dict(accessors=[3])):
            with self.subTest(bad=bad):self.refused(dict(doc(),**bad),'^bad_source: ',probed='nodes' not in bad)

    def test_a_take_is_as_long_as_its_keys_and_no_longer_than_the_limit(self):
        """The lengths the document states may be wrong; the keys decide."""
        def doc(end):return self.document(dict(bufferView=1,componentType=5121),bytes([1,1,1,2,3,4]),[(0,6)],(0,end))
        source,_=gltf.open_take(self.write(doc(1)),0)
        self.assertEqual(len(gltf.sample(source,0)['times']),31)
        self.assertEqual(gltf.probe(self.write(doc(1)))['takes'][0]['frames'],31)
        for read in (gltf.probe,gltf.load):
            with self.subTest(read),self.assertRaisesRegex(ValueError,'^too_long$'):read(self.write(doc(400)))
        # As float32 these keys are 360.00001 s apart.
        full=self.document(dict(bufferView=1,componentType=5121),bytes([1,1,1,2,3,4]),[(0,6)],(.1,360.1));source,_=gltf.open_take(self.write(full),0)
        self.assertEqual(len(gltf.sample(source,0)['times']),10801)

    def test_morph_weights_of_a_small_file_do_not_fill_the_memory(self):
        """One accessor without data may declare as many weights as it likes."""
        doc=self.document(dict(componentType=5121),b'',[],(0,300));doc['accessors'][1].update(count=2*20_000,type='SCALAR')
        doc['animations'][0]['channels'][0]['target']['path']='weights'
        source,_=gltf.open_take(self.write(doc),0)
        with self.assertRaisesRegex(ValueError,'^bad_source: too_many_samples$'):gltf.sample(source,0)


if __name__=='__main__':
    unittest.main()
