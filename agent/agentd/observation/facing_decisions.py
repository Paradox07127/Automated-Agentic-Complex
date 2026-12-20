"""Agentd facing rules; idle keeps the current pose and foreground tools take priority."""
import math
import threading
import time

from observation.session_focus import ATTEND
from observation.user_now import ABSENT


FACING_TOOL = {'name':'avatar_face','description':
    'Turn your desktop body aside only when the line you are saying needs you to look somewhere else, such as toward a window you talk about; '
    'you turn back to face the user on your own when hold_seconds end, so do not call it to face the user or to keep a pose. '
    'yaw_degrees is relative to the original front: 0 faces the user, positive angles turn toward the screen\'s right, and the body turns at most 30 degrees to either side (larger angles are clamped to 30). '
    'Accepted only requests the turn animation, and manual orientation or a missing animation may refuse it; check avatar_facing_status before saying you turned.',
    'input_schema':{'type':'object','properties':{
        'yaw_degrees':{'type':'number','minimum':-180,'maximum':180,'description':'Target angle relative to the original front; 0 faces the user.'},
        'reason':{'type':'string','minLength':1,'maxLength':200,'description':'Short note on why, for the log; not spoken.'},
        'hold_seconds':{'type':'number','minimum':1,'maximum':10,'description':'Seconds before she turns back to face the user on her own; default 10.'}},
        'required':['yaw_degrees','reason'],'additionalProperties':False}}

FACING_STATUS_TOOL = {'name':'avatar_facing_status','description':
    'Read the execution receipt for your latest body-facing request, or for one behavior_id, after avatar_face and before you mention having turned. '
    'Only phase completed confirms that request; requested, prepared and running do not. '
    'requested_yaw is the requested target, not a live measurement; the body turns at most 30 degrees to either side, so beyond that the actual angle is 30 degrees.',
    'input_schema':{'type':'object','properties':{'behavior_id':{'type':'string','maxLength':64,'description':'Optional behavior_id from avatar_face; omit for the latest request.'}},'additionalProperties':False}}

def validate(value):
    yaw,hold,reason=value['yaw_degrees'],value['hold_seconds'],value['reason']
    def number(v,lo,hi):return not isinstance(v,bool) and isinstance(v,(int,float)) and math.isfinite(v) and lo<=v<=hi
    if not number(yaw,-180,180) or not number(hold,1,10) \
            or not isinstance(reason,str) or not 1<=len(reason)<=200:
        raise ValueError('invalid_facing_decision')


GLANCE_LEASE = 6.0  # seconds her glance at the screen lasts at most; the renderer ends its eyes and body behaviors then
GLANCE_OVER = 2.0  # hold_seconds of the face back toward the user that ends a glance
GLANCE_FACES = ('glance', 'glance_over')  # reasons of the faces a glance sends


def glance_yaw(body, frame, walk):
    """Her body's yaw toward a window she glances at, + toward screen right: 15 degrees, up to 30 for a window three of
    her body widths or more away. body, frame: her body box and the window's frame; walk: body_state places' walk, whose
    ends stand for her screen's width. A window behind her turns her toward the middle of that width."""
    here = body['x'] + body['w'] / 2
    dx = frame['x'] + frame['w'] / 2 - here
    if abs(dx) < body['w'] / 2:
        side = 1 if here < (walk['left_pt'] + walk['right_pt']) / 2 else -1
    else:
        side = 1 if dx > 0 else -1
    return side * (15 + 15 * min(1, abs(dx) / (3 * body['w'])))


class FacingDecisions:
    """Whether she should face the user, or a window she glances at, now, as a fact her Spatial poll acts on; it sends
    nothing itself."""

    def __init__(self, clock=time.monotonic):
        self.clock = clock
        self.lock = threading.RLock()
        self.last = -math.inf  # clock() of the face toward the user she still holds, -inf for none
        self.deferred = -math.inf
        self.glancing = None  # {yaw, until (clock()), taken} of the glance under way
        self.over = False  # the face back toward the user that ends a glance is due

    def defer(self, seconds):
        """A foreground agent tool owns the next decision and turns her its own way."""
        with self.lock:
            self.deferred = self.clock() + seconds
            self.last = -math.inf
            self.glancing, self.over = None, False

    def glance(self, yaw):
        """Her glance at a window starts: a face toward yaw is due for GLANCE_LEASE, and none toward the user."""
        with self.lock:
            self.glancing, self.over = {'yaw': yaw, 'until': self.clock() + GLANCE_LEASE, 'taken': False}, False

    def glance_over(self):
        """Her glance ends: once its face went out, a face back toward the user is due."""
        with self.lock:
            self.over = self.glancing is not None and self.glancing['taken']
            self.glancing = None

    def apply(self, context, *, allowed, valid):
        """A face that is due now, {yaw, reason, hold_seconds, valid, taken}, else None: a glance's (reason in
        GLANCE_FACES), else one toward the user. taken() tells that it was acted on: a glance's goes out once; after one
        toward the user none is due again until the speech or attention ends or a tool turns her."""
        with self.lock:
            # presence and doing are user_now's
            if not allowed or not valid() or context.get('presence') in ABSENT \
                    or context.get('doing') in ('meeting', 'sharing') or context.get('fullscreen'):
                self.last = -math.inf
                return None
            if self.glancing is not None and self.clock() >= self.glancing['until']:
                self.glancing = None
            if self.glancing is not None:
                if self.glancing['taken'] or self.clock() < self.deferred:
                    return None
                return {'yaw': self.glancing['yaw'], 'reason': 'glance', 'hold_seconds': GLANCE_LEASE, 'valid': valid,
                        'taken': self._glanced}
            if self.over:
                return {'yaw': 0, 'reason': 'glance_over', 'hold_seconds': GLANCE_OVER, 'valid': valid,
                        'taken': self._taken}
            attend = context.get('state') in ('listen', 'attend', 'attend_session') \
                or context.get('session') is not None and context.get('state') in ATTEND \
                or context['attending']
            if not any(context.get(k) for k in ('user_speaking', 'speaking', 'voicing')) and not attend:
                self.last = -math.inf
                return None
            if self.clock() < self.deferred or self.last > -math.inf:
                return None
            return {'yaw': 0, 'reason': 'speech_or_attend', 'hold_seconds': 60, 'valid': valid, 'taken': self._taken}

    def _taken(self):
        with self.lock:
            self.last = self.clock()
            self.over = False

    def _glanced(self):
        with self.lock:
            if self.glancing is not None:
                self.glancing['taken'] = True
