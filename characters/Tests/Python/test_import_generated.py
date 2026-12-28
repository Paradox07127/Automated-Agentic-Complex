"""Authored fixtures only: a SOMA-30 skeleton laid on the authored rig, synthetic Kimodo outputs, no model or game assets."""
import json
import math
from pathlib import Path
import sys
import tempfile
import unittest

import numpy as np
CHARACTERS=Path(__file__).resolve().parents[2]
sys.path[:0]=[str(CHARACTERS),str(Path(__file__).resolve().parent)]
from agentic_complex_build import secondary_fit
from agentic_complex_build.import_generated import SomaToRig
from agentic_complex_build.import_vmd import encode_clip
from agentic_complex_build.style_retarget import free_arms,segment_closest
from agentic_complex_build.mmd import rotation
from agentic_complex_build.mmd.native_rig import NativeRig
from agentic_complex_build.motion_import.bake import HumanoidToRig
from agentic_complex_build.motion_import.take import CANONICAL,CANONICAL_PARENTS,MotionTake
from test_vmd_import import authored_rig,humanoid_map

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
        self.doc=twisted_rig();self.rig=NativeRig(self.doc,humanoid_map(self.doc));self.sk=soma_skeleton(self.rig)
        self.neutral=np.array(self.sk['neutral_joints']);self.si={n:i for i,n in enumerate(SOMA)}
    def still(self,frames):
        return np.repeat(self.neutral[None],frames,0),np.broadcast_to(np.eye(3),(frames,30,3,3)).copy(),np.zeros((frames,4),bool)

    def testStraightRaisedArmsAndADeepBowStayAsTheModelMadeThem(self):
        """Fails when a rule bends a straight elbow, holds the back up or eases the ends to a rest pose."""
        frames=30;xyz,rot,contacts=self.still(frames);si=self.si;convert=SomaToRig(self.rig,self.sk)
        arms={side:[si[side+n]for n in('Arm','ForeArm','Hand','HandThumbEnd','HandMiddleEnd')]for side in('Left','Right')}
        raised=rot.copy()
        for side,(_,_,hand,*_)in arms.items():
            along=self.neutral[hand]-self.neutral[arms[side][0]];angle=np.arctan2(along[0],along[1])
            raised[:,arms[side]]=rotvec_matrix([0,0,angle*.95])
        bowed=rot.copy();bowed[:,1:22]=rotvec_matrix([math.radians(67),0,0])
        for name,pose in(('raised',raised),('bow',bowed)):
            Q,T,_=convert.bake(xyz,pose,contacts);W=self.rig.fk(Q,T);at=lambda n:W[0,self.rig.humanoid[n],:3,3]
            if name=='raised':self.assertGreater(at('leftHand')[1],at('head')[1])
            else:self.assertLess(at('neck')[1]-at('hips')[1],.5*np.linalg.norm(at('neck')-at('hips')))
            self.assertLess(rotation_angles(free_arms(self.rig,Q,T,30,convert.twist),Q).max(),1e-3,name)
    def testAHandInTheThighIsTurnedOutAtTheShoulder(self):
        frames=30;xyz,rot,contacts=self.still(frames);si=self.si;convert=SomaToRig(self.rig,self.sk);ids=self.rig.humanoid
        chain=[si['Left'+n]for n in('Arm','ForeArm','Hand','HandThumbEnd','HandMiddleEnd')]
        along=self.neutral[chain[2]]-self.neutral[chain[0]];hip=self.neutral[si['LeftLeg']]-[0,.05,0]-self.neutral[chain[0]]
        axis=np.cross(along,hip);axis/=np.linalg.norm(axis);turn=math.acos(along@hip/np.linalg.norm(along)/np.linalg.norm(hip))
        rot[:,chain]=rotvec_matrix(axis*turn);Q,T,_=convert.bake(xyz,rot,contacts);out=free_arms(self.rig,Q,T,30,convert.twist)
        def gap(q):
            W=self.rig.fk(q,T)[:,:,:3,3];p=W[:,ids['leftHand']]+.5*(W[:,ids['leftMiddleProximal']]-W[:,ids['leftHand']])
            return np.linalg.norm(p-segment_closest(p,W[:,ids['leftUpperLeg']],W[:,ids['leftLowerLeg']]),axis=-1).min()
        self.assertGreater(gap(out),gap(Q)+.02)
        changed=np.flatnonzero(rotation_angles(out,Q).max(0)>1e-3);self.assertIn(ids['leftUpperArm'],changed)
        self.assertNotIn(ids['leftLowerArm'],changed)
    def testAFootHeldAheadOfAnImportedBodyKeepsTheKneeForward(self):
        """The hips move back over planted feet: the knee must not turn over to bend backward."""
        frames=30;at={n:i for i,n in enumerate(CANONICAL)};neutral=self.neutral[[self.si.get(n,self.si['Hips'])for n in CANONICAL]]
        for word in ('Left','Right'):neutral[at[word+'HandTip']]=self.neutral[self.si[word+'HandMiddleEnd']]
        rot=np.broadcast_to(np.eye(3),(frames,len(CANONICAL),3,3)).copy();rot[:,[at['LeftLeg'],at['RightLeg']]]=rotvec_matrix([-.2,0,0])
        rot[:,[at['LeftShin'],at['RightShin']]]=rotvec_matrix([.8,0,0]);xyz=np.repeat(neutral[None],frames,0)
        for j,p in enumerate(CANONICAL_PARENTS):
            if p>=0:xyz[:,j]=xyz[:,p]+np.einsum('fij,j->fi',rot[:,p],neutral[j]-neutral[p])
        xyz[:,:,2]-=np.linspace(0,.5,frames)[:,None]
        take=MotionTake('bvh','back.bvh',30,neutral,xyz,rot,contacts=np.ones((frames,2),bool))
        Q,T,_=HumanoidToRig(self.rig,take).bake();worlds=self.rig.fk(Q,T)[...,:3,3]
        for side in 'LR':
            hip,knee,ankle=(worlds[:,self.rig.ids[f'Bip001_{side}_{n}']]for n in ('Thigh','Calf','Foot'))
            np.testing.assert_allclose(ankle,ankle[:1].repeat(frames,0),atol=1e-3)
            line=(ankle-hip)/np.linalg.norm(ankle-hip,axis=1,keepdims=True);bend=knee-hip;bend-=np.sum(bend*line,1,keepdims=True)*line
            self.assertGreater(bend[:,2].min(),0)

    def secondary_data(self,clips=6,frames=40):
        """secondary_fit.dataset's document for clips of the right forearm turning by (theta, theta+e, 0), theta over [0, 1.2]
        rad and e a 0.03 rad wobble, with Bip001_R_ForeTwist moving 0.05*theta+0.5*e along x and turning theta+2e about x.
        No finger pose is fitted."""
        doc=self.doc;body,kinds,_=secondary_fit.roles(doc,humanoid_map(doc));fingers=dict(L=set(),R=set())
        names=secondary_fit.node_names(doc);nodes=[i for i,n in enumerate(names)if n in body or n in kinds]
        rest=np.array([n['position']+n['rotation']+n['scale']for n in doc['nodes']],float)[nodes]
        sub=[names[i]for i in nodes];arm,twist=sub.index('Bip001_R_Forearm'),sub.index('Bip001_R_ForeTwist')
        pose=np.repeat(rest[None],clips*frames,0)
        theta=np.tile(np.linspace(0,1.2,frames),clips);e=.03*np.sin(7*theta+np.repeat(np.arange(clips),frames))
        pose[:,arm,3:7]=secondary_fit.qmul(rest[arm,3:7],rotation.from_rotvec(np.stack([theta,theta+e,0*e],1)))
        pose[:,twist,0]+=.05*theta+.5*e
        pose[:,twist,3:7]=secondary_fit.qmul(rest[twist,3:7],rotation.from_rotvec(np.stack([theta+2*e,0*e,0*e],1)))
        return dict(rig=doc,body=body,kinds=kinds,fingers=fingers,cloth=[],names=sub,pose=pose,
                    groups=np.repeat(np.arange(clips),frames),rest=rest)
    def forearm_pose(self,rotvecs):
        """Unity local (q, t) of the rig at rest with the right forearm turned by rotvecs (F, 3) relative to rest."""
        q=np.repeat(np.array([n['rotation']for n in self.doc['nodes']],float)[None],len(rotvecs),0)
        t=np.repeat(np.array([n['position']for n in self.doc['nodes']],float)[None],len(rotvecs),0)
        j=self.rig.ids['Bip001_R_Forearm'];q[:,j]=secondary_fit.qmul(q[:,j],rotation.from_rotvec(rotvecs));return q,t
    def testSecondaryBonesStayWithinTheirTrainingPosesFarOutsideTheTrainingInputs(self):
        data=self.secondary_data();model=secondary_fit.fit_data(data);k=data['names'].index('Bip001_R_ForeTwist')
        truth=data['pose'][:,k];j=self.rig.ids['Bip001_R_ForeTwist']
        rest_q=np.array(self.doc['nodes'][j]['rotation'],float)
        # Each input lies within its own training range; together they turn the forearm 1.2 rad off its training axis.
        q,t=secondary_fit.apply(model,self.doc,*self.forearm_pose(np.array([[0,1.2,0],[1.2,0,0],[0,0,1.2],[-2,3,2.5]])))
        low,high=truth[:,:3].min(0),truth[:,:3].max(0)
        self.assertTrue(np.all((t[:,j]>=low-1e-6)&(t[:,j]<=high+1e-6)),t[:,j])
        self.assertLessEqual(rotation_angles(q[:,j],rest_q).max(),rotation_angles(truth[:,3:7],rest_q).max()+1e-4)
    def testADanceKeepsItsOwnTwistAndFingers(self):
        data=self.secondary_data();model=secondary_fit.fit_data(data);model['fingers']=dict(default={'Bip001_R_Finger1':[0,0,1,0]})
        q,t=self.forearm_pose(np.array([[.6,.6,0]]*3));twist=self.rig.ids['Bip001_R_ForeTwist'];finger=self.rig.ids['Bip001_R_Finger1']
        got,_=secondary_fit.follow(model,self.doc,q,t,own=set())
        self.assertGreater(rotation_angles(got[:,twist],q[0,twist]).min(),.2);np.testing.assert_array_equal(got[:,finger],q[:,finger])
        kept,_=secondary_fit.follow(model,self.doc,q,t,own={'Bip001_R_ForeTwist'});np.testing.assert_array_equal(kept[:,twist],q[:,twist])
    def skirted(self,holder,places,clip):
        """(model, rig document, pose, columns of the skirt's tops, how far each frame of a pose turns a node from rest, degrees)
        of the authored rig with a chain of two bones at each of places under holder, the lower one moved by the cloth solver,
        and six clips of its own that turn nodes as clip says; pose({node: rotation vectors, degrees}) is local q, t."""
        doc=authored_rig();names=secondary_fit.node_names(doc);tops=[]
        for place in places:
            for move in (0,1):
                i=len(doc['nodes']);tops+=[i]*(1-move)
                doc['nodes'].append(dict(index=i,gltf_node_index=i,parent=i-1 if move else names.index(holder),path=f'skirt_{i}',position=[0,-.2,0] if move else place,rotation=[0,0,0,1],scale=[1,1,1]))
        rest=np.array([n['rotation']for n in doc['nodes']],float);t0=np.array([n['position']for n in doc['nodes']],float)
        def pose(turns):
            frames=max(len(v)for v in turns.values());q=np.repeat(rest[None],frames,0)
            for node,degrees in turns.items():q[:,names.index(node) if isinstance(node,str) else node]=rotation.from_rotvec(np.radians(np.asarray(degrees,float)))
            return q,np.repeat(t0[None],frames,0)
        place=tempfile.TemporaryDirectory();self.addCleanup(place.cleanup);root=Path(place.name);(root/'actor/clips').mkdir(parents=True);clips=[]
        def write(name,value):(root/name).parent.mkdir(parents=True,exist_ok=True);(root/name).write_text(json.dumps(value),encoding='utf-8')
        for c in range(6):
            meta,keys=encode_clip(doc,f'own_{c}',*pose(clip(c,tops)),30,dict(kind='authored'));(root/f'actor/clips/own_{c}.keys').write_bytes(keys)
            write(f'actor/clips/own_{c}.json',dict(meta,keys=dict(file=f'actor/clips/own_{c}.keys')));clips.append(dict(name=f'own_{c}',file=f'actor/clips/own_{c}.json'))
        write('actor/rig.json',doc);write('actor/manifest.json',dict(rig=dict(file='actor/rig.json'),clips=clips));write('animation/humanoid.json',humanoid_map(authored_rig()))
        write('interaction/actor-cloth.json',dict(teams=[dict(name='skirt',enabled=True,bones=[dict(bone=f'skirt_{i+move}',attribute=('Fixed','Move')[move])for i in tops for move in (0,1)])]))
        write('presentation.json',dict(animation=dict(data=[dict(file='animation/humanoid.json')]),interaction=dict(data=[dict(file='interaction/actor-cloth.json')])))
        return secondary_fit.fit_data(secondary_fit.dataset(root)),doc,pose,tops,lambda q:rotation_angles(q,np.array([0,0,0,1.]))
    def testASkirtHeldByTheChestHangsAsInHerOwnClipsWhenADanceBends(self):
        """Three chains on the chest. In her clips the chest leans up to 40 degrees and the skirt leans half as far."""
        x=lambda degrees:np.asarray(degrees,float)[:,None]*[[1,0,0]];ramp=np.linspace(0,40,31);chest='Bip001_Spine2'
        model,doc,pose,tops,turned=self.skirted(chest,([.1,-.2,.1],[-.1,-.2,.1],[0,-.2,-.1]),
            lambda c,tops:{chest:x(ramp),**{i:x(-ramp/2)for i in tops},**{i+1:x(ramp)for i in tops}})
        q,t=pose({chest:x([0,30,70,70])});got,_=secondary_fit.follow(model,doc,q,t,own=set());at=secondary_fit.node_names(doc).index(chest)
        # The cloth solver moves the lower bones.
        np.testing.assert_array_equal(got[:,[i+1 for i in tops]],q[:,[i+1 for i in tops]])
        lean=lambda i:turned(rotation.compose(got[:,at],got[:,i]))[[0,1,3]]
        for i in tops:np.testing.assert_allclose(lean(i)[:2],[0,15],atol=1.5)
        # 70 degrees is past every clip of hers: the skirt still leans half as far as the chest, before her thighs less.
        self.assertAlmostEqual(lean(tops[2])[2],35,delta=1.5);self.assertLess(lean(tops[0])[2],30)
        # Live mocap sets one pose at a time.
        live=q[3].copy();secondary_fit.Live(model,doc)(live,t[3].copy())
        self.assertAlmostEqual(turned(rotation.compose(live[at],live[tops[2]])),35,delta=1.5)
    def testASkirtGivesWayToALegWhereNoClipOfHersHoldsOne(self):
        """A chain before and one beside each thigh. She stands or sits, both thighs at 80 degrees and the skirt before them at
        60, and swings no leg out by more than 5."""
        doc=authored_rig();names=secondary_fit.node_names(doc);thighs=['Bip001_L_Thigh','Bip001_R_Thigh'];left,right=(np.array(doc['nodes'][names.index(n)]['position'])for n in thighs)
        out=np.sign(left[0]-right[0]);places=[(p+d).tolist() for p in (left,right)for d in ([0,.05,.1],[np.sign(p[0]-(left+right)[0]/2)*.1,.05,0])]
        def clip(c,tops):
            up=np.linspace(-3,3,31)+80*(c%2);side=np.linspace(-5,5,31)
            both=np.stack([-up,0*up,side],1);front=np.stack([-60.*(up>40),0*up,0*up],1)
            return {**{n:both for n in thighs},tops[0]:front,tops[2]:front,tops[1]:both*[0,0,1],tops[3]:both*[0,0,1]}
        model,doc,pose,tops,turned=self.skirted('Bip001',places,clip)
        q,t=pose({thighs[0]:[[0,0,0],[-20,0,0],[-40,0,0],[-60,0,0],[0,0,0],[0,0,0],[0,0,40*out],[0,0,40*out],[0,0,40*out],[-95,0,0],[-95,0,4*out]]})
        got,_=secondary_fit.follow(model,doc,q,t,own=set());before,beside,other,_=(turned(got[:,i])for i in tops)
        # Half way between standing and sitting the cloth over the raised leg is half way up, the cloth over the other leg down.
        np.testing.assert_allclose(before[:4],[0,15,30,45],atol=6);self.assertLess(other[:4].max(),8)
        self.assertLess(beside[0],2);self.assertGreater(beside[7],25)
        # A leg raised ahead past level is not out to the side.
        self.assertLess(beside[9:].max(),15)
    def testTwistBonesAreKnownInEitherNaming(self):
        doc=dict(nodes=[*self.doc['nodes'],*(dict(self.doc['nodes'][-1],path='Bip001/'+n) for n in ('Bip001_L_Calf_SP_twist_1','Magica Capsule Collider (Bip001_L_Thigh_SP_twist_1)'))])
        kinds=secondary_fit.roles(doc,humanoid_map(self.doc))[1]
        self.assertEqual(kinds['Bip001_L_Calf_SP_twist_1'],'twist');self.assertNotIn('Magica Capsule Collider (Bip001_L_Thigh_SP_twist_1)',kinds)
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
        xyz[:,self.sk['foot_indices'],1]-=1  # no toe is lifted to its source's height
        root=xyz[0,si['Hips']].copy();root[1]=convert.stand_hips_y;before=convert.ret.frames(xyz,rot,root)[2]
        Q,T,_=convert.bake(xyz,rot,contacts);after=self.rig.fk(Q,T)
        for upper,lower,_,a,b,c,back in limbs:
            a,b,c=ids[a],ids[b],ids[c];h=self.rig.restR[b].T@self.hinge_axis(upper,lower,back)
            turn=rotation.as_rotvec(rotation.compose(rotation.inv(self.rig.q0[b]),Q[:,b]))
            np.testing.assert_allclose(turn-np.outer(turn@h,h),0,atol=1e-6)
            self.assertLess(np.linalg.norm(after[:,c,:3,3]-before[:,c,:3,3],axis=-1).max(),1e-3)
            np.testing.assert_allclose(self.rig.rotations(after[:,c]),self.rig.rotations(before[:,c]),atol=1e-6)
            for j in (a,b):self.assertLess(steps(Q[:,j]).max(),10)
    def testAMotionThatHoversIsSetOnTheGroundAndAJumpIsNot(self):
        # Fails when a walk made 8 cm above the floor plays there, or a jump, or a sit with the feet up, is pressed down.
        frames=90;xyz,rot,contacts=self.still(frames);feet=[self.rig.ids['Bip001_L_Foot'],self.rig.ids['Bip001_R_Foot']]
        xyz[:,:,1]-=self.neutral[self.sk['foot_indices'],1].min();convert=SomaToRig(self.rig,self.sk);rest=self.rig.rest[feet,1,3]
        ankles=lambda source:(lambda Q,T,_:self.rig.fk(Q,T,feet)[:,feet,1,3])(*convert.bake(source,rot,contacts))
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
        baked=[convert.bake(pose,rot,contacts)for pose in seated]
        np.testing.assert_allclose(baked[1][1][:,self.rig.hips,1],baked[0][1][:,self.rig.hips,1],atol=1e-6)
        # The raised feet of the seated pose stay raised.
        np.testing.assert_allclose(self.rig.fk(*baked[1][:2],feet)[:,feet,1,3],np.broadcast_to(rest+.3*convert.ret.scale,(frames,2)),atol=1e-6)
    def testStripHipsDriftBeforeFootLockKeepsAnklesLockedAndMatchesNetTravel(self):
        frames=16;xyz,rot,contacts=self.still(frames);si=self.si
        xyz+=np.arange(frames)[:,None,None]*np.array([0.04,0,0.03])
        rot[:,si['LeftLeg']]=rotvec_matrix([math.radians(30),0,0]);rot[:,si['LeftShin']]=rotvec_matrix([-math.radians(30),0,0])
        contacts[3:13,0]=True
        convert=SomaToRig(self.rig,self.sk);foot=self.rig.ids['Bip001_L_Foot']
        Q,T,info=convert.bake(xyz,rot,contacts,strip_hips_drift=True)
        expected=math.hypot(0.04,0.03)*(frames-1)*convert.ret.scale
        self.assertAlmostEqual(info['removed_travel_m'],expected,places=4)
        self.assertLess(np.linalg.norm(T[-1,self.rig.hips,[0,2]]-T[0,self.rig.hips,[0,2]]),1e-6)
        ankle=np.array([self.rig.fk(Q[f],T[f])[foot,:3,3]for f in range(frames)])
        self.assertLess(np.max(np.linalg.norm(ankle[3:13]-ankle[3],axis=1)),1e-3)
        self.assertLess(info['contact_ankle_speed_cm_s']['after_lock']['p95'],3)


if __name__=='__main__':unittest.main()
