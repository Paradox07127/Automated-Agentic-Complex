import os
from pathlib import Path
import sys
import time
import unittest
from types import SimpleNamespace

sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from character.routine import Routine
from observation.facing_decisions import FACING_TOOL, GLANCE_LEASE, FacingDecisions, glance_yaw, validate
from observation.spatial import Spatial
from observation.user_now import UserNow
import c1


class RuleFacingTests(unittest.TestCase):
    def test_saved_manual_facing_mode_skips_production_policy(self):
        import json
        import tempfile
        from daemon.agentd_server import AgentdServer
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=sys.platform == "win32") as directory:
            path=Path(directory)/'config.json'
            def save(text):
                # As the shell's writeAtomic does: a new file each time; one mtime for all, as a coarse Windows clock gives.
                staged=path.with_suffix('.tmp'); staged.write_text(text, encoding='utf-8'); os.utime(staged, ns=(1, 1)); os.replace(staged, path)
            service=FacingDecisions()
            server=SimpleNamespace(activity=lambda:dict(activity='reading',related_session_ids=[]),attention=None,
                registry=SimpleNamespace(body_focus=lambda:dict(session=None,state='idle',needs_user=False)),
                _turn_trace=None,gate=SimpleNamespace(fullscreen=False,user_speaking=True,meeting=False),
                busy=lambda:False,_live_lines=[],speech=None,facing_decisions=service,thoughts=None,
                character_agent=SimpleNamespace(_permitted=lambda _:True),character='test',turn_generation=0,
                consent=SimpleNamespace(snapshot=lambda:({},0)),closing=False,resetting=False,quiet_until=None,
                privacy_config=path,character_state=lambda:{},user_now=UserNow(),
                spatial=SimpleNamespace(running=lambda:[],
                    facing_status=lambda:{},facing_available=lambda:True))
            for mode in ('front','side','back'):
                save(json.dumps({'render_facing_mode':mode}))
                self.assertIsNone(AgentdServer.spatial_situation(server)['face_user'])
            save(json.dumps({'render_facing_mode':'auto'}))
            self.assertEqual(AgentdServer.spatial_situation(server)['face_user']['yaw'],0)
            for body in ('{', '[]', None):  # unreadable, not an object, missing: the saved mode is unknown
                if body is None:
                    path.unlink()
                else:
                    save(body)
                self.assertIsNone(AgentdServer.spatial_situation(server)['face_user'])
            server.privacy_config=None
            self.assertEqual(AgentdServer.spatial_situation(server)['face_user']['yaw'],0)


class FacingExecutionRequestTests(unittest.TestCase):
    def setUp(self):
        self.events=[]
        self.context=dict(fullscreen=False,user_speaking=False,speaking=False,voicing=False,line_id=None,
            typing=False,session=None,state='idle',related=[],window_id=7)
        def publish(kind,value):self.events.append(dict(event=kind,seq=len(self.events)+1,**value));return len(self.events)
        self.spatial=Spatial(lambda:self.context,publish,lambda:3,1,routine=Routine())
        self.spatial.capabilities={'face':None}
    def test_request_goes_through_c1_without_claiming_execution_and_stale_cannot_emit(self):
        result=self.spatial.request_facing(73,'一起查看文档',42)
        self.assertEqual(result['phase'],'requested');self.assertTrue(result['accepted'])
        behavior=self.events[-1]
        self.assertEqual(behavior['type'],'face');self.assertEqual(behavior['facing_yaw'],73)
        self.assertEqual(c1.check_message(behavior),[])
        self.assertEqual(self.spatial.request_facing(-25,'旧决定',valid=lambda:False)['reason'],'decision_stale')
        self.assertEqual(len(self.events),1)
        self.assertEqual(self.spatial.facing_status()['phase'],'requested')
        for phase in ('prepared','running','completed'):
            self.spatial.receipt({'behavior_id':result['behavior_id'],'phase':phase,'reason':None,
                'turn_generation':3,'at_ms':int(time.time()*1000)})
            self.assertEqual(self.spatial.facing_status()['phase'],phase)
        self.assertEqual(self.spatial.facing_status()['requested_yaw'],73)
        self.spatial.capability_character='another-role'
        self.assertFalse(self.spatial.facing_status()['available'])
    def test_missing_capability_or_occupied_body_refuses_instead_of_cancelling(self):
        self.spatial.capabilities={}
        self.assertFalse(self.spatial.request_facing(180,'陪看')['accepted'])
        self.spatial.capabilities={'face':None}
        self.spatial.active['seat']={'behavior':{'type':'sit','channels':['full_body','contact']}}
        self.assertEqual(self.spatial.request_facing(30,'侧身')['reason'],'body_busy')
        self.assertEqual(self.events,[])


WALK = {'left_pt': 0, 'right_pt': 1000}


def her(middle):
    return {'x': middle - 50, 'y': 0, 'w': 100, 'h': 300}


def window(middle):
    return {'x': middle - 150, 'y': 0, 'w': 300, 'h': 200}


class GlanceYawTests(unittest.TestCase):
    def test_she_turns_15_to_30_degrees_toward_the_window_and_toward_the_middle_when_it_is_behind_her(self):
        for case, at, middle, yaw in (('far_right', 500, 800, 30.0), ('beyond_the_most', 500, 1500, 30.0),
                                      ('near_left', 500, 350, -22.5), ('just_beside', 500, 550, 17.5),
                                      ('behind_on_the_left_half', 200, 180, 16.0),
                                      ('behind_on_the_right_half', 700, 720, -16.0)):
            with self.subTest(case=case):
                self.assertAlmostEqual(glance_yaw(her(at), window(middle), WALK), yaw)


class GlanceFacingTests(unittest.TestCase):
    def setUp(self):
        self.now = 100.0
        self.facing = FacingDecisions(clock=lambda: self.now)

    def apply(self, **over):
        context = {**dict(fullscreen=False, state='idle', user_speaking=False, speaking=False, voicing=False,
                          session=None, presence='active', doing=None, attending=False), **over}
        return self.facing.apply(context, allowed=True, valid=lambda: True)

    def test_a_glance_holds_its_lease_without_speech_turning_her_and_its_end_turns_her_to_the_user_once(self):
        self.facing.glance(22.5)
        face = self.apply()
        self.assertEqual((face['yaw'], face['reason'], face['hold_seconds']), (22.5, 'glance', GLANCE_LEASE))
        face['taken']()
        self.assertIsNone(self.apply(speaking=True))
        self.facing.glance_over()
        face = self.apply(speaking=True)
        self.assertEqual((face['yaw'], face['reason']), (0, 'glance_over'))
        face['taken']()
        self.assertIsNone(self.apply(speaking=True))

    def test_once_the_lease_ran_out_speech_turns_her_as_before(self):
        self.facing.glance(-20.0)
        self.apply()['taken']()
        self.now += GLANCE_LEASE
        self.assertEqual(self.apply(speaking=True)['reason'], 'speech_or_attend')


class FacingToolTests(unittest.TestCase):
    def test_a_turn_the_model_asks_for_holds_ten_seconds_at_most(self):
        self.assertEqual(FACING_TOOL['input_schema']['properties']['hold_seconds']['maximum'], 10)
        validate({'yaw_degrees': 20, 'reason': '看文档', 'hold_seconds': 10})
        with self.assertRaises(ValueError):
            validate({'yaw_degrees': 20, 'reason': '看文档', 'hold_seconds': 11})
