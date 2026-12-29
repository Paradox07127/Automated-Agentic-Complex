"""Native-rig math the importers share: humanoid.json lookup, FK, two-bone IK, twist shares and the bone-direction Retarget."""
import json
import numpy as np
from character import pack_rows
from . import rotation

HUMANOID_FILE='humanoid.json';HUMANOID_SCHEMA='endfield-humanoid-map/v1'
HUMANOID_REQUIRED=('hips','spine','head','leftUpperLeg','leftLowerLeg','leftFoot','rightUpperLeg','rightLowerLeg','rightFoot',
                   'leftUpperArm','leftLowerArm','leftHand','rightUpperArm','rightLowerArm','rightHand')
# The rig's finger n (0 thumb .. 4 little): its VRM 1.0 name and joints from the hand out.
DIGITS=(('Thumb',('Metacarpal','Proximal','Distal')),('Index',('Proximal','Intermediate','Distal')),('Middle',('Proximal','Intermediate','Distal')),
        ('Ring',('Proximal','Intermediate','Distal')),('Little',('Proximal','Intermediate','Distal')))
def bone(side,part):
    """The humanoid name of part ('UpperArm', 'IndexProximal', 'UpperArmTwist', ...) on side 'L' or 'R'."""
    return ('left' if side=='L' else 'right')+part

def humanoid_ids(document,paths):
    """{humanoid bone or twist name: node index} of humanoid.json's bones and extras.twist by node path (paths, in node order)."""
    if document is None:raise ValueError('humanoid_map_missing')
    bones=document.get('bones');twist=document.get('extras',{}).get('twist',{})
    if document.get('schema')!=HUMANOID_SCHEMA or not isinstance(bones,dict) or not isinstance(twist,dict):raise ValueError('invalid_humanoid_map')
    missing=[b for b in HUMANOID_REQUIRED if b not in bones]
    if missing:raise ValueError('humanoid_map_lacks: '+','.join(missing))
    at={p:i for i,p in enumerate(paths)};out={}
    for key,path in {**bones,**twist}.items():
        if path not in at:raise ValueError('humanoid_node_missing: '+key)
        out[key]=at[path]
    return out
def pack_humanoid(pack_path):
    """The humanoid.json document the presentation document at pack_path (a Traversable at the package root) lists in
    animation.data, None without one."""
    path=pack_rows.find(pack_path.parent,json.loads(pack_path.read_text(encoding='utf-8')),'animation',HUMANOID_FILE)
    if path is None:return None
    return json.loads(path.read_bytes())

def unit(v):
    return np.asarray(v)/max(np.linalg.norm(v),1e-12)
def swing(a,b):
    a=unit(a);b=unit(b);v=np.cross(a,b);c=np.dot(a,b)
    if c<-.999999:
        axis=unit(np.cross(a,[1,0,0]) if abs(a[0])<.8 else np.cross(a,[0,1,0]))
        return rotation.as_matrix(rotation.from_rotvec(axis*np.pi))
    k=np.array([[0,-v[2],v[1]],[v[2],0,-v[0]],[-v[1],v[0],0]])
    return np.eye(3)+k+k@k/max(1+c,1e-12)
def units(v):
    return v/np.maximum(np.sqrt(np.vecdot(v,v)),1e-12)[...,None]
def swings(a,b):
    """swing over leading axes: a, b (...,3) -> (...,3,3)."""
    a=units(a);b=units(b);v=rotation.cross(a,b);c=np.vecdot(a,b);k=np.zeros(a.shape+(3,))
    k[...,0,1],k[...,0,2],k[...,1,2]=-v[...,2],v[...,1],-v[...,0];k[...,1,0],k[...,2,0],k[...,2,1]=v[...,2],-v[...,1],v[...,0]
    out=np.eye(3)+k+k@k/np.maximum(1+c,1e-12)[...,None,None];flip=c<-.999999
    if flip.any():
        af=a[flip];axis=units(np.where(abs(af[:,:1])<.8,np.cross(af,[1,0,0]),np.cross(af,[0,1,0])))
        out[flip]=rotation.as_matrix(rotation.from_rotvec(axis*np.pi))
    return out
