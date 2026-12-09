"""Authored fixtures only: a SOMA-30 skeleton laid on the authored rig, synthetic Kimodo outputs, no model or game assets."""
from dataclasses import replace
import math
from pathlib import Path
import sys
import tempfile
import unittest

import numpy as np
CHARACTERS=Path(__file__).resolve().parents[2]
sys.path[:0]=[str(CHARACTERS),str(Path(__file__).resolve().parent)]
from agentic_complex_build import keys_v2,secondary_fit,stance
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
    def npz(self,name,xyz,rot,contacts):
        path=self.root/(name+'.npz')
        np.savez(path,posed_joints=xyz[None],global_rot_mats=rot[None],foot_contacts=contacts[None],fps=np.int64(30))
        return path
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

    def testIdentityRotationsAtNeutralKeepTheRestPose(self):
        Q,T,info=SomaToRig(self.rig,self.sk).bake(*self.still(4))
        q,t=self.rig.unity_pose(Q,T)
        rest_q=np.array([n['rotation']for n in self.doc['nodes']]);rest_t=np.array([n['position']for n in self.doc['nodes']])
        np.testing.assert_allclose(np.abs(np.sum(q*rest_q,-1)),1,atol=1e-5);np.testing.assert_allclose(t,np.broadcast_to(rest_t,t.shape),atol=1e-5)
        self.assertEqual(info['twist_nodes'],8);self.assertTrue(info['finite']);self.assertEqual(info['contact_intervals'],dict(L=0,R=0))
    def testForearmRollIsSharedOverTheForeTwistNodes(self):
        xyz,rot,contacts=self.still(3);si=self.si
        axis=self.neutral[si['RightHand']]-self.neutral[si['RightForeArm']];axis/=np.linalg.norm(axis)
        rot[:,si['RightHand']]=rotvec_matrix(axis*math.radians(60))
        Q,_,_=SomaToRig(self.rig,self.sk).bake(xyz,rot,contacts)
        ids=self.rig.ids;first,second=Q[0,ids['Bip001_R_ForeTwist']],Q[0,ids['Bip001_R_ForeTwist1']]
        np.testing.assert_allclose(rotation.as_rotvec(first),axis*math.radians(20),atol=1e-6)
        np.testing.assert_allclose(rotation.as_rotvec(rotation.compose(first,second)),axis*math.radians(40),atol=1e-6)
        for name in ['Bip001_RUpArmTwist','Bip001_L_ForeTwist']:np.testing.assert_allclose(rotation.as_rotvec(Q[0,ids[name]]),0,atol=1e-6)
    def rolled_hand(self):
        xyz,rot,contacts=self.still(3);si=self.si
        axis=self.neutral[si['RightHand']]-self.neutral[si['RightForeArm']];axis/=np.linalg.norm(axis)
        rot[:,si['RightHand']]=rotvec_matrix(axis*math.radians(60));return xyz,rot,contacts
    def testHumanoidMapNamesTheTwistNodesOrNoneShareTheRoll(self):
        xyz,rot,contacts=self.rolled_hand();Q,T,_=SomaToRig(self.rig,self.sk).bake(xyz,rot,contacts)
        humanoid=humanoid_map(self.doc);other,other_map=renamed(self.doc,humanoid)
        for doc,hum in [(self.doc,humanoid),(other,other_map)]:
            q,t,info=SomaToRig(NativeRig(doc,hum),self.sk).bake(xyz,rot,contacts)
            self.assertEqual((q.tobytes(),t.tobytes(),info['twist_nodes']),(Q.tobytes(),T.tobytes(),8))
        del other_map['extras'];rig=NativeRig(other,other_map)
        q,_,info=SomaToRig(rig,self.sk).bake(xyz,rot,contacts);self.assertEqual(info['twist_nodes'],0)
        twists=[n['index']for n in other['nodes']if 'Roll' in n['path']];self.assertEqual(len(twists),8)
        np.testing.assert_array_equal(q[:,twists],np.broadcast_to(rig.q0[twists],q[:,twists].shape))
    def testHumanoidTakeBakesOntoARenamedRigByItsHumanoidMap(self):
        path=self.root/'walk.bvh';path.write_text(cmu_bvh_text(fingers=True));take=bvh.load(path)
        take=replace(resample(take,30),fingers=resample_fingers(take,30))
        humanoid=humanoid_map(self.doc);other,other_map=renamed(self.doc,humanoid)
        Q,T,info=HumanoidToRig(self.rig,take).bake()
        self.assertEqual((info['twist_nodes'],info['finger_nodes']),(8,3))
        for doc,hum in [(self.doc,humanoid),(other,other_map)]:
            q,t,got=HumanoidToRig(NativeRig(doc,hum),take).bake()
            self.assertEqual((q.tobytes(),t.tobytes(),got),(Q.tobytes(),T.tobytes(),info))
    def testStanceAndSecondaryRolesFollowTheHumanoidMap(self):
        humanoid=humanoid_map(self.doc);other,other_map=renamed(self.doc,humanoid)
        plain,moved=stance.Rig(self.doc,humanoid),stance.Rig(other,other_map)
        self.assertEqual((moved.bones,moved.reference.tolist()),(plain.bones,plain.reference.tolist()))
        def indices(doc,roles):
            names=[n['path'].rsplit('/',1)[-1]for n in doc['nodes']];body,kinds,fingers=roles
            return ([names.index(n)for n in body],{names.index(n):k for n,k in kinds.items()},
                    {side:sorted(names.index(n)for n in fingers[side])for side in 'LR'})
        roles=indices(self.doc,secondary_fit.roles(self.doc,humanoid))
        self.assertEqual(indices(other,secondary_fit.roles(other,other_map)),roles)
        self.assertEqual((len(roles[0]),list(roles[1].values()).count('twist'),len(roles[2]['L'])),(21,8,15))
        rules=lambda doc,hum:[(k,v[3])for k,v in secondary_fit.twist_rules(doc,hum).items()]
        self.assertEqual(len(rules(self.doc,humanoid)),8)
        self.assertEqual([share for _,share in rules(other,other_map)],[share for _,share in rules(self.doc,humanoid)])
    def testTheRigProfilePelvisLeadsTheSecondaryBodyBones(self):
        humanoid=humanoid_map(self.doc);other,other_map=renamed(self.doc,humanoid)
        for path in ['Armature/Rig_Spine','Rig_Spine']:
            self.assertEqual(secondary_fit.roles(other,other_map,path)[0][:2],['Rig_Spine','Rig_Spine'])
        for path in ['Nowhere','Spine']:
            with self.assertRaisesRegex(ValueError,'pelvis_node_missing_or_ambiguous'):secondary_fit.roles(other,other_map,path)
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
        Q,_,info=convert.bake(*self.bent_forearm(lambda f:20+f,([16,17,18],163)))
        self.assertLess(steps(Q[:,forearm]).max(),30)
        keep=[f for f in range(30)if f not in(16,17,18)]
        self.assertLess(rotation_angles(Q[keep],clean[keep]).max(),.1)
        self.assertEqual(info['despiked_frames'],5)
    def testASmoothLargeMotionIsNotDespiked(self):
        convert=SomaToRig(self.rig,self.sk);forearm=self.rig.ids['Bip001_R_Forearm']
        Q,_,info=convert.bake(*self.bent_forearm(lambda f:20*f))
        np.testing.assert_allclose(steps(Q[:,forearm]),20,atol=1e-6);self.assertEqual(info['despiked_frames'],0)
    def testContactIntervalLocksTheSlidingAnkle(self):
        frames=16;xyz,rot,contacts=self.still(frames);si=self.si
        xyz+=np.arange(frames)[:,None,None]*np.array([0,0,.01])
        # A bent left knee keeps the locked ankle within reach while the hips slide 15 cm.
        rot[:,si['LeftLeg']]=rotvec_matrix([math.radians(30),0,0]);rot[:,si['LeftShin']]=rotvec_matrix([-math.radians(30),0,0])
        contacts[3:13,0]=True
        convert=SomaToRig(self.rig,self.sk);foot=self.rig.ids['Bip001_L_Foot']
        Q,T,info=convert.bake(xyz,rot,contacts,foot_lock=False)
        ankle=np.array([self.rig.fk(Q[f],T[f])[foot,:3,3]for f in range(frames)])
        self.assertAlmostEqual(np.linalg.norm(ankle[12]-ankle[3]),.09,places=6)
        Q,T,info=convert.bake(xyz,rot,contacts)
        ankle=np.array([self.rig.fk(Q[f],T[f])[foot,:3,3]for f in range(frames)])
        self.assertLess(np.max(np.linalg.norm(ankle[3:13]-ankle[3],axis=1)),1e-3)
        self.assertEqual(info['contact_intervals'],dict(L=1,R=0));self.assertEqual(info['solve_limb_overshoot_max_m'],0)
        self.assertAlmostEqual(info['contact_ankle_speed_cm_s']['before_lock']['median'],30,places=2)
        self.assertLess(info['contact_ankle_speed_cm_s']['after_lock']['p95'],3)
    def testSolveLimbFramesMatchesSolveLimbOnEachFrame(self):
        rig=self.rig;F=6;rng=np.random.default_rng(7)
        Q=np.repeat(rig.q0[None],F,0);T=np.repeat(rig.t0[None],F,0)
        for name in ('Bip001_L_Thigh','Bip001_L_Calf','Bip001_L_Foot','Bip001_Spine'):
            j=rig.ids[name];Q[:,j]=rotation.compose(rotation.from_rotvec(rng.normal(0,.3,(F,3))),Q[:,j])
        chain=tuple(rig.ids[f'Bip001_L_{n}']for n in ('Thigh','Calf','Foot'))
        p=rig.fk(Q,T,chain)[:,chain[0],:3,3];frames=np.array([0,2,3,4,5])
        # Frame 0 within reach; 2 beyond it; 3 and 4 with the hint along the reach (the fallback poles off z and x).
        offsets=np.array([[.05,-.4,.1],[0,-5,1],[.1,-.3,0],[0,.1,.35],[-.1,-.5,.05]])
        targets=p[frames]+offsets;hints=rng.normal(0,1,(5,3));hints[2]=2*offsets[2];hints[3]=-offsets[3]
        endR=rotation.as_matrix(rotation.from_rotvec(rng.normal(0,.5,(5,3))))
        for kwargs in (dict(endR=endR,hints=hints),dict()):
            each=Q.copy();expected=0
            for k,f in enumerate(frames):
                expected=max(expected,rig.solve_limb(each[f],T[f],chain,targets[k],endR=kwargs.get('endR',[None]*5)[k],
                                                     hint=kwargs.get('hints',[None]*5)[k]))
            batch=Q.copy();got=rig.solve_limb_frames(batch,T,chain,targets,frames=frames,**kwargs)
            np.testing.assert_allclose(batch,each,atol=1e-6);np.testing.assert_array_equal(batch[1],Q[1])
            self.assertGreater(expected,4);self.assertAlmostEqual(got,expected,places=9)
    def testSpreadTwistsOverFramesMatchesEachFrame(self):
        convert=SomaToRig(self.rig,self.sk);F=5;rng=np.random.default_rng(3)
        Q=np.repeat(self.rig.q0[None],F,0)
        for side in 'LR':
            for n in ('UpperArm','Forearm','Hand'):
                j=self.rig.ids[f'Bip001_{side}_{n}'];Q[:,j]=rotation.compose(rotation.from_rotvec(rng.normal(0,.6,(F,3))),Q[:,j])
        before=Q.copy();each=Q.copy()
        for f in range(F):convert.spread_twists(each[f])
        convert.spread_twists(Q);np.testing.assert_allclose(Q,each,atol=1e-9)
        self.assertGreater(np.abs(Q-before).max(),.01)
    def testReferencePoseHipsTakeTheSourceHipsRotation(self):
        doc=twisted_rig()
        # The thighs on the hips' lateral axis, as on the game rigs, so pitching the hips leaves the legs in place.
        for node in doc['nodes']:
            if node['path'] in ('Bip001_L_Thigh','Bip001_R_Thigh'):node['position'][1:]=[0,0]
        rig=NativeRig(doc,humanoid_map(doc));sk=soma_skeleton(rig);neutral=np.array(sk['neutral_joints']);si=self.si;ids=rig.ids
        plain=SomaToRig(rig,sk);names={j:n for n,j in ids.items()}
        stand=dict(skeleton=sk,body_basis=plain.ret.sb.tolist(),rotations={n:np.eye(3).tolist()for n in SOMA})
        reference=dict(clip='idle',rotations={names[j]:rig.restR[j].tolist()for j in plain.ret.mapping})
        convert=SomaToRig(rig,sk,stand,reference);ret=convert.ret;self.assertEqual(convert.calibration,'reference-pose')
        # The spine bends forward to 40 degrees over the clip; the hips and legs stay still.
        up=neutral[si['Neck1']]-neutral[si['Hips']];forward=neutral[si['LeftToeBase']]-neutral[si['LeftFoot']];forward[1]=0
        axis=np.cross(up,forward);axis/=np.linalg.norm(axis);frames=5
        rot=np.broadcast_to(np.eye(3),(frames,30,3,3)).copy()
        for f in range(frames):rot[f,1:22]=rotvec_matrix(axis*math.radians(10*f))
        xyz=np.zeros((frames,30,3));xyz[:,0]=neutral[0]
        for k in range(1,30):p=PARENTS[k];xyz[:,k]=xyz[:,p]+rot[:,p]@(neutral[k]-neutral[p])
        world=ret.frames(xyz,rot,xyz[0,0])[2]
        ret.hips_from_rotation=False;basis=ret.frames(xyz,rot,xyz[0,0])[2]
        unscaled=lambda w:w[...,:3,:3]/np.linalg.norm(w[...,:3,:3],axis=-2,keepdims=True)
        between=lambda a,b:np.degrees(np.arccos(np.clip((np.einsum('...ij,...ij->...',a,b)-1)/2,-1,1)))
        hips=rig.hips;expected=ret.C@rot[:,0]@ret.C.T@ret.cal[hips]
        self.assertLess(between(unscaled(world[:,hips]),expected).max(),.01)
        self.assertGreater(between(unscaled(basis[:,hips]),expected).max(),10)
        for name in ('Bip001_Spine2','Bip001_Neck'):
            np.testing.assert_allclose(unscaled(world[:,ids[name]]),unscaled(basis[:,ids[name]]),atol=1e-6)
        for name in ('Bip001_L_Foot','Bip001_R_Foot','Bip001'):
            np.testing.assert_allclose(world[:,ids[name],:3,3],basis[:,ids[name],:3,3],atol=1e-6)
        self.assertEqual((SomaToRig(rig,sk,stand,reference).ret.hips_from_rotation,plain.ret.hips_from_rotation),(True,False))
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
    def testAnimeStylePostProcessingFixesNeckSlouchAndPreservesEndpointsAndExcludedArm(self):
        from agentic_complex_build import style_retarget
        from agentic_complex_build.mmd import rotation
        rig = self.rig
        ids = rig.humanoid
        F = 9
        Q = np.broadcast_to(rig.q0, (F, rig.N, 4)).copy()
        T = np.broadcast_to(rig.t0, (F, rig.N, 3)).copy()
        # Induce a 30-degree forward neck slouch in RH coordinates (about -lat axis).
        world0 = rig.fk(Q, T)
        lat, _, _ = style_retarget.hip_frame(rig, world0)
        fwd = np.cross(np.array([0.0, 1.0, 0.0]), lat)
        fwd /= np.linalg.norm(fwd, axis=-1, keepdims=True)
        neck_j, head_j = ids['neck'], ids['head']
        parent_n = rig.parent[neck_j]
        for f in range(F):
            delta = rotation.as_matrix(rotation.from_rotvec(-lat[f] * math.radians(30.0)))
            P = style_retarget.world_rotations(world0[f, parent_n]) if parent_n >= 0 else np.eye(3)
            Q[f, neck_j] = rotation.from_matrix(P.T @ delta @ P @ rotation.as_matrix(Q[f, neck_j]))

        def neck_pitch_deg(q_arr):
            w = rig.fk(q_arr, T)
            v = w[:, head_j, :3, 3] - w[:, neck_j, :3, 3]
            return float(np.median(np.degrees(np.arctan2((v * fwd).sum(-1), v[:, 1]))))

        before = neck_pitch_deg(Q)
        Q_guarded = style_retarget.upright_neck_guard(rig, Q, T)
        after = neck_pitch_deg(Q_guarded)
        self.assertGreater(before, 25.0)
        self.assertLess(after, before - 8.0)

        # Add high-frequency jitter to both arms; polish excluding 'right' must keep right arm & endpoints exact.
        Q_jit = Q_guarded.copy()
        for side in ('left', 'right'):
            j = ids[side + 'UpperArm']
            for f in range(1, F - 1):
                sign = 1.0 if f % 2 else -1.0
                Q_jit[f, j] = rotation.compose(rotation.from_rotvec(np.array([0.0, 0.0, 0.15 * sign])), Q_jit[f, j])
        Q_pol = style_retarget.anime_upper_polish(rig, Q_jit, exclude_side='right')
        np.testing.assert_allclose(Q_pol[0], Q_jit[0], atol=1e-6)
        np.testing.assert_allclose(Q_pol[-1], Q_jit[-1], atol=1e-6)
        np.testing.assert_allclose(Q_pol[:, ids['rightUpperArm']], Q_jit[:, ids['rightUpperArm']], atol=1e-6)
        # Left upper arm jitter must drop.
        l_before = float(np.mean(np.linalg.norm(np.diff(Q_jit[:, ids['leftUpperArm']], axis=0), axis=-1)))
        l_after = float(np.mean(np.linalg.norm(np.diff(Q_pol[:, ids['leftUpperArm']], axis=0), axis=-1)))
        self.assertLess(l_after, l_before)


if __name__=='__main__':unittest.main()
