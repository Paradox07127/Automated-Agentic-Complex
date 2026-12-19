"""Authored fixtures only: a SOMA-30 skeleton laid on the authored rig, synthetic Kimodo outputs, no model or game assets."""
from dataclasses import replace
import json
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
from agentic_complex_build import keys_v2,secondary_fit,stance
from agentic_complex_build.import_generated import SomaToRig,hinge
from agentic_complex_build.live_motion import LiveRetarget, window_seated_fraction
from agentic_complex_build.mmd import rotation
from agentic_complex_build.mmd.native_rig import NativeRig
from agentic_complex_build.mmd.rig_math import bone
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
    def testASecondaryFitLeavesOutTimeWindowsOfAnInstalledPackage(self):
        """A window still names its source_time_range where the package keeps no curve_provenance."""
        root=self.root/'package';put=lambda name,doc:((root/name).parent.mkdir(parents=True,exist_ok=True),
                                                      (root/name).write_text(json.dumps(doc),encoding='utf-8'))
        put('presentation.json',dict(animation=dict(data=[dict(file='animation/humanoid.json')])))
        put('animation/humanoid.json',humanoid_map(self.doc));put('actor/rig.json',self.doc)
        names=['own%d'%k for k in range(5)]+['window'];rows=[]
        for name in names:
            (root/'actor').joinpath(name+'.keys').write_bytes(keys_v2.MAGIC1)
            clip=dict(name=name,length=1.0,keys=dict(file='actor/'+name+'.keys'),curves=[])
            if name=='window':clip.update(source_clip_name='own0',source_time_range=[0,.5])
            put('actor/'+name+'.json',clip);rows.append(dict(name=name,file='actor/'+name+'.json'))
        put('actor/manifest.json',dict(rig=dict(file='actor/rig.json'),clips=rows))
        data=secondary_fit.dataset(root)
        self.assertEqual((data['clip_names'],data['skipped']),(names[:5],{'immutable-source-time-window':['window']}))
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
    def testSecondaryBonesMoveContinuouslyWithTheirInputs(self):
        model=secondary_fit.fit_data(self.secondary_data());j=self.rig.ids['Bip001_R_ForeTwist']
        # A path in and far out of the training inputs, 0.003 rad or less per frame.
        s=np.linspace(0,2*np.pi,4000)
        q,t=secondary_fit.apply(model,self.doc,*self.forearm_pose(np.stack([1.5*np.sin(s),1.5*np.cos(s),.5*s-1],1)))
        self.assertLess(np.linalg.norm(np.diff(t[:,j],axis=0),axis=1).max(),1e-3)
        self.assertLess(steps(q[:,j]).max(),.5)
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
        self.assertLessEqual(max(rows),256)
        parts=[secondary_fit.apply(model,self.doc,q_in[a:b],t_in[a:b])for a,b in [(0,300),(300,1000)]]
        np.testing.assert_allclose(q,np.concatenate([p[0]for p in parts]),rtol=0,atol=1e-12)
        np.testing.assert_allclose(t,np.concatenate([p[1]for p in parts]),rtol=0,atol=1e-12)
    def testSecondaryBonesReturnToTheirStartPoseAfterTheirDriverTurnsAFullTurn(self):
        model=secondary_fit.fit_data(self.secondary_data());j=self.rig.ids['Bip001_R_ForeTwist']
        # The forearm windmills once about its training direction, 1 degree per frame, back to rest.
        angle=np.radians(np.arange(361.))
        q,t=secondary_fit.apply(model,self.doc,*self.forearm_pose(np.outer(angle,[1,1,0])/math.sqrt(2)))
        np.testing.assert_allclose(t[-1,j],t[0,j],rtol=0,atol=1e-6)
        self.assertLess(rotation_angles(q[-1,j],q[0,j]),1e-3)
    def testSecondaryBonesCrossFromOneSideToTheOtherAsTheirDriverTurnsThroughAHalfTurn(self):
        # Samples of the forearm turned up to 2.6 rad either way about x; the twist bone turns 0.4 times that about z, so
        # its poses at the two ends lie 119 degrees apart.
        theta=np.linspace(-2.6,2.6,261);x=np.stack([theta,0*theta,0*theta],1)
        turn=secondary_fit.qexp(np.stack([0*theta,0*theta,.4*theta],1))[:,None]
        model=dict(groups=[dict(drivers=['Bip001_R_Forearm'],bones=['Bip001_R_ForeTwist'],x=x,low=x.min(0),high=x.max(0),
                                t=np.zeros((len(x),1,3)),r=turn)],fingers=dict(default={}))
        j=self.rig.ids['Bip001_R_ForeTwist'];rest=np.array(self.doc['nodes'][j]['rotation'],float)
        # The forearm turns from 2 to 4.4 rad about x, 0.01 rad per frame: past the half turn it is 1.88 rad about -x.
        angle=np.arange(2,4.4001,.01)
        q,_=secondary_fit.apply(model,self.doc,*self.forearm_pose(np.outer(angle,[1,0,0])))
        ends=rotation_angles(turn[0,0],turn[-1,0])
        self.assertLess(steps(q[:,j]).max(),ends/4)
        want=secondary_fit.qmul(rest,secondary_fit.qexp(np.array([0,0,.4*(angle[-1]-2*np.pi)])))
        self.assertLess(rotation_angles(q[-1,j],want),1)
    def testTurnsAroundAHalfTurnBlendToAHalfTurn(self):
        # 179 and 181 degrees about x; stored with w >= 0 they point opposite ways and an unaligned mean cancels to rest.
        half=np.radians([179,181])/2
        r=np.stack([np.sin(half),0*half,0*half,np.cos(half)],1)
        r=np.where(r[:,3:]<0,-r,r)[:,None]
        _,turn=secondary_fit._blend(np.array([[.5,.5],[.9,.1]]),np.zeros((2,1,3)),r)
        self.assertLess(rotation_angles(turn[:,0],np.array([1.,0,0,0])).max(),1.5)
    def testABatchOfCurvesSamplesAsEachCurveAlone(self):
        """sample_clip agrees with evaluate_curve on each curve: hermite, stepped, single-key, looping and ping-pong."""
        rows=[]
        def curve(node,attribute,component,t,v,pre=8,post=8,tangent=None):
            keys=np.zeros(len(t),keys_v2.KEY);keys['t'],keys['v']=t,v
            if len(t)>1:
                s=np.diff(v)/np.diff(t) if tangent is None else np.full(len(t)-1,tangent)
                keys['i'][1:],keys['o'][:-1]=s,s
            rows.append((dict(node=node,attribute=attribute,component=component,count=len(t),stride=28,pre_wrap=pre,post_wrap=post),keys))
        curve(0,'position',0,[0,.4,1],[0,1,-.5]);curve(0,'position',2,[.25],[.3])
        curve(1,'rotation',0,[0,.5,1],[.1,.3,.2],2,2);curve(1,'rotation',3,[0,1],[1,.9],4,4)
        curve(1,'position',1,[.1,.6,.9],[0,2,1],tangent=np.inf);curve(2,'scale',0,[0,1],[1,2])
        offset=8
        for c,keys in rows:c['offset']=offset;offset+=28*len(keys)
        (self.root/'batch.keys').write_bytes(keys_v2.MAGIC1+b''.join(keys.tobytes()for _,keys in rows))
        rest=np.tile([0.,0,0,0,0,0,1,1,1,1],(3,1));times=np.linspace(-1.3,2.7,77);nodes=[1,0]
        got=secondary_fit.sample_clip(self.root,dict(keys=dict(file='batch.keys'),curves=[c for c,_ in rows]),rest,times,nodes)
        want=np.repeat(rest[None,nodes],len(times),0)
        for c,keys in rows:
            if c['node']in nodes:
                want[:,nodes.index(c['node']),dict(position=0,rotation=3,scale=7)[c['attribute']]+c['component']]=\
                    secondary_fit.evaluate_curve(keys,c['pre_wrap'],c['post_wrap'],times)
        want[...,3:7]/=np.linalg.norm(want[...,3:7],axis=-1,keepdims=True)
        np.testing.assert_allclose(got,want,rtol=0,atol=1e-9)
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
        # The right hand rolls 20 degrees a frame about the forearm.
        xyz,rot,contacts=self.still(30);si=self.si;hand=self.rig.ids['Bip001_R_Hand']
        axis=self.neutral[si['RightHand']]-self.neutral[si['RightForeArm']];axis/=np.linalg.norm(axis)
        for name in ['RightHand','RightHandThumbEnd','RightHandMiddleEnd']:rot[:,si[name]]=[rotvec_matrix(axis*math.radians(20*f))for f in range(30)]
        Q,_,info=SomaToRig(self.rig,self.sk).bake(xyz,rot,contacts)
        np.testing.assert_allclose(steps(Q[:,hand]),20,atol=1e-6);self.assertEqual(info['despiked_frames'],0)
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
    def testAnElbowSwivellingIntoTheSwivelBackWindowTurnsTheArmSmoothly(self):
        # A 90 degree source bend whose hinge turns about the upper arm from 160 to 110 degrees off the rig's hinge,
        # 5 degrees a frame: the swivel back's share rises from 0 to 1 within those frames.
        frames=30;xyz,rot,contacts=self.still(frames);si=self.si;ids=self.rig.ids
        u=self.neutral[si['RightForeArm']]-self.neutral[si['RightArm']];u/=np.linalg.norm(u);h=self.hinge_axis('RightArm','RightForeArm',False)
        roll=np.radians(np.clip(160-5*(np.arange(frames)-10),110,160))
        for f in range(frames):
            R=rotvec_matrix(u*roll[f])@rotvec_matrix(h*math.radians(90))
            for name in ['RightForeArm','RightHand','RightHandThumbEnd','RightHandMiddleEnd']:rot[f,si[name]]=R
        Q,_,_=SomaToRig(self.rig,self.sk).bake(xyz,rot,contacts)
        for name in ['Bip001_R_UpperArm','Bip001_R_Hand']:self.assertLess(steps(Q[:,ids[name]]).max(),20,name)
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
    def testAHingeWithinFiveDegreesOfALocalAxisIsThatAxis(self):
        # An arm hanging down -y with its forearm bent 30 degrees toward forward +z: the geometric hinge is -x.
        rest=np.repeat(np.eye(4)[None],3,0);rest[:,:3,3]=[[0,1,0],[0,.5,0],[0,.5-.5*math.cos(math.radians(30)),.5*math.sin(math.radians(30))]]
        for degrees,want in [(3,[-1,0,0]),(10,rotvec_matrix([0,math.radians(-10),0])@[-1,0,0])]:
            restR=np.repeat(np.eye(3)[None],3,0);restR[1]=rotvec_matrix([0,math.radians(degrees),0])
            axis,bend,(c0,c1)=hinge(SimpleNamespace(rest=rest,restR=restR),(0,1,2),np.array([0,0,1.]),False)
            np.testing.assert_allclose(axis,want,atol=1e-12)
            self.assertAlmostEqual(c0+c1*math.cos(bend),math.cos(math.radians(30)),places=12)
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
    def testGroundBakeKeepsTheSourceFootHeightsWhenFrameZeroIsRaised(self):
        frames=6;xyz,rot,contacts=self.still(frames)
        xyz[:,:,1]-=self.neutral[self.sk['foot_indices'],1].min();xyz[0,:,1]+=.3
        convert=SomaToRig(self.rig,self.sk);feet=[self.rig.ids['Bip001_L_Foot'],self.rig.ids['Bip001_R_Foot']]
        rest=self.rig.rest[feet,1,3];lift=.3*convert.ret.scale
        ankles=lambda **k:(lambda Q,T,_:self.rig.fk(Q,T,feet)[:,feet,1,3])(*convert.bake(xyz,rot,contacts,**k))
        np.testing.assert_allclose(ankles(ground=True),rest+np.array([lift]+[0]*(frames-1))[:,None],atol=1e-6)
        np.testing.assert_allclose(ankles(),rest-np.array([0]+[lift]*(frames-1))[:,None],atol=1e-6)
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
    def testAToeLiftedOneMillimetreMovesTheKneeAboutAsLittle(self):
        frames=5;xyz,rot,contacts=self.still(frames);si=self.si;xyz[:,:,1]-=self.neutral[self.sk['foot_indices'],1].min()
        # A bent left knee turned out 30 degrees from the toes holds the rig's toe above its rest height, so the ground leaves
        # it until the source asks for more.
        out=rotvec_matrix([0,math.radians(30),0])
        rot[:,si['LeftLeg']]=out@rotvec_matrix([-math.radians(30),0,0]);rot[:,si['LeftShin']]=out@rotvec_matrix([math.radians(30),0,0])
        convert=SomaToRig(self.rig,self.sk);knee,ankle,toe=(self.rig.ids[n]for n in('Bip001_L_Calf','Bip001_L_Foot','Bip001_L_Toe0'))
        world=lambda:(lambda Q,T,_:self.rig.fk(Q,T,[knee,ankle,toe]))(*convert.bake(xyz,rot,contacts,ground=True))
        before=world();self.assertGreater(before[:,toe,1,3].min()-self.rig.rest[toe,1,3],.01)
        # In frame 2 the source's toe asks for the rig's toe 1 mm higher.
        xyz[2,si['LeftToeBase'],1]+=(before[2,toe,1,3]-self.rig.rest[toe,1,3]+.001)/convert.ret.scale
        after=world();lift=np.array([0,0,.001,0,0])
        np.testing.assert_allclose(after[:,toe,1,3]-before[:,toe,1,3],lift,atol=1e-6)
        np.testing.assert_allclose(after[:,ankle,:3,3]-before[:,ankle,:3,3],lift[:,None]*[0,1,0],atol=1e-6)
        np.testing.assert_allclose(self.rig.rotations(after[:,ankle]),self.rig.rotations(before[:,ankle]),atol=1e-6)
        self.assertLess(np.linalg.norm(after[:,knee,:3,3]-before[:,knee,:3,3],axis=-1).max(),.002)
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
    def testAClipNamesTheModelTheServiceReported(self):
        ret=LiveRetarget.__new__(LiveRetarget)
        ret.rig_doc,ret.rig,ret.rig_package,ret.sk=self.doc,self.rig,'pkg@1.0.0',self.sk
        ret.convert=SomaToRig(self.rig,self.sk);ret.secondary={'groups':[],'envelope':{},'fingers':{'default':{}}};ret.secondary_sha256=ret.skeleton_sha256='0'*64
        ret.stand_pose=ret.seat_offset=None
        xyz,rot,contacts=self.still(16);h=self.hinge_axis('LeftArm','LeftForeArm',False)
        for name in ('LeftForeArm','LeftHand','LeftHandThumbEnd','LeftHandMiddleEnd'):rot[:,self.si[name]]=[rotvec_matrix(h*.05*f)for f in range(16)]
        meta,_,_=ret.clip(self.npz('wave',xyz,rot,contacts).read_bytes(),'gm-0000000000000001',model='ARDY-test')
        self.assertEqual(meta['curve_provenance']['model'],'ARDY-test')
        quality=meta['curve_provenance']['quality']
        self.assertEqual((quality['skin_offset_ratio'],quality['skin_node']),(0,'Bip001_L_Forearm'))
        self.assertGreater(quality['skin_step_deg'],0)
    def testUprightNeckGuardFixesNeckSlouch(self):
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

    def spread(self,stance):
        """Unity local TRS rows of the rig at rest with the ankles moved apart along the hip axis to stance hip widths."""
        rig=self.rig;W=rig.rest;rows=np.array([n['position']+n['rotation']+n['scale']for n in self.doc['nodes']],float)
        hl,hr=(W[rig.humanoid[k],:3,3]for k in('leftUpperLeg','rightUpperLeg'));lat=hr-hl;lat[1]=0;lat/=np.linalg.norm(lat)
        feet=[rig.humanoid[bone(side,'Foot')]for side in 'LR'];shift=(stance*np.linalg.norm(hr-hl)-(W[feet[1],:3,3]-W[feet[0],:3,3])@lat)/2
        for j,sign in zip(feet,(-1,1)):
            p=rig.parent[j];rows[j,:3]=np.linalg.solve(W[p,:3,:3],W[j,:3,3]+sign*shift*lat-W[p,:3,3])*[-1,1,1]
        return rows
    def idle_package(self,name,bases,clips):
        """A package stub on this rig declaring idle_bases bases, its archive the still clips {name: (first frame's ankle
        spread over hip width, the other frames')}, with the rig, humanoid, body roles and clip sampling patched in."""
        from agentic_complex_build import style_retarget
        root=self.root/name;(root/'animation').mkdir(parents=True)
        (root/'animation/motion-bindings.json').write_text(json.dumps(dict(idle_bases=bases)),encoding='utf-8')
        for clip,stances in clips.items():(root/(clip+'.json')).write_text(json.dumps(dict(length=1.0,stance=stances)),encoding='utf-8')
        (root/'archive.json').write_text(json.dumps(dict(clips=[dict(name=c,file=c+'.json')for c in clips])),encoding='utf-8')
        def sample(root,clip,rest,times,nodes):
            first,other=clip['stance'];return np.array([self.spread(first if k==0 else other)for k in range(len(times))])
        for target,attr,value in [(style_retarget,'package_rig',lambda p:(self.doc,'pkg@1.0.0')),
                                  (style_retarget,'package_humanoid',lambda p:humanoid_map(self.doc)),
                                  (secondary_fit,'pack_pelvis',lambda p:None),(secondary_fit,'roles',lambda *a:([],{},{})),
                                  (secondary_fit,'sample_clip',sample)]:
            patch=mock.patch.object(target,attr,value);patch.start();self.addCleanup(patch.stop)
        return SimpleNamespace(root=root,resolve=lambda p:root/p,native_entry=dict(actor_archive='archive.json',presentation='presentation.json'))
    def testRigReferenceFallsBackToTheDialogIdleThenTheTalkingHandsIdlesFirstFrame(self):
        from agentic_complex_build import style_retarget
        bases=['ch_ui_overview_loop','ch_ui_relax_loop']
        # Both idle bases outside the stance window; the talking-hands idle comes first in the archive but ranks last.
        clips={'ch_ui_overview_loop':(.5,.5),'ch_ui_relax_loop':(2.5,2.5),'ch_dialog_virtual_single_idle_talkhands':(1.5,1.5),
               'ch_dialog_state_idle_loop':(1.6,1.6)}
        self.assertEqual(style_retarget.rig_reference(self.idle_package('dialog',bases,clips))['clip'],'ch_dialog_state_idle_loop')
        # An idle base in the window still wins over the fallbacks.
        clips['ch_ui_relax_loop']=(1.8,1.8)
        self.assertEqual(style_retarget.rig_reference(self.idle_package('base',bases,clips))['clip'],'ch_ui_relax_loop')
        # Without a dialog idle only the talking-hands idle's first frame counts: its gesturing frames are out of the window.
        clips={'ch_ui_overview_loop':(.5,.5),'ch_ui_relax_loop':(2.5,2.5),'ch_dialog_virtual_single_idle_talkhands':(1.5,3.0)}
        self.assertEqual(style_retarget.rig_reference(self.idle_package('talk',bases,clips))['clip'],'ch_dialog_virtual_single_idle_talkhands')
        clips['ch_dialog_virtual_single_idle_talkhands']=(3.0,1.5)
        self.assertIsNone(style_retarget.rig_reference(self.idle_package('none',bases,clips)))
    def testReferenceCacheIsWrittenOnceAndReplacesTheCharactersOlderOnes(self):
        from agentic_complex_build import style_retarget
        cache=self.root/'cache';cache.mkdir()
        package=SimpleNamespace(id='ch',key_text='ch@1.0.0#0',path=self.root/'ch-abc.pack')
        stem=secondary_fit.cache_stem(package)
        # A null cached under the earlier rule's name, for this build and an older one, must not stand in for the new rule.
        stale=[cache/(stem+'.reference.json'),cache/'ch@0.9.0+0+old.reference.json',cache/'ch@0.9.0+0+old.reference-v2.json']
        kept=[cache/'other@1.0.0+0+x.reference.json',cache/'ch@1.0.0+0+abc.secondary-v2.npz']
        for path in stale+kept:path.write_text('null',encoding='utf-8')
        calls=[]
        with mock.patch.object(style_retarget,'rig_reference',lambda p:calls.append(p) or dict(clip='ch_dialog_state_idle_loop',rotations={})):
            first=style_retarget.load_reference(package,cache);again=style_retarget.load_reference(package,cache)
        self.assertEqual((first['clip'],again,len(calls)),('ch_dialog_state_idle_loop',first,1))
        self.assertEqual([p.exists()for p in stale+kept],[False,False,False,True,True])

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
    def bowed(self,S,shape,Q,T,name,degrees):
        """Q with node name pitched forward by degrees*sin over the clip, the peak at the middle frame."""
        lat=shape.axes(shape.world(Q,T)[0])[0];angle=np.radians(degrees)*np.sin(np.linspace(0,np.pi,len(Q)))
        return self.turned(S,shape,Q,T,name,-lat*angle[:,None])
    def testTorsoLimitScalesADeepBowUnderFortyTwoDegreesAndKeepsAShallowOne(self):
        S,Q,T,shape=self.shaping();ids=self.rig.humanoid
        pitch=lambda q:shape.pitch(shape.world(q,T)[0])-shape.stand_pitch
        feet=lambda q:shape.world(q,T)[0][:,[ids['leftFoot'],ids['rightFoot']],:3,3]
        deep=self.bowed(S,shape,self.bowed(S,shape,Q,T,'hips',50),T,'spine',45)
        self.assertGreater(pitch(deep).max(),85)
        out=S._torso_limit(shape,deep,T,30)
        self.assertLessEqual(pitch(out).max(),42);self.assertGreater(pitch(out).max(),30)
        self.assertLessEqual(abs(int(np.argmax(pitch(out)))-int(np.argmax(pitch(deep)))),1)
        # The hips' share of the reduction re-solves the legs onto the same ankles.
        self.assertLess(np.abs(feet(out)-feet(deep)).max(),1e-3)
        shallow=self.bowed(S,shape,Q,T,'spine',20)
        self.assertLess(pitch(shallow).max(),25)
        np.testing.assert_array_equal(S._torso_limit(shape,shallow,T,30),shallow)
    def arm_angles(self,shape,Q,T,side):
        """(elevation from hanging, elbow flexion) in degrees per frame of side's arm."""
        W=shape.world(Q,T)[0];_,ua,la,ha,_=shape.arms[side];s,e,h=(W[:,j,:3,3]for j in (ua,la,ha))
        a=(e-s)/np.linalg.norm(e-s,axis=-1,keepdims=True);b=(h-e)/np.linalg.norm(h-e,axis=-1,keepdims=True)
        return np.degrees(np.arccos(np.clip(-a[:,1],-1,1))),np.degrees(np.arccos(np.clip((a*b).sum(-1),-1,1)))
    def aimed(self,S,shape,Q,T,side,direction):
        """Q with side's upper arm swung so it points along direction (world, every frame)."""
        W=shape.world(Q,T)[0];_,ua,la,_,_=shape.arms[side];now=W[:,la,:3,3]-W[:,ua,:3,3]
        now/=np.linalg.norm(now,axis=-1,keepdims=True);want=np.broadcast_to(np.asarray(direction,float)/np.linalg.norm(direction),now.shape)
        axis=np.cross(now,want);angle=np.arctan2(np.linalg.norm(axis,axis=-1),(now*want).sum(-1))
        return self.turned(S,shape,Q,T,bone(side,'UpperArm'),axis/np.maximum(np.linalg.norm(axis,axis=-1,keepdims=True),1e-12)*angle[:,None])
    def testElbowRuleBendsAStraightRaisedArmAndLeavesAHangingArm(self):
        S,Q,T,shape=self.shaping()
        fwd=shape.axes(shape.world(Q,T)[0])[1][0]
        Q=self.aimed(S,shape,self.aimed(S,shape,Q,T,'L',fwd),T,'R',[0,-1,0])
        elev,flex=self.arm_angles(shape,Q,T,'L');self.assertGreater(elev.min(),85);self.assertLess(flex.max(),5)
        self.assertLess(self.arm_angles(shape,Q,T,'R')[0].max(),1)
        out=S._raised_elbows(shape,Q.copy(),T,30)
        self.assertGreater(self.arm_angles(shape,out,T,'L')[1].min(),35)
        right=[self.rig.humanoid[bone('R',n)]for n in ('Shoulder','UpperArm','LowerArm','Hand')]
        np.testing.assert_array_equal(out[:,right],Q[:,right])
    def testEndsEaseToTheStandPoseAndAHeldLowEndStays(self):
        S,Q,T,shape=self.shaping();ids=self.rig.humanoid;rng=np.random.default_rng(5)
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
    def testArmSpeedLimitCapsAStepChange(self):
        S,Q,T,shape=self.shaping(40);j=self.rig.humanoid['leftUpperArm']
        Q[20:,j]=rotation.compose(rotation.from_rotvec([0,0,math.radians(60)]),Q[20:,j])
        out=S._arm_speed_limit(shape,Q,30)
        self.assertGreater(steps(Q[:,j]).max()*30,1700)
        self.assertLessEqual(steps(out[:,j]).max()*30,S.ARM_SPEED_CAP_DEG_S*1.01)
        np.testing.assert_array_equal(out[[0,-1]],Q[[0,-1]])
        others=[k for k in range(self.rig.N)if k!=j];np.testing.assert_array_equal(out[:,others],Q[:,others])
    def testArmSpeedLimitLeavesASlowTurnPastAHalfTurnFromItsMean(self):
        S,Q,T,shape=self.shaping(90);j=self.rig.humanoid['leftUpperArm']
        # Held for 60 frames, then 10 degrees a frame, under the cap, to 290 degrees: well past a half turn from the mean.
        angle=np.radians(np.clip(np.arange(90)-60,0,None)*10)
        Q[:,j]=rotation.compose(rotation.from_rotvec(np.outer(angle,[0,0,1])),Q[:,j])
        out=S._arm_speed_limit(shape,Q,30)
        self.assertLessEqual(steps(out[:,j]).max(),10.01)
        self.assertLess(rotation_angles(out[:,j],Q[:,j]).max(),.01)
    def testAnimeShapeArmPushedOutOfTheChestStaysUnderTheSpeedCap(self):
        S,Q,T,shape=self.shaping(60);lat,fwd=(v[0] for v in shape.axes(shape.world(Q,T)[0]))
        # From frame 30 the left arm swings across the chest with a bent elbow, deep into the chest capsule.
        angle=np.zeros(len(Q));angle[30:]=math.radians(120)
        Q=self.turned(S,shape,Q,T,'leftUpperArm',-np.outer(angle,fwd));Q=self.turned(S,shape,Q,T,'leftLowerArm',-1.5*np.outer(angle,lat))
        arms=[j for side in 'LR' for j in shape.arms[side][:4]];cap=S.ARM_SPEED_CAP_DEG_S*1.01/30
        # The swing's excursion keeps the base cap: no raise.
        self.assertLessEqual(steps(S._arm_speed_limit(shape,Q,30)[:,arms]).max(),cap)
        out=S.anime_shape(self.rig,Q,T,(self.rig.q0[None],self.rig.t0[None]),30)
        self.assertLessEqual(steps(out[:,arms]).max(),cap)
    def testAPushOutOfAHandSweptPastItsShoulderTurnsTheArmSmoothly(self):
        # The left arm folded 178 degrees, the palm at the shoulder inside the chest capsule, swept over frames 15-19 from
        # 60 degrees out and 40 down to straight ahead and 40 up: the push direction swings across the held contact.
        S,Q,T,shape=self.shaping(40);lat,fwd=(v[0] for v in shape.axes(shape.world(Q,T)[0]));up=np.array([0,1.,0]);_,ua,la,ha,_=shape.arms['L']
        yaw,pitch=(np.radians(np.interp(np.arange(len(Q)),[15,19],ends))[:,None] for ends in ((60,0),(-40,40)))
        d=(np.cos(yaw)*fwd-np.sin(yaw)*lat)*np.cos(pitch)+np.sin(pitch)*up;side=np.cross(d,up);side/=np.linalg.norm(side,axis=-1,keepdims=True)
        for name,a,b,want in [('leftUpperArm',ua,la,d),('leftLowerArm',la,ha,d*math.cos(math.radians(178))+np.cross(side,d)*math.sin(math.radians(178)))]:
            W=shape.world(Q,T)[0];now=W[:,b,:3,3]-W[:,a,:3,3];now/=np.linalg.norm(now,axis=-1,keepdims=True);axis=np.cross(now,want)
            angle=np.arctan2(np.linalg.norm(axis,axis=-1),(now*want).sum(-1))
            Q=self.turned(S,shape,Q,T,name,axis/np.maximum(np.linalg.norm(axis,axis=-1,keepdims=True),1e-12)*angle[:,None])
        out=S._arm_push_out(shape,Q.copy(),T,30)
        self.assertGreater(rotation_angles(out[:,ua],Q[:,ua]).max(),30)
        self.assertLess(steps(out[:,ua]).max(),steps(Q[:,ua]).max()+10)


if __name__=='__main__':unittest.main()