def basis(right,up):
    """(...,3,3) with columns right, up made square to it, and their cross product; right and up are (...,3)."""
    x=units(right);y=units(up-x*np.vecdot(up,x)[...,None]);return np.stack([x,y,rotation.cross(x,y)],axis=-1)
def limb_turns(p,e,h,targets,hints):
    """Two-bone IK of limbs whose joints are at p, e and h (...,3): (the turns of the upper and of the lower bone (...,3,3), where the
    middle joint and the end come to lie, the overshoot). hints: which way the middle joint points."""
    l1=np.linalg.norm(e-p,axis=-1);l2=np.linalg.norm(h-e,axis=-1)
    d=targets-p;rawdist=np.linalg.norm(d,axis=-1);d=units(d);dist=np.clip(rawdist,abs(l1-l2)+1e-6,l1+l2-1e-6)
    along=(l1*l1-l2*l2+dist*dist)/(2*dist);height=np.sqrt(np.maximum(0,l1*l1-along*along))
    pole=hints-d*np.sum(hints*d,-1,keepdims=True)
    pole=np.where(np.linalg.norm(pole,axis=-1,keepdims=True)<1e-6,np.where(abs(d[...,2:])<.8,np.cross(d,[0,0,1]),np.cross(d,[1,0,0])),pole)
    elbow=p+d*along[...,None]+units(pole)*height[...,None];end=p+d*dist[...,None]
    return swings(e-p,elbow-p),swings(h-e,end-elbow),elbow,end,np.maximum(0,rawdist-l1-l2)
# Segment, its child (humanoid bones), twist nodes (extras.twist names) and the cumulative share of the roll on each. Upper
# arm: the centre of the half segment each node skins. Forearm: the split the game's clips use and its skin weights are painted for.
TWIST_SHARES=(('UpperArm','LowerArm',('UpperArmTwist','UpperArmTwist1'),(.25,.75)),
              ('LowerArm','Hand',('LowerArmTwist','LowerArmTwist1'),(1/3,2/3)))
def twist_angle(q,u):
    """Signed roll of quaternions q (...,4) about the unit axis u."""
    q=q*np.where(q[...,3:]>=0,1,-1)
    return 2*np.arctan2(np.vecdot(q[...,:3],u),q[...,3])
def twists(rig):
    """[(roll axis in the segment's frame, segment child, [(twist node, roll axis in its parent's frame)], shares)] of
    TWIST_SHARES on each side, with the twist nodes the rig's humanoid map names."""
    out=[];ids=rig.humanoid
    for side in 'LR':
        for seg,end,nodes,shares in TWIST_SHARES:
            S,E=ids[bone(side,seg)],ids[bone(side,end)];axis=units(rig.rest[E,:3,3]-rig.rest[S,:3,3])
            js=[ids[bone(side,n)] for n in nodes if bone(side,n) in ids]
            out.append((rig.restR[S].T@axis,E,[(j,rig.restR[rig.parent[j]].T@axis) for j in js],shares))
    return out
def spread_roll(nodes,shares,tau,q):
    """Turn each twist node (node, roll axis in its parent's frame) of q (...,N,4), in place, by its share of the roll tau
    (...); the shares are cumulative because the second node is the first one's child."""
    prev=0.0
    for (j,axis),share in zip(nodes,shares):
        q[...,j,:]=rotation.compose(rotation.from_rotvec(axis*(share-prev)*tau[...,None]),q[...,j,:]);prev=share
