"""Authored fixtures only: a SOMA-30 skeleton laid on the authored rig, synthetic Kimodo outputs, no model or game assets."""
from dataclasses import replace
import math
from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest import mock

import numpy as np
CHARACTERS=Path(__file__).resolve().parents[2]
sys.path[:0]=[str(CHARACTERS),str(Path(__file__).resolve().parent)]
from agentic_complex_build import keys_v2,secondary_fit
from agentic_complex_build.import_generated import SomaToRig
from agentic_complex_build.live_motion import LiveRetarget, window_seated_fraction
from agentic_complex_build.mmd import rotation
from agentic_complex_build.mmd.native_rig import NativeRig
from agentic_complex_build.motion_import import bvh
from agentic_complex_build.motion_import.bake import HumanoidToRig,resample_fingers
from agentic_complex_build.motion_import.take import resample
from test_bvh_import import cmu_bvh_text
from test_vmd_import import authored_rig,humanoid_map,renamed

SOMA=['Hips','Spine1','Spine2','Chest','Neck1','Neck2','Head','Jaw','LeftEye','RightEye',
      'LeftShoulder','LeftArm','LeftForeArm','LeftHand','LeftHandThumbEnd','LeftHandMiddleEnd',
      'RightShoulder','RightArm','RightForeArm','RightHand','RightHandThumbEnd','RightHandMiddleEnd',
      'LeftLeg','LeftShin','LeftFoot','LeftToeBase','RightLeg','RightShin','RightFoot','RightToeBase']
PARENTS=[-1,0,1,2,3,4,5,6,6,6,3,10,11,12,13,13,3,16,17,18,19,19,0,22,23,24,0,26,27,28]


def twisted_rig():
    """authored_rig plus the upper-arm and forearm twist nodes the TWISTS table drives."""
    doc=authored_rig();rest=NativeRig(doc,humanoid_map(doc)).rest[:,:3,3];ids={n['path']:n['index']for n in doc['nodes']}
    for side in 'LR':
        for chain,start,end in [([f'Bip001_{side}UpArmTwist',f'Bip001_{side}UpArmTwist1'],'UpperArm','Forearm'),
                                ([f'Bip001_{side}_ForeTwist',f'Bip001_{side}_ForeTwist1'],'Forearm','Hand')]:
            a,b=rest[ids[f'Bip001_{side}_{start}']],rest[ids[f'Bip001_{side}_{end}']];parent=ids[f'Bip001_{side}_{start}'];last=a
            for k,name in enumerate(chain):
                p=a+(b-a)*(k+1)/3;index=len(doc['nodes']);ids[name]=index
                doc['nodes'].append(dict(index=index,parent=parent,path=name,gltf_node_index=index,
                                         position=((p-last)*[-1,1,1]).tolist(),rotation=[0,0,0,1],scale=[1,1,1]))
                parent=index;last=p
    return doc


def soma_skeleton(rig):
    """SOMA joints placed on the rig's rest joints, so the calibration of every mapped node is its rest rotation."""
    at=lambda name:rig.rest[rig.ids[name],:3,3]
    where=dict(Hips='Bip001',Spine1='Bip001_Spine',Spine2='Bip001_Spine1',Chest='Bip001_Spine2',Neck1='Bip001_Neck',Head='Bip001_Head')
    for side,word in [('L','Left'),('R','Right')]:
        for soma,node in [('Shoulder','Clavicle'),('Arm','UpperArm'),('ForeArm','Forearm'),('Hand','Hand'),('HandThumbEnd','Finger0'),
                          ('HandMiddleEnd','Finger2'),('Leg','Thigh'),('Shin','Calf'),('Foot','Foot'),('ToeBase','Toe0')]:where[word+soma]=f'Bip001_{side}_{node}'
    neutral={k:at(v)for k,v in where.items()}
    neutral['Neck2']=(neutral['Neck1']+neutral['Head'])/2;neutral['Jaw']=neutral['Head']+[0,.05,.05]
    neutral['LeftEye']=neutral['Head']+[.03,.08,.08];neutral['RightEye']=neutral['Head']+[-.03,.08,.08]
    return dict(names=SOMA,parents=PARENTS,neutral_joints=[neutral[n].tolist()for n in SOMA],foot_indices=[24,25,28,29])