def spread_twists(rig,twist,q,last=None):
    """q (...,N,4) in place: the twist nodes of each twists(rig) entry take their shares of the segment child's roll
    relative to rest; over frames (q's first axis) the roll is unwrapped, so a roll past 180 degrees does not flip the nodes;
    last: the rolls (1,twist) of the frame before a single one, for the same. Returns the rolls."""
    ends=[E for _,E,_,_ in twist]
    tau=twist_angle(rotation.compose(q[...,ends,:],rotation.inv(rig.q0[ends])),np.array([u for u,*_ in twist]))
    if tau.ndim>1 and len(tau)>1:tau=np.unwrap(tau,axis=0)
    elif last is not None:
        near=tau+2*np.pi*np.round((last-tau)/(2*np.pi))
        # No arm turns farther: what a bad frame wound up does not stay.
        tau=np.where(abs(near)<1.5*np.pi,near,tau)
    turned=[(i,j,axis*(share-prev)) for i,(_,_,nodes,shares) in enumerate(twist) for (j,axis),share,prev in zip(nodes,shares,(0.0,*shares))]
    if not turned:return tau
    i,j,axes=map(list,zip(*turned))
    q[...,j,:]=rotation.compose(rotation.from_rotvec(np.array(axes)*tau[...,i,None]),q[...,j,:]);return tau
LOCK_FRAMES = 3   # shortest contact run that locks an ankle
def contact_intervals(column):
    """Inclusive (first, last) frames of each contact run at least LOCK_FRAMES long."""
    runs, start = [], None
    for f, down in enumerate(list(column)+[False]):
        if down and start is None: start = f
        if not down and start is not None:
            if f-start >= LOCK_FRAMES: runs.append((start, f-1))
            start = None
    return runs
class Rig:
    """Rig math over nodes, parent, order, t0, q0, s, uniform, rest, restR, ids, humanoid and hips, which a subclass sets."""
    def chain(self,j):
        c=[]
        while j>=0:c.append(j);j=self.parent[j]
        return c[::-1]
    def above(self,nodes):
        """nodes and their ancestors, each after its parent; kept, as a solver asks for the same few chains on every frame."""
        kept=self.__dict__.setdefault('_above',{})
        if nodes not in kept:kept[nodes]=list(dict.fromkeys(k for j in nodes for k in self.chain(j)))
        return kept[nodes]
    def fk(self,q,t,nodes=None,on=None):
        """q (...,N,4), t (...,N,3) -> world (...,N,4,4); leading frame axes are batched per node.
        With nodes, only they and their ancestors are filled; the other rows stay zero. on: (an ancestor of them all, a world of
        this pose with it filled): what is above it stays zero too; when it is not above them all, on is ignored."""
        order=self.order if nodes is None else self.above(tuple(nodes))
        if on is not None and (nodes is None or any(on[0] not in self.above((j,)) for j in nodes)):on=None
        if on is not None:order=[i for i in order if i not in self.above((on[0],))]
        m=np.empty(q.shape[:-2]+(len(order),4,4));m[...,3,:]=[0,0,0,1];m[...,:3,:3]=rotation.as_matrix(q[...,order,:])*self.s[order,None,:];m[...,:3,3]=t[...,order,:]
        world=np.zeros(q.shape[:-1]+(4,4));at={}
        if on is not None:at[on[0]]=world[...,on[0],:,:]=on[1][...,on[0],:,:]
        for n,i in enumerate(order):
            par=self.parent[i];at[i]=m[...,n,:,:] if par<0 else at[par]@m[...,n,:,:];world[...,i,:,:]=at[i]
        return world
    def rotations(self,world):
        r=world[...,:3,:3];return r/np.linalg.norm(r,axis=-2)[...,None,:]
    def inverse_basis(self,j,m):
        """Inverse of node j's world rotation-scale block, m = scale * R on a uniformly scaled chain."""
        scale=self.uniform[j]
        if not scale:return np.linalg.inv(m)
        return m.swapaxes(-1,-2) if scale==1 else m.swapaxes(-1,-2)/(scale*scale)
    def set_world_rotation(self, q, world, j, r, on=slice(None)):
        """Set j's rotation in place. world must contain its parent's transform before this turn."""
        parent = self.parent[j]
        inv = np.eye(3) if parent < 0 else self.inverse_basis(parent, world[on, parent, :3, :3])
        q[on, j] = rotation.from_matrix(inv @ r[on])
    def solve_limb_frames(self,Q,T,chain,targets,endR=None,hints=None,frames=None):
        """Two-bone IK of chain on each of frames (default every frame) of Q (F,N,4), T (F,N,3), in place; targets, endR and hints
        have one row per solved frame. Returns the overshoot of each."""
        frames=slice(None) if frames is None else np.asarray(frames,int)
        if not len(targets):return np.zeros(0)
        nodes=tuple(self.ids[x] if isinstance(x,str) else x for x in chain)
        world=self.fk(Q[frames],T[frames],nodes).swapaxes(0,1)
        return self.solve_limb(Q,frames,nodes,world,targets,endR,hints)
    def solve_limb(self,Q,frames,chain,world,targets,endR,hints):
        """Solve from the free pose already evaluated for these frames. world[node] holds its (F,4,4) transforms."""
        a,b,c=chain;wa,wb=self.rotations(world[a]),self.rotations(world[b])
        p,e,h=(world[j][:,:3,3] for j in chain)
        upper,lower,_,_,overshoot=limb_turns(p,e,h,targets,(e-p) if hints is None else hints)
        turns={a:upper@wa,b:lower@wb}
        if endR is not None:turns[c]=endR
        # Propagate only the changed bases down the limb, including any intervening helper nodes.
        path=self.chain(c if endR is not None else b);par=self.parent[a]
        pw=np.eye(3) if par<0 else world[par][:,:3,:3]
        for j in path[path.index(a):]:
            if j in turns:
                inv=np.eye(3) if par<0 else self.inverse_basis(par,pw)
                Q[frames,j]=rotation.from_matrix(inv@turns[j])
            if j!=path[-1]:pw=pw@(rotation.as_matrix(Q[frames,j])*self.s[j])
            par=j
        return overshoot
    def finger(self,side,n):
        """Finger n's (0 thumb .. 4 little) joint nodes from the hand out and its tip node, None for each the rig lacks;
        without a named tip, the last joint's first child."""
        digit,segments=DIGITS[n];joints=[self.humanoid.get(bone(side,digit+x)) for x in segments];tip=self.humanoid.get(bone(side,digit+'Tip'))
        if tip is None and joints[-1] is not None:tip=next((int(k) for k in np.flatnonzero(self.parent==joints[-1])),None)
        return joints+[tip]
    def palm(self,side='R'):
        h,m,ix,pk=(self.humanoid[bone(side,x)] for x in ['Hand','MiddleProximal','IndexProximal','LittleProximal'])
        inv=self.restR[h].T;forward=inv@(self.rest[m,:3,3]-self.rest[h,:3,3]);across=inv@(self.rest[ix,:3,3]-self.rest[pk,:3,3])
        # Right hand: little-to-index cross finger points dorsally; negate across
        # so the third axis denotes the palmar surface normal.
        return .65*forward,basis(across*(-1 if side=='R' else 1),forward)