def rotvec_matrix(v):return rotation.as_matrix(rotation.from_rotvec(np.asarray(v,float)))
def rotation_angles(a,b):return np.degrees(2*np.arccos(np.clip(np.abs(np.sum(a*b,-1)),0,1)))
def steps(q):return rotation_angles(q[:-1],q[1:])


class GeneratedImportTests(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory();self.root=Path(self.temp.name)
        self.doc=twisted_rig();self.rig=NativeRig(self.doc,humanoid_map(self.doc));self.sk=soma_skeleton(self.rig)
        self.neutral=np.array(self.sk['neutral_joints']);self.si={n:i for i,n in enumerate(SOMA)}
    def tearDown(self):self.temp.cleanup()
    def still(self,frames):
        return np.repeat(self.neutral[None],frames,0),np.broadcast_to(np.eye(3),(frames,30,3,3)).copy(),np.zeros((frames,4),bool)
    def testWindowLoopChecksBothThighsInEachFrame(self):
        hips_knees = np.array([
            [[0, 1, 0], [0, 0.5, 0], [1, 1, 0], [1, 0.5, 0]],
            [[0, 1, 0], [0, 1, 0.5], [1, 1, 0], [1, 0.5, 0]],
            [[0, 1, 0], [0, 1, 0.5], [1, 1, 0], [1, 1, 0.5]],
        ], dtype=float)
        self.assertAlmostEqual(window_seated_fraction(hips_knees), 1 / 3)

    def testCompactRuntimeClipSamplesTheEmbeddedCurveTable(self):
        curve = dict(node=0, attribute='position', component=0, offset=8, count=1, stride=28,
                     pre_wrap=8, post_wrap=8)
        keys = np.zeros(1, dtype=keys_v2.KEY)
        keys['v'] = 0.75
        doc = dict(frame_rate=30, length=1, curves=[curve])
        compact = keys_v2.encode(keys_v2.MAGIC1 + keys.tobytes(), doc)
        (self.root/'packed.keys').write_bytes(compact)
        rest = np.array([[0., 0., 0., 0., 0., 0., 1., 1., 1., 1.]])
        packed_doc = dict(keys={'file': 'packed.keys'}, curve_wrap=[8, 8])
        sampled = secondary_fit.sample_clip(self.root, packed_doc, rest, np.array([0., 0.5]), [0])
        np.testing.assert_allclose(sampled[:, 0, 0], [0.75, 0.75])

    def testHumanoidTakeBakesOntoARenamedRigByItsHumanoidMap(self):
        path=self.root/'walk.bvh';path.write_text(cmu_bvh_text(fingers=True));take=bvh.load(path)
        take=replace(resample(take,30),fingers=resample_fingers(take,30))
        humanoid=humanoid_map(self.doc);other,other_map=renamed(self.doc,humanoid)
        Q,T,info=HumanoidToRig(self.rig,take).bake()
        self.assertEqual((info['twist_nodes'],info['finger_nodes']),(8,3))
        q,t,_=HumanoidToRig(NativeRig(other,other_map),take).bake()
        np.testing.assert_allclose(q, Q, atol=1e-6)
        np.testing.assert_allclose(t, T, atol=1e-6)

    def secondary_data(self,clips=6,frames=40):
        """secondary_fit.dataset's document for clips of the right forearm turning by (theta, theta+e, 0), theta over [0, 1.2]
        rad and e a 0.03 rad wobble, with Bip001_R_ForeTwist moving 0.05*theta+0.5*e along x and turning theta+2e about x.
        No finger pose is fitted."""
        doc=self.doc;humanoid=humanoid_map(doc);body,kinds,_=secondary_fit.roles(doc,humanoid);fingers=dict(L=set(),R=set())
        names=secondary_fit.node_names(doc);nodes=[i for i,n in enumerate(names)if n in body or n in kinds]
        rest=np.array([n['position']+n['rotation']+n['scale']for n in doc['nodes']],float)[nodes]
        sub=[names[i]for i in nodes];arm,twist=sub.index('Bip001_R_Forearm'),sub.index('Bip001_R_ForeTwist')
        pose=np.repeat(rest[None],clips*frames,0)
        theta=np.tile(np.linspace(0,1.2,frames),clips);e=.03*np.sin(7*theta+np.repeat(np.arange(clips),frames))
        pose[:,arm,3:7]=secondary_fit.qmul(rest[arm,3:7],secondary_fit.qexp(np.stack([theta,theta+e,0*e],1)))
        pose[:,twist,0]+=.05*theta+.5*e
        pose[:,twist,3:7]=secondary_fit.qmul(rest[twist,3:7],secondary_fit.qexp(np.stack([theta+2*e,0*e,0*e],1)))
        return dict(rig=doc,humanoid=humanoid,body=body,kinds=kinds,fingers=fingers,names=sub,pose=pose,rate=15.,
                    groups=np.repeat(np.arange(clips),frames),sub_rig=dict(nodes=[dict(doc['nodes'][i],index=k)for k,i in enumerate(nodes)]))
    def forearm_pose(self,rotvecs):
        """Unity local (q, t) of the rig at rest with the right forearm turned by rotvecs (F, 3) relative to rest."""
        q=np.repeat(np.array([n['rotation']for n in self.doc['nodes']],float)[None],len(rotvecs),0)
        t=np.repeat(np.array([n['position']for n in self.doc['nodes']],float)[None],len(rotvecs),0)
        j=self.rig.ids['Bip001_R_Forearm'];q[:,j]=secondary_fit.qmul(q[:,j],secondary_fit.qexp(rotvecs));return q,t
    def testSecondaryBonesStayWithinTheirTrainingPosesFarOutsideTheTrainingInputs(self):
        data=self.secondary_data();model=secondary_fit.fit_data(data);k=data['names'].index('Bip001_R_ForeTwist')
        truth=data['pose'][:,k];j=self.rig.ids['Bip001_R_ForeTwist']
        rest_q=np.array(self.doc['nodes'][j]['rotation'],float)
        # Each input lies within its own training range; together they turn the forearm 1.2 rad off its training axis.
        q,t=secondary_fit.apply(model,self.doc,*self.forearm_pose(np.array([[0,1.2,0],[1.2,0,0],[0,0,1.2],[-2,3,2.5]])))
        low,high=truth[:,:3].min(0),truth[:,:3].max(0)
        self.assertTrue(np.all((t[:,j]>=low-1e-6)&(t[:,j]<=high+1e-6)),t[:,j])
        self.assertLessEqual(rotation_angles(q[:,j],rest_q).max(),rotation_angles(truth[:,3:7],rest_q).max()+1e-4)
    def testSecondaryBonesStayContinuousAsTheirDriverTurnsPastAHalfTurnFromRest(self):
        model=secondary_fit.fit_data(self.secondary_data());j=self.rig.ids['Bip001_R_ForeTwist']
        # The forearm turns from 150 to 210 degrees off rest about its training direction, 0.3 degrees per frame.
        angle=np.radians(np.linspace(150,210,201))
        q,t=secondary_fit.apply(model,self.doc,*self.forearm_pose(np.outer(angle,[1,1,0])/math.sqrt(2)))
        self.assertLess(np.linalg.norm(np.diff(t[:,j],axis=0),axis=1).max(),1e-3)
        self.assertLess(steps(q[:,j]).max(),.5)
    def testSecondaryBonesOfALongClipAreFittedInBoundedFrameBlocksAsEachRangeAlone(self):
        model=secondary_fit.fit_data(self.secondary_data())
        s=np.linspace(0,1.2,1000);q_in,t_in=self.forearm_pose(np.stack([s,s+.02*np.sin(5*s),0*s],1))
        rows,weights=[],secondary_fit.weights
        def record(x,query,low,high):rows.append(len(query));return weights(x,query,low,high)
        with mock.patch.object(secondary_fit,'weights',record):q,t=secondary_fit.apply(model,self.doc,q_in,t_in)
        self.assertLess(max(rows), len(q_in))
        parts=[secondary_fit.apply(model,self.doc,q_in[a:b],t_in[a:b])for a,b in [(0,300),(300,1000)]]
        np.testing.assert_allclose(q,np.concatenate([p[0]for p in parts]),rtol=0,atol=1e-12)
        np.testing.assert_allclose(t,np.concatenate([p[1]for p in parts]),rtol=0,atol=1e-12)
    def bent_forearm(self,degrees,flip=None):
        """30 frames of the right forearm bending by degrees(f) about x, its hand and fingertips following; flip (frames,
        degrees) rolls those frames about the forearm."""
        xyz,rot,contacts=self.still(30);si=self.si
        axis=self.neutral[si['RightHand']]-self.neutral[si['RightForeArm']];axis/=np.linalg.norm(axis)
        for f in range(30):
            R=rotvec_matrix([math.radians(degrees(f)),0,0])
            if flip and f in flip[0]:R=R@rotvec_matrix(axis*math.radians(flip[1]))
            for name in ['RightForeArm','RightHand','RightHandThumbEnd','RightHandMiddleEnd']:rot[f,si[name]]=R
        return xyz,rot,contacts
    def testAFlipInTheSourceForearmIsInterpolatedAway(self):
        convert=SomaToRig(self.rig,self.sk);forearm=self.rig.ids['Bip001_R_Forearm']
        clean,_,_=convert.bake(*self.bent_forearm(lambda f:20+f))
        Q,_,_=convert.bake(*self.bent_forearm(lambda f:20+f,([16,17,18],163)))
        self.assertLess(steps(Q[:,forearm]).max(),30)
        keep=[f for f in range(30)if f not in(16,17,18)]
        self.assertLess(rotation_angles(Q[keep],clean[keep]).max(),.1)
    def hinge_axis(self,upper,lower,back):
        """The rest hinge of SOMA joints upper -> lower on the rig: at right angles to the upper bone and to the toes' forward
        (+z here); a positive turn about it swings the lower bone forward, or back with back."""
        u=self.neutral[self.si[lower]]-self.neutral[self.si[upper]];h=np.cross([0,0,1.],u) if back else np.cross(u,[0,0,1.])
        return h/np.linalg.norm(h)
    def testElbowsAndKneesTurnOnlyAboutTheirHingeAndKeepTheirEnds(self):
        frames=30;xyz,rot,contacts=self.still(frames);si=self.si;ids=self.rig.ids;convert=SomaToRig(self.rig,self.sk)
        limbs=[('RightArm','RightForeArm',['RightHand','RightHandThumbEnd','RightHandMiddleEnd'],'Bip001_R_UpperArm','Bip001_R_Forearm','Bip001_R_Hand',False),
               ('LeftLeg','LeftShin',['LeftFoot','LeftToeBase'],'Bip001_L_Thigh','Bip001_L_Calf','Bip001_L_Foot',True)]
        # The bend runs from 10 degrees backward through straight to 80 degrees, with a 12 degree tilt off the hinge plane
        # and a 20 degree roll about the lower bone.
        bend=np.radians(np.linspace(-10,80,frames))
        for upper,lower,ends,*_,back in limbs:
            h=self.hinge_axis(upper,lower,back);w=self.neutral[si[ends[0]]]-self.neutral[si[lower]];w/=np.linalg.norm(w)
            rot[:,si[upper]]=rotvec_matrix([0,.3,.1])
            for f in range(frames):
                R=rot[f,si[upper]]@rotvec_matrix(h*bend[f])@rotvec_matrix(np.cross(h,w)*math.radians(12))@rotvec_matrix(w*math.radians(20))
                rot[f,si[lower]]=R
                for end in ends:rot[f,si[end]]=R@rotvec_matrix([.2,.1,0])
        before=convert.ret.frames(xyz,rot,xyz[0,si['Hips']])[2]
        Q,T,_=convert.bake(xyz,rot,contacts);after=self.rig.fk(Q,T)
        for upper,lower,_,a,b,c,back in limbs:
            a,b,c=ids[a],ids[b],ids[c];h=self.rig.restR[b].T@self.hinge_axis(upper,lower,back)
            turn=rotation.as_rotvec(rotation.compose(rotation.inv(self.rig.q0[b]),Q[:,b]))
            np.testing.assert_allclose(turn-np.outer(turn@h,h),0,atol=1e-6)
            self.assertLess(np.linalg.norm(after[:,c,:3,3]-before[:,c,:3,3],axis=-1).max(),1e-3)
            np.testing.assert_allclose(self.rig.rotations(after[:,c]),self.rig.rotations(before[:,c]),atol=1e-6)
            for j in (a,b):self.assertLess(steps(Q[:,j]).max(),10)
    def testANearlyFullyFoldedElbowSwingingAboutTheUpperArmTurnsTheArmSmoothly(self):
        # A 177 degree bend whose forearm swings 90 degrees about the upper arm, 30 degrees a frame: on the hinge only the
        # upper arm's roll can follow it, with the wrist a few centimetres from the shoulder.
        frames=30;xyz,rot,contacts=self.still(frames);si=self.si;ids=self.rig.ids;convert=SomaToRig(self.rig,self.sk)
        u=self.neutral[si['RightForeArm']]-self.neutral[si['RightArm']];u/=np.linalg.norm(u);h=self.hinge_axis('RightArm','RightForeArm',False)
        swing=np.radians(np.clip(30*(np.arange(frames)-10),0,90))
        for f in range(frames):
            R=rotvec_matrix(u*swing[f])@rotvec_matrix(h*math.radians(177))
            for name in ['RightForeArm','RightHand','RightHandThumbEnd','RightHandMiddleEnd']:rot[f,si[name]]=R
        before=convert.ret.frames(xyz,rot,xyz[0,si['Hips']])[2]
        Q,T,_=convert.bake(xyz,rot,contacts);hand=ids['Bip001_R_Hand']
        self.assertLess(steps(Q[:,ids['Bip001_R_UpperArm']]).max(),20)
        self.assertLess(np.linalg.norm(self.rig.fk(Q,T)[:,hand,:3,3]-before[:,hand,:3,3],axis=-1).max(),.01)
    def testGroundBakeKeepsTheSourceFootHeightsWhenFrameZeroIsRaised(self):
        frames=6;xyz,rot,contacts=self.still(frames)
        xyz[:,:,1]-=self.neutral[self.sk['foot_indices'],1].min();xyz[0,:,1]+=.3
        convert=SomaToRig(self.rig,self.sk);feet=[self.rig.ids['Bip001_L_Foot'],self.rig.ids['Bip001_R_Foot']]
        rest=self.rig.rest[feet,1,3];lift=.3*convert.ret.scale
        ankles=lambda **k:(lambda Q,T,_:self.rig.fk(Q,T,feet)[:,feet,1,3])(*convert.bake(xyz,rot,contacts,**k))
        np.testing.assert_allclose(ankles(ground=True),rest+np.array([lift]+[0]*(frames-1))[:,None],atol=1e-6)
        np.testing.assert_allclose(ankles(),rest-np.array([0]+[lift]*(frames-1))[:,None],atol=1e-6)
    def testAMotionThatHoversIsSetOnTheGroundAndAJumpIsNot(self):
        # Fails when a walk made 8 cm above the floor plays there, or a jump, or a sit with the feet up, is pressed down.
        frames=90;xyz,rot,contacts=self.still(frames);feet=[self.rig.ids['Bip001_L_Foot'],self.rig.ids['Bip001_R_Foot']]
        xyz[:,:,1]-=self.neutral[self.sk['foot_indices'],1].min();convert=SomaToRig(self.rig,self.sk);rest=self.rig.rest[feet,1,3]
        ankles=lambda source:(lambda Q,T,_:self.rig.fk(Q,T,feet)[:,feet,1,3])(*convert.bake(source,rot,contacts,ground=True))
        rise=lambda high,first,last:xyz+(high*((np.arange(frames)>=first)&(np.arange(frames)<last)))[:,None,None]*np.array([0,1,0])
        np.testing.assert_allclose(ankles(rise(.08,0,frames)),np.broadcast_to(rest,(frames,2)),atol=1e-6)
        late=ankles(rise(.08,30,frames));self.assertLess(np.abs(np.r_[late[:30],late[45:]]-rest).max(),1e-6)
        np.testing.assert_allclose(ankles(rise(.4,30,50))[30:50],np.broadcast_to(rest+.4*convert.ret.scale,(20,2)),atol=1e-6)
        # A jump at either end of the clip is as short as one within it; a hover of exactly HOVER_S is still a hover.
        for first,last in [(0,25),(frames-25,frames)]:
            np.testing.assert_allclose(ankles(rise(.4,first,last))[first:last],np.broadcast_to(rest+.4*convert.ret.scale,(25,2)),atol=1e-6)
        short=ankles(rise(.08,30,66));np.testing.assert_allclose(np.r_[short[:30],short[33:63],short[66:]],np.broadcast_to(rest,(84,2)),atol=1e-6)
        seated=[rise(high,0,frames)for high in(0,.3)]
        for pose in seated:pose[:,self.si['Hips'],1]=.1
        baked=[convert.bake(pose,rot,contacts,ground=True)for pose in seated]
        np.testing.assert_allclose(baked[1][1][:,self.rig.hips,1],baked[0][1][:,self.rig.hips,1],atol=1e-6)
        # The raised feet of the seated pose stay raised.
        np.testing.assert_allclose(self.rig.fk(*baked[1][:2],feet)[:,feet,1,3],np.broadcast_to(rest+.3*convert.ret.scale,(frames,2)),atol=1e-6)
    def testAFlatSourceFootKeepsTheTallerTargetFootsToesAtItsOwnHeight(self):
        # The source foot reaches twice as far forward as the rig's 45-degree foot; the reference pose keeps the rig's foot.
        sk=soma_skeleton(self.rig);neutral=np.array(sk['neutral_joints']);si=self.si
        for word in ('Left','Right'):neutral[si[word+'ToeBase'],2]+=.11
        sk['neutral_joints']=neutral.tolist();names={j:n for n,j in self.rig.ids.items()}
        plain=SomaToRig(self.rig,sk)
        stand=dict(skeleton=sk,body_basis=plain.ret.sb.tolist(),rotations={n:np.eye(3).tolist()for n in SOMA})
        reference=dict(clip='idle',rotations={names[j]:self.rig.restR[j].tolist()for j in plain.ret.mapping})
        convert=SomaToRig(self.rig,sk,stand,reference);self.assertEqual(convert.calibration,'reference-pose')
        # The source lowers its body 6 cm and pitches its feet toes-up so that its toes stay on the ground, then holds still on them.
        frames=13;grounded=neutral-[0,neutral[sk['foot_indices'],1].min(),0];xyz=np.repeat(grounded[None],frames,0)
        rot=np.broadcast_to(np.eye(3),(frames,30,3,3)).copy();contacts=np.zeros((frames,4),bool);contacts[6:]=True
        foot=grounded[si['LeftToeBase']]-grounded[si['LeftFoot']];length=np.linalg.norm(foot);flat=math.atan2(-foot[1],foot[2])
        for f,drop in enumerate(np.minimum(np.arange(frames)*.01,.06)):
            pitch=rotvec_matrix([math.asin((-foot[1]-drop)/length)-flat,0,0]);xyz[f,:,1]-=drop
            for word in ('Left','Right'):
                rot[f,[si[word+'Foot'],si[word+'ToeBase']]]=pitch;xyz[f,si[word+'ToeBase']]=xyz[f,si[word+'Foot']]+pitch@foot
        np.testing.assert_allclose(xyz[:,[si['LeftToeBase'],si['RightToeBase']],1],0,atol=1e-12)
        Q,T,_=convert.bake(xyz,rot,contacts,ground=True)
        nodes=[self.rig.ids[n]for n in('Bip001_L_Foot','Bip001_L_Toe0','Bip001_R_Toe0')];world=self.rig.fk(Q,T,nodes)
        # The rig's toes stay at their rest height, while the source's toes stay on its ground; the locked ankle does not slide.
        np.testing.assert_allclose(world[:,nodes[1:],1,3],self.rig.rest[nodes[1],1,3],atol=1e-6)
        ankle=world[6:,nodes[0],:3,3];self.assertLess(np.abs(ankle[:,[0,2]]-ankle[0,[0,2]]).max(),1e-6)
    def testStripHipsDriftBeforeFootLockKeepsAnklesLockedAndMatchesNetTravel(self):
        frames=16;xyz,rot,contacts=self.still(frames);si=self.si
        xyz+=np.arange(frames)[:,None,None]*np.array([0.04,0,0.03])
        rot[:,si['LeftLeg']]=rotvec_matrix([math.radians(30),0,0]);rot[:,si['LeftShin']]=rotvec_matrix([-math.radians(30),0,0])
        contacts[3:13,0]=True
        convert=SomaToRig(self.rig,self.sk);foot=self.rig.ids['Bip001_L_Foot']
        Q,T,info=convert.bake(xyz,rot,contacts,foot_lock=True,strip_hips_drift=True)
        expected=math.hypot(0.04,0.03)*(frames-1)*convert.ret.scale
        self.assertAlmostEqual(info['removed_travel_m'],expected,places=4)
        self.assertLess(np.linalg.norm(T[-1,self.rig.hips,[0,2]]-T[0,self.rig.hips,[0,2]]),1e-6)
        ankle=np.array([self.rig.fk(Q[f],T[f])[foot,:3,3]for f in range(frames)])
        self.assertLess(np.max(np.linalg.norm(ankle[3:13]-ankle[3],axis=1)),1e-3)
        self.assertLess(info['contact_ankle_speed_cm_s']['after_lock']['p95'],3)
    def testStandKeyframeIsGroundAlignedAndChecksSkeletonMatch(self):
        ret=LiveRetarget.__new__(LiveRetarget)
        ret.sk=self.sk
        ret.stand={'skeleton':{k:self.sk[k]for k in ('names','parents','neutral_joints')},
                   'rotations':{n:np.eye(3).tolist()for n in self.sk['names']}}
        kf=ret.stand_keyframe(1.5)
        self.assertIsNotNone(kf)
        self.assertEqual(kf['t'],1.5)
        joints=np.array(kf['joints'])
        self.assertEqual(joints.shape,(30,3))
        self.assertAlmostEqual(float(joints[self.sk['foot_indices'],1].min()),0.0,places=6)
        ret.sk={**self.sk,'names':['Other']+self.sk['names'][1:]}
        self.assertIsNone(ret.stand_keyframe(0.0))
    def testReferenceCacheIsWrittenOnceAndReplacesTheCharactersOlderOnes(self):
        from agentic_complex_build import style_retarget
        cache=self.root/'cache';cache.mkdir()
        package=SimpleNamespace(id='ch',key_text='ch@1.0.0#0',path=self.root/'ch-abc.pack')
        stale=[cache/'ch@0.9.0+0+old.reference-v2.json']
        kept=[cache/'other@1.0.0+0+x.reference.json',cache/'ch@1.0.0+0+abc.secondary-v2.npz']
        for path in stale+kept:path.write_text('null',encoding='utf-8')
        calls=[]
        with mock.patch.object(style_retarget,'rig_reference',lambda p:calls.append(p) or dict(clip='ch_dialog_state_idle_loop',rotations={})):
            first=style_retarget.load_reference(package,cache);again=style_retarget.load_reference(package,cache)
        self.assertEqual((first['clip'],again,len(calls)),('ch_dialog_state_idle_loop',first,1))
        self.assertEqual([p.exists()for p in stale+kept],[False,True,True])

    def shaping(self,frames=30):
        """style_retarget, frames of the rig at rest (Q, T), and the anime_shape geometry with the rest pose as the stand pose.
        The thighs sit on the hips' lateral axis, as on the game rigs, so a pitched hips keeps the legs within reach."""
        from agentic_complex_build import style_retarget
        doc=twisted_rig()
        for node in doc['nodes']:
            if node['path'] in ('Bip001_L_Thigh','Bip001_R_Thigh'):node['position'][1:]=[0,0]
        self.rig=rig=NativeRig(doc,humanoid_map(doc));Q=np.repeat(rig.q0[None],frames,0);T=np.repeat(rig.t0[None],frames,0)
        return style_retarget,Q,T,style_retarget._Shape(rig,(rig.q0[None],rig.t0[None]))
    def turned(self,S,shape,Q,T,name,rotvecs):
        """Q with node name's world rotation turned by the world rotation vectors rotvecs (F, 3)."""
        j=self.rig.humanoid[name];p=self.rig.parent[j];Q=Q.copy()
        P=shape.world(Q,T)[1][:,p] if p>=0 else np.broadcast_to(np.eye(3),(len(Q),3,3))
        Q[:,j]=S._turn(P,rotvecs,Q[:,j]);return Q
    def testEndsEaseToTheStandPoseAndAHeldLowEndStays(self):
        S,Q,T,shape=self.shaping();rng=np.random.default_rng(5)
        for n in ('spine','chest','neck','leftUpperArm','leftLowerArm','rightUpperArm','rightHand'):
            Q=self.turned(S,shape,Q,T,n,np.broadcast_to(rng.normal(0,.4,3),(len(Q),3)))
        out=S._ends_at_rest(shape,Q,T,30)
        angles=lambda a,b:rotation_angles(a,b)
        for f in (0,-1):self.assertLess(angles(out[f,shape.upper],shape.stand_q[shape.upper]).max(),.01)
        np.testing.assert_array_equal(out[10:20],Q[10:20])
        # Thighs raised level over the last frames: a seated end keeps its pose, the start still eases.
        lat=shape.axes(shape.world(Q,T)[0])[0];lift=np.zeros(len(Q));lift[-8:]=np.pi/2
        for n in ('leftUpperLeg','rightUpperLeg'):Q=self.turned(S,shape,Q,T,n,lat*lift[:,None])
        out=S._ends_at_rest(shape,Q,T,30)
        np.testing.assert_array_equal(out[-1],Q[-1]);self.assertLess(angles(out[0,shape.upper],shape.stand_q[shape.upper]).max(),.01)
    def testAnimeShapeArmPushedOutOfTheChestStaysUnderTheSpeedCap(self):
        S,Q,T,shape=self.shaping(60);lat,fwd=(v[0] for v in shape.axes(shape.world(Q,T)[0]))
        # From frame 30 the left arm swings across the chest with a bent elbow, deep into the chest capsule.
        angle=np.zeros(len(Q));angle[30:]=math.radians(120)
        Q=self.turned(S,shape,Q,T,'leftUpperArm',-np.outer(angle,fwd));Q=self.turned(S,shape,Q,T,'leftLowerArm',-1.5*np.outer(angle,lat))
        arms=[j for side in 'LR' for j in shape.arms[side][:4]];cap=S.ARM_SPEED_CAP_DEG_S*1.01/30
        out=S.anime_shape(self.rig,Q,T,(self.rig.q0[None],self.rig.t0[None]),30)
        self.assertLessEqual(steps(out[:,arms]).max(),cap)

if __name__=='__main__':unittest.main()