class Retarget:
    # True: the hips take the mapped source Hips rotation; False: the leg-line/neck body basis.
    hips_from_rotation=False
    def __init__(self,rig,sk):
        self.rig=rig;self.names=sk['names'];self.si={n:i for i,n in enumerate(self.names)};self.neutral=np.array(sk['neutral_joints']);self.parents=np.array(sk['parents'])
        r=rig;si=self.si;neutral=self.neutral
        h=r.humanoid;mapping={'hips':'Hips','spine':'Spine1','chest':'Spine2','upperChest':'Chest','neck':'Neck1','head':'Head'}
        for side,word in [('L','Left'),('R','Right')]:
            for target,source in [('Shoulder','Shoulder'),('UpperArm','Arm'),('LowerArm','ForeArm'),('Hand','Hand'),('UpperLeg','Leg'),('LowerLeg','Shin'),('Foot','Foot'),('Toes','ToeBase')]:mapping[bone(side,target)]=word+source
        self.mapping={h[k]:si[v] for k,v in mapping.items()};children={}
        for j in self.mapping:
            c=[k for k in self.mapping if r.parent[k]==j]
            if c:children[j]=c[0]
        for side in ['L','R']:children[h[bone(side,'Hand')]]=h[bone(side,'MiddleProximal')]
        tb=basis(r.rest[h['rightUpperLeg'],:3,3]-r.rest[h['leftUpperLeg'],:3,3],r.rest[h['neck'],:3,3]-r.rest[r.hips,:3,3]);self.sb=basis(neutral[si['RightLeg']]-neutral[si['LeftLeg']],neutral[si['Neck1']]-neutral[si['Hips']]);self.C=tb@self.sb.T
        aims={}
        for j in range(len(self.names)):
            c=np.flatnonzero(self.parents==j)
            if len(c):aims[j]=int(c[0])
        aims[si['Hips']]=si['Spine1'];aims[si['Chest']]=si['Neck1'];self.cal={}
        for j,k in self.mapping.items():self.cal[j]=swing(r.rest[children[j],:3,3]-r.rest[j,:3,3],self.C@(neutral[aims[k]]-neutral[k]))@r.restR[j] if j in children and k in aims else r.restR[j]
        sl=sum(np.linalg.norm(neutral[si[k]]-neutral[si[p]]) for k,p in [('LeftShin','LeftLeg'),('LeftFoot','LeftShin')]);tl=sum(np.linalg.norm(r.rest[h[k],:3,3]-r.rest[h[p],:3,3]) for k,p in [('leftLowerLeg','leftUpperLeg'),('leftFoot','leftLowerLeg')]);self.scale=tl/sl
        # frames() keeps q0 on every node it does not drive; their local rotation-scale blocks, batched once.
        self.rest_local=rotation.as_matrix(r.q0)*r.s[:,None,:]
        # The hips' world rotation when the SOMA body basis equals the neutral's (sb).
        self.root_cal=r.restR[r.hips]
    def frames(self,xyz,srcR,initialroot,targets={}):
        """One retarget step per frame: xyz (F,J,3), srcR (F,J,3,3) -> q (F,N,4), t (F,N,3), world (F,N,4,4). targets: node ->
        its world rotations (F,3,3), in place of the source joint's."""
        r=self.rig;si=self.si;C=self.C;hips=xyz[:,si['Hips']]
        desired={j:C@srcR[:,k]@C.T@self.cal[j] for j,k in self.mapping.items()}
        if not self.hips_from_rotation:
            body=basis(xyz[:,si['RightLeg']]-xyz[:,si['LeftLeg']],xyz[:,si['Neck1']]-hips)
            desired[r.hips]=C@body@self.sb.T@C.T@self.root_cal
        desired.update(targets)
        world=np.empty((len(xyz),)+r.rest.shape)
        q,t=self.pose(hips,initialroot,((j,desired.get(j)) for j in r.order),world.swapaxes(0,1))
        return q,t,world
    def pose(self,hips,initialroot,joints,world):
        """Apply (node, world rotation or None for rest) parent first, writing world[node] across all frames."""
        r=self.rig;F=len(hips);q=np.repeat(r.q0[None],F,0);t=np.repeat(r.t0[None],F,0)
        rootpos=r.rest[r.hips,:3,3]+(hips-initialroot)@(self.scale*self.C).T
        eye=np.broadcast_to(np.eye(4),(F,4,4))
        m=eye.copy()
        for j,desired in joints:
            par=r.parent[j];pw=eye if par<0 else world[par]
            if desired is not None:
                inv=np.eye(3) if par<0 else r.inverse_basis(par,pw[:,:3,:3])
                turn=rotation.from_matrix(inv@desired);q[:,j]=turn
                if j==r.hips:t[:,j]=(inv@(rootpos-pw[:,:3,3])[...,None])[...,0]
                m[:,:3,:3]=rotation.as_matrix(turn)*r.s[j]
            else:m[:,:3,:3]=self.rest_local[j]
            m[:,:3,3]=t[:,j] if j==r.hips else r.t0[j];world[j]=pw@m
        return q,t
